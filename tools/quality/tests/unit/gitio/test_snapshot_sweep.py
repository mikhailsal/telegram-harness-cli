import errno
import fcntl
import os
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path

import pytest

from quality.gitio import materialize
from quality.gitio.snapshot import (
    OWNER_LOCK,
    SNAPSHOT_PREFIX,
    UNLOCKED_GRACE_SECONDS,
    sweep_abandoned,
)
from quality.testkit.gitrepo import GitRepo

# Locks the file named by argv[1], reports it, and waits to be killed.
HOLD_LOCK = """
import fcntl, os, sys, time
descriptor = os.open(sys.argv[1], os.O_RDWR)
fcntl.flock(descriptor, fcntl.LOCK_EX)
print("locked", flush=True)
time.sleep(60)
"""


@pytest.fixture
def base(tmp_path: Path) -> Path:
    directory = tmp_path / "snapshots"
    directory.mkdir()
    return directory


def leftover(base: Path, name: str, *, lock: bool) -> Path:
    top = base / f"{SNAPSHOT_PREFIX}{name}"
    (top / "candidate").mkdir(parents=True)
    if lock:
        (top / OWNER_LOCK).touch()
    return top


def committed(repo: GitRepo) -> GitRepo:
    repo.write("a.txt", "a")
    repo.commit_all("first")
    return repo


def test_a_snapshot_whose_owner_ended_is_removed(base: Path) -> None:
    top = leftover(base, "ended", lock=True)
    assert sweep_abandoned(base) == (top,)
    assert not top.exists()


def test_an_owner_killed_with_sigkill_leaves_a_snapshot_the_next_run_removes(base: Path) -> None:
    top = leftover(base, "killed", lock=True)
    command = [sys.executable, "-c", HOLD_LOCK, str(top / OWNER_LOCK)]
    owner = subprocess.Popen(command, stdout=subprocess.PIPE, text=True)
    try:
        assert owner.stdout is not None
        assert owner.stdout.readline() == "locked\n"
        assert sweep_abandoned(base) == ()
    finally:
        owner.kill()
        owner.wait()
        if owner.stdout is not None:
            owner.stdout.close()
    assert sweep_abandoned(base) == (top,)
    assert not top.exists()


def test_a_live_snapshot_is_kept(repo: GitRepo, base: Path) -> None:
    with materialize(committed(repo).repository(), "HEAD", base=base) as snapshot:
        assert (snapshot.root.parent / OWNER_LOCK).is_file()
        assert sweep_abandoned(base) == ()
        assert (snapshot.root / "a.txt").read_text() == "a"
    assert list(base.iterdir()) == []


def test_an_unlocked_snapshot_is_removed_only_after_the_grace_period(base: Path) -> None:
    top = leftover(base, "older-core", lock=False)
    assert sweep_abandoned(base) == ()
    old = time.time() - UNLOCKED_GRACE_SECONDS - 60
    os.utime(top, (old, old))
    assert sweep_abandoned(base) == (top,)


@pytest.mark.parametrize("lock", [True, False])
def test_a_directory_holding_anything_else_is_never_swept(base: Path, lock: bool) -> None:
    # A copy kept for debugging, or anything else that only shares the name.
    top = leftover(base, "kept", lock=lock)
    (top / "notes.txt").write_text("mine")
    old = time.time() - UNLOCKED_GRACE_SECONDS - 60
    os.utime(top, (old, old))
    assert sweep_abandoned(base) == ()
    assert (top / "notes.txt").read_text() == "mine"


def test_other_entries_are_left_alone(base: Path, tmp_path: Path) -> None:
    unrelated = base / "unrelated"
    unrelated.mkdir()
    target = tmp_path / "target"
    target.mkdir()
    (target / OWNER_LOCK).touch()
    link = base / f"{SNAPSHOT_PREFIX}link"
    link.symlink_to(target)
    plain = base / f"{SNAPSHOT_PREFIX}file"
    plain.write_text("")
    assert sweep_abandoned(base) == ()
    assert unrelated.is_dir()
    assert link.is_symlink()
    assert (target / OWNER_LOCK).is_file()
    assert plain.is_file()


@pytest.mark.skipif(os.geteuid() == 0, reason="root reads any directory")
def test_an_unreadable_snapshot_is_skipped(base: Path) -> None:
    top = leftover(base, "unreadable", lock=True)
    top.chmod(0)
    try:
        assert sweep_abandoned(base) == ()
    finally:
        top.chmod(0o700)
    assert top.is_dir()


def test_a_missing_parent_sweeps_nothing(tmp_path: Path) -> None:
    assert sweep_abandoned(tmp_path / "missing") == ()


def test_the_lock_file_appears_only_once_it_is_held(
    repo: GitRepo, base: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # A concurrent sweep that found the lock file before it was locked would delete
    # a starting snapshot.
    visible_while_locking: list[bool] = []
    real_flock = fcntl.flock

    def spy(descriptor: int, operation: int) -> None:
        if operation == fcntl.LOCK_EX:
            visible_while_locking.append(any(base.glob(f"*/{OWNER_LOCK}")))
        real_flock(descriptor, operation)

    monkeypatch.setattr(fcntl, "flock", spy)
    with materialize(committed(repo).repository(), "HEAD", base=base) as snapshot:
        assert (snapshot.root.parent / OWNER_LOCK).is_file()
    assert visible_while_locking == [False]


def refusing(code: int) -> Callable[[int, int], None]:
    def refuse(_descriptor: int, _operation: int) -> None:
        raise OSError(code, os.strerror(code))

    return refuse


@pytest.mark.parametrize("code", [errno.ENOLCK, errno.EOPNOTSUPP, errno.ENOSYS])
def test_a_filesystem_without_flock_runs_without_a_lock(
    repo: GitRepo, base: Path, monkeypatch: pytest.MonkeyPatch, code: int
) -> None:
    git = committed(repo).repository()
    monkeypatch.setattr(fcntl, "flock", refusing(code))
    with materialize(git, "HEAD", base=base) as snapshot:
        assert (snapshot.root / "a.txt").read_text() == "a"
        assert sorted(path.name for path in snapshot.root.parent.iterdir()) == ["candidate", "work"]
        assert sweep_abandoned(base) == ()
    assert list(base.iterdir()) == []


def test_a_snapshot_that_cannot_lock_for_another_reason_is_removed(
    repo: GitRepo, base: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    git = committed(repo).repository()
    monkeypatch.setattr(fcntl, "flock", refusing(errno.EIO))
    with pytest.raises(OSError, match=os.strerror(errno.EIO)), materialize(git, "HEAD", base=base):
        pass
    assert list(base.iterdir()) == []


def test_a_new_snapshot_removes_the_leftovers_beside_it(repo: GitRepo, base: Path) -> None:
    ended = leftover(base, "ended", lock=True)
    with materialize(committed(repo).repository(), "HEAD", base=base) as snapshot:
        assert not ended.exists()
        assert [path.name for path in base.iterdir()] == [snapshot.root.parent.name]
