"""Merge per-leg Whisper segments into a single timeline-aligned
transcript with speaker attribution.

Each leg's Whisper output starts at t=0 relative to the leg's audio
file, but each leg started at a different wall-clock offset within the
recording (startedAtMs from the SFU's tracks[] metadata). The merge
applies that offset, sorts everything by global start time, and
attaches a stable speaker label per leg.

Speaker label resolution priority (highest first):
  1. `userId` from the track metadata (durable across calls)
  2. `participantId` (per-call SFU identity)
  3. `Speaker {legIndex+1}` (fallback when neither is set)

A small post-process collapses consecutive segments from the same
speaker that are within `merge_gap_ms` of each other — keeps the
transcript readable rather than chopped at Whisper's internal segment
boundaries.
"""

from __future__ import annotations

from dataclasses import dataclass, field, asdict
from typing import Any

from .transcribe import Segment


@dataclass
class TranscriptSegment:
    """The merged, attributed segment shape written to transcript.json.
    Times are in milliseconds, anchored to the recording's startedAt
    epoch (= the earliest leg's startedAtMs).
    """
    startMs: int
    endMs: int
    speakerId: str  # opaque stable identifier (userId or participantId)
    speakerLabel: str  # human-readable (displayName when available)
    text: str
    # Diagnostic — keep the raw confidence so a UI or downstream filter
    # can flag low-quality stretches. None when the engine doesn't emit
    # confidences (opensuperwhisper) — serialized as JSON null rather
    # than a fabricated score.
    avgLogprob: float | None
    noSpeechProb: float | None


@dataclass
class TranscriptDoc:
    recordingId: str
    callId: str
    channelArn: str
    durationMs: int
    speakerCount: int
    languages: list[str]
    # Which ASR engine produced this transcript ("faster-whisper" /
    # "opensuperwhisper"). Lets consumers — and the e2e transcription
    # gate — verify provenance instead of guessing.
    engine: str = ""
    # "segment" — within-leg Whisper segment timing (faster-whisper).
    # "leg" — one segment per leg spanning the whole leg; the engine
    # yielded text only, so no finer alignment exists.
    timestampGranularity: str = "segment"
    segments: list[TranscriptSegment] = field(default_factory=list)

    def to_dict(self) -> dict[str, Any]:
        return {
            "recordingId": self.recordingId,
            "callId": self.callId,
            "channelArn": self.channelArn,
            "durationMs": self.durationMs,
            "speakerCount": self.speakerCount,
            "languages": self.languages,
            "engine": self.engine,
            "timestampGranularity": self.timestampGranularity,
            "segments": [asdict(s) for s in self.segments],
        }


def _avg_or_none(a: float | None, b: float | None) -> float | None:
    """Collapse-time confidence average that never invents a number:
    if either side is unknown the result is unknown."""
    if a is None or b is None:
        return None
    return (a + b) / 2


def merge(
    *,
    recording_id: str,
    call_id: str,
    channel_arn: str,
    legs: list[dict[str, Any]],
    merge_gap_ms: int = 750,
    engine: str = "",
) -> TranscriptDoc:
    """Combine per-leg Whisper output into a single transcript doc.

    Each entry in `legs` must carry:
      - track: the raw track metadata from MQ payload
        ({legId, participantId, userId?, url, startedAtMs, endedAtMs, ...})
      - segments: list[Segment] from transcribe()
      - meta: dict from transcribe()
    """
    # Anchor: earliest startedAtMs across all legs. Times in the output
    # transcript are offsets from this. If we anchored to recording-start
    # (which we don't have explicitly), the result would be the same
    # because the earliest leg started at recording-start by construction.
    if not legs:
        return TranscriptDoc(
            recordingId=recording_id,
            callId=call_id,
            channelArn=channel_arn,
            durationMs=0,
            speakerCount=0,
            languages=[],
            engine=engine,
        )
    # Degraded-timeline detection: if ANY leg came from a text-only
    # engine (meta.timestampGranularity == "leg"), the merged doc's
    # timeline is only leg-accurate. Honest label > false precision.
    granularity = (
        "leg"
        if any(
            (leg.get("meta") or {}).get("timestampGranularity") == "leg"
            for leg in legs
        )
        else "segment"
    )
    anchor_ms = min(int(leg["track"].get("startedAtMs", 0)) for leg in legs)

    all_segments: list[TranscriptSegment] = []
    speakers: set[str] = set()
    languages: set[str] = set()
    max_end_ms = 0

    for leg in legs:
        track = leg["track"]
        leg_started_ms = int(track.get("startedAtMs", anchor_ms)) - anchor_ms
        speaker_id = (
            track.get("userId")
            or track.get("participantId")
            or f"leg-{track.get('legId', '?')}"
        )
        speaker_label = (
            track.get("displayName")
            or track.get("userId")
            or track.get("participantId")
            or speaker_id
        )
        speakers.add(speaker_id)
        meta = leg.get("meta") or {}
        lang = meta.get("language")
        if lang:
            languages.add(lang)
        for seg in leg["segments"]:
            start_ms = int(seg.start * 1000) + leg_started_ms
            end_ms = int(seg.end * 1000) + leg_started_ms
            max_end_ms = max(max_end_ms, end_ms)
            all_segments.append(
                TranscriptSegment(
                    startMs=start_ms,
                    endMs=end_ms,
                    speakerId=speaker_id,
                    speakerLabel=speaker_label,
                    text=seg.text,
                    avgLogprob=seg.avg_logprob,
                    noSpeechProb=seg.no_speech_prob,
                )
            )

    # Sort by global start time. Stable sort so segments from the same
    # leg keep their relative order if two legs happen to share a start.
    all_segments.sort(key=lambda s: (s.startMs, s.speakerId))

    # Collapse consecutive same-speaker segments with small gaps.
    collapsed: list[TranscriptSegment] = []
    for seg in all_segments:
        if (
            collapsed
            and collapsed[-1].speakerId == seg.speakerId
            and seg.startMs - collapsed[-1].endMs <= merge_gap_ms
        ):
            prev = collapsed[-1]
            prev.endMs = seg.endMs
            prev.text = f"{prev.text} {seg.text}".strip()
            # Average the confidence metrics weighted by segment count;
            # cheap approximation, useful for downstream quality filters.
            # None-propagating: an unknown confidence stays unknown.
            prev.avgLogprob = _avg_or_none(prev.avgLogprob, seg.avgLogprob)
            prev.noSpeechProb = _avg_or_none(prev.noSpeechProb, seg.noSpeechProb)
        else:
            collapsed.append(seg)

    return TranscriptDoc(
        recordingId=recording_id,
        callId=call_id,
        channelArn=channel_arn,
        durationMs=max_end_ms,
        speakerCount=len(speakers),
        languages=sorted(languages),
        engine=engine,
        timestampGranularity=granularity,
        segments=collapsed,
    )
