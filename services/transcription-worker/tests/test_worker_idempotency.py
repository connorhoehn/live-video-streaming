"""A redelivered job must not transcribe or publish twice.

transcript.job.json, written next to transcript.json, records the job's
fingerprint (its set of legs) and how far the run got: "written" after the
transcript is stored, "published" after transcript.ready went out.
"""

from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import worker  # noqa: E402
from src.config import load as load_config  # noqa: E402
from src.mq_client import MQError  # noqa: E402
from tests.fakes import (  # noqa: E402
    RECORD_KEY,
    TRANSCRIPT_KEY,
    FakeMQ,
    FakeStorage,
    FakeTranscriber,
    install_media,
    job,
    message,
    track,
)

READY = "transcription-transcript-ready"


@pytest.fixture
def cfg():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


def _deliver(cfg, storage, mq, transcriber, body=None, receive_count=1):
    return worker._process_message(message(body, receive_count=receive_count), cfg, storage, transcriber, mq)


def test_completed_job_is_not_redone_on_redelivery(cfg, monkeypatch):
    install_media(monkeypatch)
    storage, mq, transcriber = FakeStorage(), FakeMQ(), FakeTranscriber()

    assert _deliver(cfg, storage, mq, transcriber) == "completed"
    assert storage.record()["state"] == "published"
    assert len(transcriber.calls) == 1

    assert _deliver(cfg, storage, mq, transcriber) == "already_complete"
    assert len(transcriber.calls) == 1
    assert storage.fetched == [track(1)["url"]]
    assert len(mq.sent_to(READY)) == 1
    assert mq.deleted == ["rh-1", "rh-1"]


def test_publish_is_redone_without_transcribing_when_it_did_not_go_out(cfg, monkeypatch):
    install_media(monkeypatch)
    storage, mq, transcriber = FakeStorage(), FakeMQ(), FakeTranscriber()
    mq.send_error[READY] = MQError(503, "HttpError", "down")

    assert _deliver(cfg, storage, mq, transcriber) == "retry_scheduled"
    record = storage.record()
    assert record["state"] == "written"
    assert record["transcriptKey"] == TRANSCRIPT_KEY

    del mq.send_error[READY]
    assert _deliver(cfg, storage, mq, transcriber, receive_count=2) == "republished"
    assert len(transcriber.calls) == 1
    [ready] = mq.sent_to(READY)
    assert ready["body"]["payload"]["transcriptKey"] == TRANSCRIPT_KEY
    assert ready["body"]["payload"]["speakerCount"] == record["speakerCount"]
    assert storage.record()["state"] == "published"


def test_job_with_a_different_set_of_legs_is_transcribed_again(cfg, monkeypatch):
    install_media(monkeypatch)
    storage, mq, transcriber = FakeStorage(), FakeMQ(), FakeTranscriber()
    _deliver(cfg, storage, mq, transcriber)

    assert _deliver(cfg, storage, mq, transcriber, body=job(tracks=[track(1), track(2)])) == "completed"
    assert len(transcriber.calls) == 3
    assert len(mq.sent_to(READY)) == 2


def test_fingerprint_ignores_host_and_presigned_query():
    a = [track(1, url="http://lvs-0:3901/x/peer_leg-001.mp4?X-Amz-Signature=aaa")]
    b = [track(1, url="http://lvs-1:3901/x/peer_leg-001.mp4?X-Amz-Signature=bbb")]
    c = [track(1, url="http://lvs-1:3901/x/peer_leg-002.mp4")]
    assert worker.job_fingerprint(a) == worker.job_fingerprint(b)
    assert worker.job_fingerprint(a) != worker.job_fingerprint(c)


def test_fingerprint_ignores_track_order():
    assert worker.job_fingerprint([track(1), track(2)]) == worker.job_fingerprint([track(2), track(1)])


def test_unreadable_job_record_is_ignored(cfg, monkeypatch):
    install_media(monkeypatch)
    storage, mq, transcriber = FakeStorage(), FakeMQ(), FakeTranscriber()
    storage.objects[RECORD_KEY] = b"{torn"
    assert _deliver(cfg, storage, mq, transcriber) == "completed"
    assert len(transcriber.calls) == 1
