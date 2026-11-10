"""Job ids that become storage paths must be validated before use.

`recordingId` and the sanitised `channelArn` are joined into the
transcript's storage key (`<arnSafe>/<recordingId>/transcript.json`). A job
that smuggles path syntax through either one must be rejected as malformed
(deleted, never written) instead of steering the write elsewhere.
"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import worker  # noqa: E402
from src.config import load as load_config  # noqa: E402
from src.mq_client import Message  # noqa: E402


class _FakeStorage:
    def __init__(self) -> None:
        self.fetched: list[str] = []
        self.puts: list[str] = []

    def fetch(self, url: str) -> bytes:
        self.fetched.append(url)
        return b""

    def put(self, key: str, body, content_type: str = "application/json") -> str:
        self.puts.append(key)
        return f"file:///recordings/{key}"


class _FakeMQ:
    def __init__(self) -> None:
        self.deleted: list[str] = []
        self.sent: list[tuple[str, dict]] = []

    def delete(self, queue: str, receipt: str) -> None:
        self.deleted.append(receipt)

    def send(self, queue: str, body: dict) -> None:
        self.sent.append((queue, body))


class _NoTranscriber:
    engine_name = "test"

    def transcribe(self, wav_path: str):  # pragma: no cover — never reached
        raise AssertionError("must not transcribe")


VALID_ID = "2026-08-23T20-14-20-466Z-ca6a924e"


def _run(body: dict, monkeypatch) -> tuple[_FakeStorage, _FakeMQ]:
    # The audio probe would shell out to ffprobe; every leg is "silent" here
    # so the job reaches the transcript write without real media.
    monkeypatch.setattr(worker, "probe_has_audio", lambda _b: False)
    storage, mq = _FakeStorage(), _FakeMQ()
    msg = Message(message_id="m1", receipt_handle="rh-1", body=body, receive_count=1)
    worker._process_message(msg, load_config(), storage, _NoTranscriber(), mq)
    return storage, mq


def _job(**overrides) -> dict:
    job = {
        "recordingId": VALID_ID,
        "callId": "call-1",
        "channelArn": "arn:local:ivs:channel/abc",
        "tracks": [{"legId": "leg-001", "url": "file:///r/peer_leg-001.mp4", "kind": "audio"}],
    }
    job.update(overrides)
    return job


@pytest.mark.parametrize(
    "recording_id",
    ["../../etc", "..", ".", "a/b", "/abs", "a\\b", "rec\x00id", "-leading-dash", "x" * 200],
)
def test_unsafe_recording_id_is_rejected_without_io(recording_id, monkeypatch):
    storage, mq = _run(_job(recordingId=recording_id), monkeypatch)
    assert storage.fetched == []
    assert storage.puts == []
    assert mq.deleted == ["rh-1"]
    assert mq.sent == []


@pytest.mark.parametrize("arn", ["", ".", ".."])
def test_channel_arn_that_sanitises_to_a_path_token_is_rejected(arn, monkeypatch):
    storage, mq = _run(_job(channelArn=arn), monkeypatch)
    assert storage.puts == []
    assert mq.deleted == ["rh-1"]
    assert mq.sent == []


def test_valid_job_writes_transcript_under_expected_key(monkeypatch):
    storage, mq = _run(_job(), monkeypatch)
    assert storage.puts == [f"arn_local_ivs_channel_abc/{VALID_ID}/transcript.json"]
    assert mq.deleted == ["rh-1"]
    assert len(mq.sent) == 1
