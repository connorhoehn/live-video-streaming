"""Tests for src/captions.py — caption payload contract + seq counters."""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.captions import CaptionEmitter  # noqa: E402


class FakePublisher:
    def __init__(self):
        self.published = []  # (channel, message)

    def publish(self, channel, message):
        self.published.append((channel, message))


def test_payload_contract():
    pub = FakePublisher()
    emitter = CaptionEmitter(pub)
    payload = emitter.emit("arn:chan", "alice", "hello world")
    assert payload is not None

    channel, message = pub.published[0]
    assert channel == "captions:arn:chan"
    wire = json.loads(message)
    assert wire == payload
    assert wire["channelArn"] == "arn:chan"
    assert wire["participantId"] == "alice"
    assert wire["seq"] == 1
    assert wire["id"] == "alice-1"
    assert wire["text"] == "hello world"
    assert wire["interim"] is False
    # ISO-8601 UTC with Z suffix, millisecond precision.
    assert re.fullmatch(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z", wire["at"])


def test_seq_monotonic_per_participant():
    emitter = CaptionEmitter(FakePublisher())
    a1 = emitter.emit("arn:c", "alice", "one")
    b1 = emitter.emit("arn:c", "bob", "two")
    a2 = emitter.emit("arn:c", "alice", "three")
    assert (a1["seq"], a2["seq"]) == (1, 2)
    assert b1["seq"] == 1  # bob's counter is independent
    assert a2["id"] == "alice-2"


def test_seq_independent_per_channel():
    emitter = CaptionEmitter(FakePublisher())
    x = emitter.emit("arn:x", "alice", "hi")
    y = emitter.emit("arn:y", "alice", "hi")
    assert x["seq"] == 1 and y["seq"] == 1


def test_empty_or_whitespace_text_not_published():
    pub = FakePublisher()
    emitter = CaptionEmitter(pub)
    assert emitter.emit("arn:c", "alice", "") is None
    assert emitter.emit("arn:c", "alice", "   ") is None
    assert pub.published == []
    # And the seq counter did not burn a number.
    assert emitter.emit("arn:c", "alice", "real")["seq"] == 1


def test_publish_failure_is_swallowed():
    class ExplodingPublisher:
        def publish(self, *_):
            raise ConnectionError("redis down")

    emitter = CaptionEmitter(ExplodingPublisher())
    assert emitter.emit("arn:c", "alice", "hello") is None  # no raise
