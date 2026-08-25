"""Drop-oldest bounded queue for ASR windows.

Live captions must stay live: when the single ASR worker falls behind, the
OLDEST buffered window is the least valuable one. queue.Queue blocks or drops
the newest — neither is right here, so this is a small deque + Condition.
"""

from __future__ import annotations

import logging
import threading
from collections import deque

log = logging.getLogger("live-captions.queue")


class DropOldestQueue:
    """Bounded FIFO that drops the OLDEST item (with a warn log) when full."""

    def __init__(self, maxsize: int) -> None:
        if maxsize < 1:
            raise ValueError("maxsize must be >= 1")
        self._maxsize = maxsize
        self._items: deque = deque()
        self._cond = threading.Condition()
        self.dropped_total = 0

    def put(self, item) -> None:
        with self._cond:
            if len(self._items) >= self._maxsize:
                dropped = self._items.popleft()
                self.dropped_total += 1
                log.warning(
                    "ASR queue full (%d) — dropped oldest window (participant=%s, dropped_total=%d)",
                    self._maxsize,
                    getattr(dropped, "participant_id", "?"),
                    self.dropped_total,
                )
            self._items.append(item)
            self._cond.notify()

    def get(self, timeout: float | None = None):
        """Block until an item is available (or timeout → None)."""
        with self._cond:
            if not self._items:
                self._cond.wait(timeout=timeout)
            if not self._items:
                return None
            return self._items.popleft()

    def __len__(self) -> int:
        with self._cond:
            return len(self._items)
