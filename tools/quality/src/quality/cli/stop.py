"""Turn stop signals into an exception, so every `finally` still removes its scratch files.

By default SIGTERM and SIGHUP end Python without unwinding the stack: a hook timeout,
a supervisor, or a closed terminal would leave the candidate snapshot behind.
"""

from __future__ import annotations

import signal
import threading
from collections.abc import Generator
from contextlib import contextmanager
from types import FrameType

STOP_SIGNALS = (signal.SIGTERM, signal.SIGHUP)


class Terminated(BaseException):
    """A stop signal arrived. Not an `Exception`, so internal-error handlers let it pass."""

    def __init__(self, signum: int) -> None:
        super().__init__(signum)
        self.signum = signum

    @property
    def name(self) -> str:
        """The signal's name, such as `SIGTERM`."""
        return signal.Signals(self.signum).name

    @property
    def exit_code(self) -> int:
        """The shell convention for a process ended by a signal."""
        return 128 + self.signum


def _raise(signum: int, _frame: FrameType | None) -> None:
    # Ignore repeats, so a second signal cannot interrupt the cleanup of the first.
    for stop in STOP_SIGNALS:
        signal.signal(stop, signal.SIG_IGN)
    raise Terminated(signum)


@contextmanager
def stop_signals_raise() -> Generator[None]:
    """Raise `Terminated` on SIGTERM or SIGHUP inside the block, then restore the handlers.

    A signal the caller already ignores (for example SIGHUP under `nohup`) stays ignored.
    """
    if threading.current_thread() is not threading.main_thread():
        yield
        return
    previous = {stop: signal.getsignal(stop) for stop in STOP_SIGNALS}
    for stop, handler in previous.items():
        if handler == signal.SIG_DFL:
            signal.signal(stop, _raise)
    try:
        yield
    finally:
        for stop, handler in previous.items():
            signal.signal(stop, handler)
