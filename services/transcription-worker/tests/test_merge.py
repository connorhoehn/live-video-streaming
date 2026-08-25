"""Tests for merge.merge — the segment-merge / speaker-attribution
logic. Pure-function module so the tests need no fixtures beyond
synthetic Segment lists.
"""

from __future__ import annotations

import sys
from pathlib import Path

# Make `from src.merge import ...` work without installing the package.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.merge import TranscriptSegment, merge  # noqa: E402
from src.transcribe import Segment  # noqa: E402


def _seg(start: float, end: float, text: str, no_speech: float = 0.0, avg_lp: float = -0.5) -> Segment:
    return Segment(
        start=start,
        end=end,
        text=text,
        no_speech_prob=no_speech,
        avg_logprob=avg_lp,
    )


def test_single_leg_pass_through():
    legs = [
        {
            "track": {"legId": "leg-001", "participantId": "alice", "userId": "alice", "startedAtMs": 0},
            "segments": [_seg(0.0, 2.5, "Hello"), _seg(2.6, 5.0, "world")],
            "meta": {"language": "en"},
        },
    ]
    doc = merge(recording_id="r1", call_id="c1", channel_arn="arn:test", legs=legs)
    assert doc.recordingId == "r1"
    assert doc.speakerCount == 1
    assert doc.languages == ["en"]
    # Two segments under merge_gap_ms (default 750ms) with same speaker
    # → collapsed into one.
    assert len(doc.segments) == 1
    assert doc.segments[0].text == "Hello world"
    assert doc.segments[0].speakerLabel == "alice"
    assert doc.segments[0].startMs == 0
    assert doc.segments[0].endMs == 5000


def test_two_legs_merge_by_global_start():
    """Two participants speaking concurrently — merged transcript should
    interleave by global start time, NOT by leg index."""
    legs = [
        {
            # Alice: starts at recording t=0, says her piece at t=1-3s.
            "track": {"legId": "leg-001", "participantId": "alice", "userId": "alice", "startedAtMs": 0},
            "segments": [_seg(1.0, 3.0, "Alice talking")],
            "meta": {"language": "en"},
        },
        {
            # Bob: joined late at recording t=2s, speaks at his t=0-1
            # which is global t=2-3s — INTERLEAVED with Alice.
            "track": {"legId": "leg-002", "participantId": "bob", "userId": "bob", "startedAtMs": 2000},
            "segments": [_seg(0.0, 1.0, "Bob interrupting")],
            "meta": {"language": "en"},
        },
    ]
    doc = merge(recording_id="r1", call_id="c1", channel_arn="arn:test", legs=legs)
    assert doc.speakerCount == 2
    # Sorted by global startMs: Alice's 1000ms before Bob's 2000ms.
    assert doc.segments[0].speakerLabel == "alice"
    assert doc.segments[0].startMs == 1000
    assert doc.segments[1].speakerLabel == "bob"
    assert doc.segments[1].startMs == 2000


def test_clock_skew_correction_anchors_to_earliest():
    """If all legs report startedAtMs offsets from some upstream epoch,
    the merge anchors to the earliest. Segment timestamps in the doc
    should be relative to that anchor, NOT raw."""
    legs = [
        {
            "track": {"legId": "leg-001", "userId": "alice", "startedAtMs": 10000},
            "segments": [_seg(0.0, 1.0, "first")],
            "meta": {},
        },
        {
            "track": {"legId": "leg-002", "userId": "bob", "startedAtMs": 13000},
            "segments": [_seg(0.0, 1.0, "second")],
            "meta": {},
        },
    ]
    doc = merge(recording_id="r1", call_id="c1", channel_arn="arn:test", legs=legs)
    # Anchor is 10000ms. Alice's seg is at 0; bob's is at 3000.
    assert doc.segments[0].startMs == 0
    assert doc.segments[0].speakerLabel == "alice"
    assert doc.segments[1].startMs == 3000
    assert doc.segments[1].speakerLabel == "bob"


def test_speaker_collapse_within_gap_threshold():
    """Same speaker, consecutive segments with a small gap — collapsed
    into one. Different speaker with same gap — kept separate."""
    legs = [
        {
            "track": {"legId": "leg-001", "userId": "alice", "startedAtMs": 0},
            "segments": [
                _seg(0.0, 1.0, "first"),
                # 500ms gap < 750ms threshold → collapse
                _seg(1.5, 2.0, "second"),
                # 2000ms gap > threshold → keep separate
                _seg(4.0, 5.0, "third"),
            ],
            "meta": {},
        },
    ]
    doc = merge(recording_id="r1", call_id="c1", channel_arn="arn:test", legs=legs, merge_gap_ms=750)
    assert len(doc.segments) == 2
    assert doc.segments[0].text == "first second"
    assert doc.segments[0].startMs == 0
    assert doc.segments[0].endMs == 2000
    assert doc.segments[1].text == "third"


def test_no_collapse_across_speakers():
    """Two speakers, alternating — must NOT collapse even when gaps are tiny."""
    legs = [
        {
            "track": {"legId": "leg-001", "userId": "alice", "startedAtMs": 0},
            "segments": [_seg(0.0, 1.0, "Alice 1"), _seg(2.0, 3.0, "Alice 2")],
            "meta": {},
        },
        {
            "track": {"legId": "leg-002", "userId": "bob", "startedAtMs": 0},
            "segments": [_seg(1.0, 2.0, "Bob in the middle")],
            "meta": {},
        },
    ]
    doc = merge(recording_id="r1", call_id="c1", channel_arn="arn:test", legs=legs, merge_gap_ms=750)
    # 3 distinct speaker turns — Alice → Bob → Alice.
    assert len(doc.segments) == 3
    assert [s.speakerLabel for s in doc.segments] == ["alice", "bob", "alice"]


def test_empty_legs_returns_empty_doc():
    doc = merge(recording_id="r1", call_id="c1", channel_arn="arn:test", legs=[])
    assert doc.recordingId == "r1"
    assert doc.speakerCount == 0
    assert doc.segments == []
    assert doc.durationMs == 0


def test_speaker_label_fallback_chain():
    """userId > participantId > leg-<id>. Whatever's present takes precedence."""
    # Only userId
    legs1 = [{"track": {"legId": "leg-x", "userId": "u123", "startedAtMs": 0},
              "segments": [_seg(0, 1, "hi")], "meta": {}}]
    assert merge(recording_id="r", call_id="c", channel_arn="a", legs=legs1).segments[0].speakerId == "u123"

    # No userId, but participantId
    legs2 = [{"track": {"legId": "leg-x", "participantId": "p999", "startedAtMs": 0},
              "segments": [_seg(0, 1, "hi")], "meta": {}}]
    assert merge(recording_id="r", call_id="c", channel_arn="a", legs=legs2).segments[0].speakerId == "p999"

    # Neither — fall through to leg-id
    legs3 = [{"track": {"legId": "leg-zzz", "startedAtMs": 0},
              "segments": [_seg(0, 1, "hi")], "meta": {}}]
    assert merge(recording_id="r", call_id="c", channel_arn="a", legs=legs3).segments[0].speakerId == "leg-leg-zzz"


def test_languages_dedup_and_sort():
    legs = [
        {"track": {"legId": "a", "userId": "u1", "startedAtMs": 0},
         "segments": [_seg(0, 1, "x")], "meta": {"language": "en"}},
        {"track": {"legId": "b", "userId": "u2", "startedAtMs": 0},
         "segments": [_seg(0, 1, "y")], "meta": {"language": "es"}},
        {"track": {"legId": "c", "userId": "u3", "startedAtMs": 0},
         "segments": [_seg(0, 1, "z")], "meta": {"language": "en"}},
    ]
    doc = merge(recording_id="r", call_id="c", channel_arn="a", legs=legs)
    assert doc.languages == ["en", "es"]


# --- Degraded (text-only engine) mode ---------------------------------------

def test_leg_granularity_and_none_confidence_survive_merge():
    """opensuperwhisper yields one text-only segment per leg with None
    confidences. Merge must label the doc engine + leg granularity and
    must NOT invent confidence numbers."""
    legs = [
        {
            "track": {"legId": "leg-001", "userId": "alice", "startedAtMs": 1000},
            "segments": [Segment(start=0.0, end=8.0, text="hi there", no_speech_prob=None, avg_logprob=None)],
            "meta": {"language": None, "engine": "opensuperwhisper", "timestampGranularity": "leg"},
        },
        {
            "track": {"legId": "leg-002", "userId": "bob", "startedAtMs": 1200},
            "segments": [Segment(start=0.0, end=7.5, text="hello", no_speech_prob=None, avg_logprob=None)],
            "meta": {"language": None, "engine": "opensuperwhisper", "timestampGranularity": "leg"},
        },
    ]
    doc = merge(
        recording_id="r1", call_id="c1", channel_arn="arn:test",
        legs=legs, engine="opensuperwhisper",
    )
    assert doc.engine == "opensuperwhisper"
    assert doc.timestampGranularity == "leg"
    assert doc.speakerCount == 2
    assert all(s.avgLogprob is None and s.noSpeechProb is None for s in doc.segments)
    # to_dict serializes None confidences as null, and carries the engine.
    d = doc.to_dict()
    assert d["engine"] == "opensuperwhisper"
    assert d["timestampGranularity"] == "leg"
    assert d["segments"][0]["avgLogprob"] is None


def test_same_speaker_none_confidence_collapse_does_not_average():
    legs = [
        {
            "track": {"legId": "leg-001", "userId": "alice", "startedAtMs": 0},
            "segments": [
                Segment(start=0.0, end=1.0, text="a", no_speech_prob=None, avg_logprob=None),
                Segment(start=1.2, end=2.0, text="b", no_speech_prob=None, avg_logprob=None),
            ],
            "meta": {"timestampGranularity": "leg"},
        },
    ]
    doc = merge(recording_id="r", call_id="c", channel_arn="a", legs=legs, engine="opensuperwhisper")
    assert len(doc.segments) == 1  # collapsed
    assert doc.segments[0].text == "a b"
    assert doc.segments[0].avgLogprob is None


def test_default_engine_metadata_for_faster_whisper_shape():
    legs = [
        {
            "track": {"legId": "leg-001", "userId": "alice", "startedAtMs": 0},
            "segments": [_seg(0.0, 2.0, "hey")],
            "meta": {"language": "en"},
        },
    ]
    doc = merge(recording_id="r", call_id="c", channel_arn="a", legs=legs, engine="faster-whisper")
    assert doc.engine == "faster-whisper"
    assert doc.timestampGranularity == "segment"
