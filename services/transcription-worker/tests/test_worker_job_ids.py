"""Job ids that become storage paths must be validated before use.

`recordingId` and the sanitised `channelArn` are joined into the
transcript's storage key (`<arnSafe>/<recordingId>/transcript.json`). A job
that smuggles path syntax through either one must be rejected as a permanent
failure (dead-lettered, never written) instead of steering the write
elsewhere.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import worker  # noqa: E402
from src.config import load as load_config  # noqa: E402
from tests.fakes import (  # noqa: E402
    TRANSCRIPT_KEY,
    FakeMQ,
    FakeStorage,
    FakeTranscriber,
    install_media,
    job,
    message,
)
from src.audio import MediaInfo  # noqa: E402


def _run(body: dict, monkeypatch) -> tuple[FakeStorage, FakeMQ, str]:
    # Every leg is "silent" so the job reaches the transcript write without
    # real media.
    install_media(monkeypatch, info=MediaInfo(has_audio=False, duration_s=None))
    storage, mq = FakeStorage(), FakeMQ()
    outcome = worker._process_message(message(body), load_config(), storage, FakeTranscriber(), mq)
    return storage, mq, outcome


@pytest.mark.parametrize(
    "recording_id",
    ["../../etc", "..", ".", "a/b", "/abs", "a\\b", "rec\x00id", "-leading-dash", "x" * 200],
)
def test_unsafe_recording_id_is_rejected_without_io(recording_id, monkeypatch):
    storage, mq, outcome = _run(job(recordingId=recording_id), monkeypatch)
    assert outcome == "dead_lettered"
    assert storage.fetched == []
    assert storage.puts == []
    assert mq.deleted == ["rh-1"]
    [dead] = mq.sent
    assert dead["queue"] == "transcription-job-queued-dlq"
    assert dead["attributes"]["FailureReason"] == "invalid_job_ids"


@pytest.mark.parametrize("arn", ["", ".", ".."])
def test_channel_arn_that_sanitises_to_a_path_token_is_rejected(arn, monkeypatch):
    storage, mq, outcome = _run(job(channelArn=arn), monkeypatch)
    assert outcome == "dead_lettered"
    assert storage.puts == []
    assert mq.deleted == ["rh-1"]
    assert [s["queue"] for s in mq.sent] == ["transcription-job-queued-dlq"]


def test_valid_job_writes_transcript_under_expected_key(monkeypatch):
    storage, mq, outcome = _run(job(), monkeypatch)
    assert outcome == "completed"
    assert storage.puts[0] == TRANSCRIPT_KEY
    assert mq.deleted == ["rh-1"]
    assert [s["queue"] for s in mq.sent] == ["transcription-transcript-ready"]
