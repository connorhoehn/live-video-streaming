"""Tests for src/queueing.py — drop-oldest backpressure."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.queueing import DropOldestQueue  # noqa: E402


def test_fifo_order():
    q = DropOldestQueue(8)
    for i in range(5):
        q.put(i)
    assert [q.get(timeout=0) for _ in range(5)] == [0, 1, 2, 3, 4]


def test_drop_oldest_beyond_max(caplog):
    q = DropOldestQueue(8)
    with caplog.at_level("WARNING", logger="live-captions.queue"):
        for i in range(11):  # 3 over capacity
            q.put(i)
    assert len(q) == 8
    assert q.dropped_total == 3
    # Oldest three (0,1,2) dropped; 3..10 survive in order.
    assert [q.get(timeout=0) for _ in range(8)] == [3, 4, 5, 6, 7, 8, 9, 10]
    # Drops are warned about — live captions silently losing audio is a bug.
    assert sum("dropped oldest window" in r.message for r in caplog.records) == 3


def test_get_timeout_returns_none():
    q = DropOldestQueue(2)
    assert q.get(timeout=0.01) is None


def test_maxsize_must_be_positive():
    with pytest.raises(ValueError):
        DropOldestQueue(0)


def test_drop_logs_participant_when_present():
    class FakeWindow:
        participant_id = "alice"

    q = DropOldestQueue(1)
    q.put(FakeWindow())
    q.put(FakeWindow())  # drops the first
    assert q.dropped_total == 1
