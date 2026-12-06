"""Materialize a candidate tree in an isolated temporary directory.

Blob bytes come from `git cat-file --batch`, so no clean, smudge, or line-ending
filter runs and nothing from the work tree or the index file is read.
"""

from __future__ import annotations

import errno
import fcntl
import os
import shutil
import stat
import tempfile
import time
from collections.abc import Generator
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path

from quality.diagnostics import Location
from quality.gitio.errors import GIT_SYMLINK_ESCAPE, SNAPSHOT_NOT_ISOLATED, GitioError
from quality.gitio.repo import Repository
from quality.gitio.tree import TreeEntry, list_tree, read_blobs

# A snapshot is `<temporary directory>/quality-snapshot-*/candidate`, with `work` beside it.
SNAPSHOT_PREFIX = "quality-snapshot-"
CANDIDATE_DIRECTORY = "candidate"
WORK_DIRECTORY = "work"
# The owning process holds an exclusive lock on this file; the kernel drops it when the
# process ends, however it ends, so a lockable snapshot has no owner left.
OWNER_LOCK = "owner.lock"
PENDING_LOCK = f"{OWNER_LOCK}.pending"
# Everything a snapshot holds at its top. A directory with anything else in it was not
# made by `materialize`, whatever its name, and the sweep leaves it alone.
SNAPSHOT_ENTRIES = frozenset({CANDIDATE_DIRECTORY, WORK_DIRECTORY, OWNER_LOCK, PENDING_LOCK})
# A snapshot without the lock file is from an older core, or on a filesystem that refuses
# `flock`; after a day it is abandoned.
UNLOCKED_GRACE_SECONDS = 24 * 60 * 60
# How `flock` fails on such a filesystem (NFS without a lock daemon, some FUSE mounts).
UNLOCKABLE = frozenset({errno.ENOLCK, errno.EOPNOTSUPP, errno.ENOSYS})
# Files that tools discover in parent directories and that must not exist above a snapshot.
ISOLATION_MARKERS = (
    ".git",
    "quality.toml",
    "pyproject.toml",
    "setup.py",
    "setup.cfg",
    "pytest.ini",
    "tox.ini",
    "conftest.py",
    "package.json",
    "node_modules",
    "tsconfig.json",
    "pubspec.yaml",
    ".dart_tool",
    "composer.json",
)


@dataclass(frozen=True, slots=True)
class Snapshot:
    """A materialized tree (`root`) with private scratch space (`work`) beside it."""

    tree: str
    root: Path
    work: Path
    entries: tuple[TreeEntry, ...]

    @property
    def gitlinks(self) -> tuple[TreeEntry, ...]:
        """Submodule entries; they are materialized as empty directories."""
        return tuple(entry for entry in self.entries if entry.is_gitlink)


def check_isolated(directory: Path) -> None:
    """Fail if a parent of `directory` contains a project marker tools would discover."""
    for parent in (directory, *directory.parents):
        for marker in ISOLATION_MARKERS:
            if os.path.lexists(parent / marker):
                message = f"'{parent / marker}' is visible from snapshots in '{directory}'"
                raise GitioError(SNAPSHOT_NOT_ISOLATED.diagnostic(message))


def _write_file(path: Path, data: bytes, *, executable: bool) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    descriptor = os.open(path, flags, 0o600)
    with os.fdopen(descriptor, "wb") as stream:
        stream.write(data)
        os.fchmod(stream.fileno(), 0o755 if executable else 0o644)


def _escape(entry: TreeEntry, target: str) -> GitioError:
    message = f"symbolic link target '{target}' leaves the candidate tree"
    return GitioError(GIT_SYMLINK_ESCAPE.diagnostic(message, location=Location(entry.path)))


def _link(root: Path, entry: TreeEntry, target: str) -> None:
    if Path(target).is_absolute():
        raise _escape(entry, target)
    link = root / entry.path
    link.parent.mkdir(parents=True, exist_ok=True)
    link.symlink_to(target)


def _check_links(root: Path, links: dict[TreeEntry, str]) -> None:
    real_root = Path(os.path.realpath(root))
    for entry, target in links.items():
        if not Path(os.path.realpath(root / entry.path)).is_relative_to(real_root):
            raise _escape(entry, target)


def _populate(repo: Repository, root: Path, entries: tuple[TreeEntry, ...]) -> None:
    by_oid: dict[str, list[TreeEntry]] = {}
    for entry in entries:
        if entry.is_file or entry.is_symlink:
            by_oid.setdefault(entry.oid, []).append(entry)
        else:  # A recursive listing holds only blobs and gitlinks.
            (root / entry.path).mkdir(parents=True, exist_ok=True)
    links: dict[TreeEntry, str] = {}
    blobs = ((oid, users[0].size) for oid, users in by_oid.items())
    for oid, data in read_blobs(repo, blobs):
        for entry in by_oid[oid]:
            if entry.is_symlink:
                links[entry] = os.fsdecode(data)
            else:
                _write_file(root / entry.path, data, executable=entry.is_executable)
    for entry, target in links.items():
        _link(root, entry, target)
    _check_links(root, links)


def _lock_owner(top: Path) -> int | None:
    # Lock under another name first: a sweep must never find the lock file free while
    # its owner is still starting.
    pending = top / PENDING_LOCK
    flags = os.O_RDWR | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_CLOEXEC
    descriptor = os.open(pending, flags, 0o600)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        pending.rename(top / OWNER_LOCK)
    except OSError as error:
        os.close(descriptor)
        if error.errno not in UNLOCKABLE:
            raise
        pending.unlink()
        return None
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def _abandoned(top: Path) -> bool:
    status = top.lstat()
    if not stat.S_ISDIR(status.st_mode) or status.st_uid != os.getuid():
        return False
    if not {entry.name for entry in top.iterdir()} <= SNAPSHOT_ENTRIES:
        return False
    try:
        descriptor = os.open(top / OWNER_LOCK, os.O_RDWR | os.O_NOFOLLOW | os.O_CLOEXEC)
    except FileNotFoundError:
        return time.time() - status.st_mtime > UNLOCKED_GRACE_SECONDS
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        return False
    finally:
        os.close(descriptor)
    return True


def _sweepable(top: Path) -> bool:
    try:
        return _abandoned(top)
    except OSError:
        return False


def sweep_abandoned(parent: Path) -> tuple[Path, ...]:
    """Remove this user's snapshots in `parent` whose owner ended before removing them.

    A process killed with SIGKILL, or by a signal it does not handle, cannot run its
    cleanup; the next snapshot in the same directory removes what it left.
    """
    try:
        with os.scandir(parent) as entries:
            tops = [Path(entry.path) for entry in entries if entry.name.startswith(SNAPSHOT_PREFIX)]
    except OSError:
        return ()
    removed = tuple(top for top in tops if _sweepable(top))
    for top in removed:
        shutil.rmtree(top, ignore_errors=True)
    return removed


@contextmanager
def materialize(repo: Repository, tree: str, *, base: Path | None = None) -> Generator[Snapshot]:
    """Write `tree` to a fresh private directory and remove it afterwards."""
    parent = (base or Path(tempfile.gettempdir())).resolve()
    check_isolated(parent)
    sweep_abandoned(parent)
    top = Path(tempfile.mkdtemp(prefix=SNAPSHOT_PREFIX, dir=parent))
    owner: int | None = None
    try:
        owner = _lock_owner(top)
        root, work = top / CANDIDATE_DIRECTORY, top / WORK_DIRECTORY
        root.mkdir()
        work.mkdir()
        entries = list_tree(repo, tree)
        _populate(repo, root, entries)
        yield Snapshot(tree=tree, root=root, work=work, entries=entries)
    finally:
        shutil.rmtree(top, ignore_errors=True)
        if owner is not None:
            os.close(owner)
