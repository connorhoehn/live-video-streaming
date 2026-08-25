"""Tests for src/accumulator.py — utterance window cutting.

Synthetic PCM: 'loud' chunks are a constant amplitude well above the RMS
threshold; 'quiet' chunks are all-zero. Chunk length is expressed in seconds
at 16 kHz mono s16le (2 bytes/sample).
"""

from __future__ import annotations

import struct
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.accumulator import AccumulatorSet, UtteranceAccumulator, Window  # noqa: E402

RATE = 16000


def chunk(seconds: float, amplitude: int) -> bytes:
    n = int(RATE * seconds)
    return struct.pack(f"<{n}h", *([amplitude] * n))


def loud(seconds: float) -> bytes:
    return chunk(seconds, 5000)


def quiet(seconds: float) -> bytes:
    return chunk(seconds, 0)


def make_acc(**kw) -> UtteranceAccumulator:
    defaults = dict(
        sample_rate=RATE,
        window_seconds=3.0,
        silence_rms=300,
        min_trailing_silence_seconds=0.5,
        min_speech_seconds=0.6,
    )
    defaults.update(kw)
    return UtteranceAccumulator("arn:test", "alice", **defaults)


def test_no_cut_below_window():
    acc = make_acc()
    assert acc.append(loud(1.0)) is None
    assert acc.append(loud(1.0)) is None
    assert acc.buffered_seconds == 2.0


def test_cut_at_window_seconds():
    acc = make_acc()
    acc.append(loud(1.0))
    acc.append(loud(1.0))
    win = acc.append(loud(1.0))  # 3.0s buffered -> cut
    assert isinstance(win, Window)
    assert win.channel_arn == "arn:test"
    assert win.participant_id == "alice"
    assert win.sample_rate == RATE
    assert len(win.pcm) == RATE * 3 * 2
    # Buffer reset after the cut.
    assert acc.buffered_seconds == 0.0
    assert acc.speech_seconds == 0.0


def test_silence_flush_after_enough_speech():
    acc = make_acc()
    assert acc.append(loud(0.8)) is None  # 0.8s speech >= 0.6 min
    assert acc.append(quiet(0.2)) is None  # trailing silence 0.2 < 0.5
    win = acc.append(quiet(0.3))  # trailing silence 0.5 -> flush
    assert isinstance(win, Window)
    assert len(win.pcm) == int(RATE * 1.3) * 2  # silence tail included


def test_no_silence_flush_when_speech_too_short():
    acc = make_acc()
    assert acc.append(loud(0.4)) is None  # 0.4s speech < 0.6 min
    assert acc.append(quiet(0.5)) is None  # silence met, speech not -> no cut
    assert acc.append(quiet(0.5)) is None
    assert acc.buffered_seconds == 1.4


def test_speech_resets_trailing_silence():
    acc = make_acc()
    acc.append(loud(0.7))
    acc.append(quiet(0.4))  # almost enough trailing silence...
    acc.append(loud(0.2))  # ...speech resumes, counter resets
    assert acc.append(quiet(0.4)) is None  # 0.4 < 0.5 -> still no cut
    win = acc.append(quiet(0.1))  # 0.5 trailing -> cut
    assert isinstance(win, Window)


def test_pure_silence_window_dropped_but_buffer_reset():
    acc = make_acc()
    acc.append(quiet(1.5))
    result = acc.append(quiet(1.5))  # hits 3.0s -> cut fires but is dropped
    assert result is None
    # Buffer must be reset (bounded memory on dead air).
    assert acc.buffered_seconds == 0.0


def test_consecutive_windows_independent():
    acc = make_acc()
    acc.append(loud(1.5))
    first = acc.append(loud(1.5))
    assert isinstance(first, Window)
    # Next utterance starts clean.
    acc.append(loud(0.8))
    second = acc.append(quiet(0.5))
    assert isinstance(second, Window)
    assert len(second.pcm) == int(RATE * 1.3) * 2


def test_empty_chunk_ignored():
    acc = make_acc()
    assert acc.append(b"") is None
    assert acc.buffered_seconds == 0.0


def test_accumulator_set_keys_by_channel_and_participant():
    accs = AccumulatorSet(window_seconds=1.0, silence_rms=300,
                          min_trailing_silence_seconds=0.5, min_speech_seconds=0.6)
    # alice and bob accumulate independently on the same channel.
    assert accs.append("arn:x", "alice", RATE, loud(0.6)) is None
    assert accs.append("arn:x", "bob", RATE, loud(0.6)) is None
    win_a = accs.append("arn:x", "alice", RATE, loud(0.4))
    assert isinstance(win_a, Window)
    assert win_a.participant_id == "alice"
    # bob is still below his own window.
    assert accs.append("arn:x", "bob", RATE, loud(0.2)) is None
    win_b = accs.append("arn:x", "bob", RATE, loud(0.2))
    assert isinstance(win_b, Window)
    assert win_b.participant_id == "bob"
