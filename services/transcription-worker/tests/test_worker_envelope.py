"""Regression tests for the event-catalog envelope unwrap.

platform-api publishes `transcription:job.queued` via event-catalog,
which wraps the job as {eventName, payload, metadata}. The worker
originally read recordingId/tracks at the TOP level, so every real job
was 'malformed' and deleted — zero transcripts despite queued jobs.
"""

from __future__ import annotations

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.worker import _unwrap_envelope  # noqa: E402


JOB = {
    "recordingId": "2026-08-23T20-14-20-466Z-ca6a924e",
    "callId": "unknown-arn-...",
    "channelArn": "arn:local:ivs:channel/abc",
    "tracks": [{"legId": "leg-001", "url": "file:///r/peer_leg-001.mp4"}],
}


def test_unwraps_event_catalog_envelope():
    envelope = {
        "eventName": "transcription:job.queued",
        "payload": dict(JOB),
        "metadata": {"id": "01J...", "producer": "platform-api"},
    }
    assert _unwrap_envelope(envelope) == JOB


def test_bare_payload_passes_through():
    assert _unwrap_envelope(dict(JOB)) == JOB


def test_payload_key_without_event_name_is_not_unwrapped():
    # A job that legitimately contains a `payload` field must not be
    # mistaken for an envelope.
    body = dict(JOB, payload={"nested": True})
    assert _unwrap_envelope(body) == body
