import os
import signal
import threading
import time
from collections.abc import Iterator
from pathlib import Path

import pytest

from quality.cli.stop import STOP_SIGNALS, Terminated, stop_signals_raise
from quality.gitio import materialize
from quality.testkit.gitrepo import GitRepo


@pytest.fixture(autouse=True)
def default_stop_handlers() -> Iterator[None]:
    # A runner started under nohup ignores SIGHUP, and the code under test keeps an
    # ignored signal ignored; each test starts from the default instead.
    previous = {each: signal.signal(each, signal.SIG_DFL) for each in STOP_SIGNALS}
    yield
    for each, handler in previous.items():
        signal.signal(each, handler)


def send(stop: signal.Signals) -> None:
    # Never signal the test worker unless the handler is in place.
    assert signal.getsignal(stop) not in (signal.SIG_DFL, signal.SIG_IGN, None)
    os.kill(os.getpid(), stop)
    time.sleep(5)  # The handler raises before this ends.


@pytest.mark.parametrize("stop", STOP_SIGNALS)
def test_a_stop_signal_raises_and_the_handlers_come_back(stop: signal.Signals) -> None:
    before = {each: signal.getsignal(each) for each in STOP_SIGNALS}
    with pytest.raises(Terminated) as raised, stop_signals_raise():
        send(stop)
    assert raised.value.signum == stop
    assert raised.value.name == stop.name
    assert raised.value.exit_code == 128 + stop
    assert {each: signal.getsignal(each) for each in STOP_SIGNALS} == before


def test_a_second_signal_cannot_interrupt_the_cleanup() -> None:
    during_cleanup: list[object] = []
    with pytest.raises(Terminated), stop_signals_raise():
        try:
            send(signal.SIGTERM)
        finally:
            during_cleanup.extend(signal.getsignal(each) for each in STOP_SIGNALS)
    assert during_cleanup == [signal.SIG_IGN, signal.SIG_IGN]


def test_a_signal_the_caller_ignores_stays_ignored() -> None:
    previous = signal.signal(signal.SIGHUP, signal.SIG_IGN)
    try:
        with stop_signals_raise():
            assert signal.getsignal(signal.SIGHUP) == signal.SIG_IGN
            assert signal.getsignal(signal.SIGTERM) not in (signal.SIG_DFL, signal.SIG_IGN)
        assert signal.getsignal(signal.SIGHUP) == signal.SIG_IGN
    finally:
        signal.signal(signal.SIGHUP, previous)


def test_another_thread_leaves_the_handlers_alone() -> None:
    seen: list[object] = []

    def body() -> None:
        with stop_signals_raise():
            seen.append(signal.getsignal(signal.SIGTERM))

    thread = threading.Thread(target=body)
    thread.start()
    thread.join()
    assert seen == [signal.getsignal(signal.SIGTERM)]


def test_sigterm_removes_the_candidate_snapshot(repo: GitRepo, tmp_path: Path) -> None:
    repo.write("a.txt", "a")
    repo.commit_all("first")
    base = tmp_path / "snapshots"
    base.mkdir()
    git = repo.repository()
    with (
        pytest.raises(Terminated),
        stop_signals_raise(),
        materialize(git, "HEAD", base=base) as snapshot,
    ):
        assert snapshot.root.is_dir()
        send(signal.SIGTERM)
    assert list(base.iterdir()) == []
