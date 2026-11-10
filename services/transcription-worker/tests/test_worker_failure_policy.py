"""Retry and dead-letter policy for failing jobs.

Permanent failures (malformed job, missing source, unsupported media) go to
the dead-letter queue on the first attempt. Transient ones are retried after
a short exponential backoff and dead-lettered on the
TRANSCRIPTION_MAX_ATTEMPTS-th receive. Dead-lettering forwards the original
body unchanged, with the reason in message attributes, then deletes the
original. Failure logs carry the job's ids but never a token or a presigned
query string.
"""

from __future__ import annotations

import dataclasses
import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

import httpx
import pytest
from structlog.testing import capture_logs

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import worker  # noqa: E402
from src.audio import AudioError  # noqa: E402
from src.config import load as load_config  # noqa: E402
from src.engine_osw import EngineError  # noqa: E402
from src.mq_client import MQError  # noqa: E402
from src.storage import LocalBackend, StorageError  # noqa: E402
from tests.fakes import (  # noqa: E402
    VALID_ID,
    FakeMQ,
    FakeStorage,
    FakeTranscriber,
    install_media,
    job,
    message,
    track,
)

DLQ = "transcription-job-queued-dlq"
READY = "transcription-transcript-ready"


@pytest.fixture
def cfg():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


def _run(cfg, monkeypatch, *, storage=None, transcriber=None, mq=None, receive_count=1, body=None, raw=None, extract_error=None):
    install_media(monkeypatch, extract_error=extract_error)
    storage = storage or FakeStorage()
    mq = mq or FakeMQ()
    msg = message(body, receive_count=receive_count, raw=raw)
    outcome = worker._process_message(msg, cfg, storage, transcriber or FakeTranscriber(), mq)
    return outcome, storage, mq


# ── permanent failures dead-letter at once ──────────────────────────────────

def test_missing_source_is_dead_lettered_on_first_attempt(cfg, monkeypatch):
    url = track(1)["url"]
    storage = FakeStorage({url: StorageError("local read miss", permanent=True, reason="source_missing")})
    outcome, _, mq = _run(cfg, monkeypatch, storage=storage)

    assert outcome == "dead_lettered"
    [dead] = mq.sent
    assert dead["queue"] == DLQ
    # The body is forwarded byte-for-byte so a redrive replays the job.
    assert dead["body"] == json.dumps(job())
    assert dead["attributes"]["FailureReason"] == "source_missing"
    assert dead["attributes"]["FailurePermanent"] == "true"
    assert dead["attributes"]["OriginalMessageId"] == "m1"
    assert dead["attributes"]["SourceQueue"] == "transcription-job-queued"
    assert dead["attributes"]["ReceiveCount"] == "1"
    assert mq.deleted == ["rh-1"]
    assert mq.visibility == []


def test_unparseable_body_is_dead_lettered_with_raw_text(cfg, monkeypatch):
    raw = "{not json"
    outcome, storage, mq = _run(cfg, monkeypatch, body={"_raw": raw, "_parse_error": True}, raw=raw)
    assert outcome == "dead_lettered"
    assert mq.sent[0]["body"] == raw
    assert mq.sent[0]["attributes"]["FailureReason"] == "malformed_job"
    assert storage.fetched == []


@pytest.mark.parametrize("body", [{"recordingId": VALID_ID}, job(tracks=[]), job(tracks="x"), job(tracks=["x"])])
def test_job_without_usable_tracks_is_malformed(cfg, monkeypatch, body):
    outcome, storage, mq = _run(cfg, monkeypatch, body=body)
    assert outcome == "dead_lettered"
    assert mq.sent[0]["attributes"]["FailureReason"] == "malformed_job"
    assert storage.fetched == []


def test_undecodable_media_is_dead_lettered_on_first_attempt(cfg, monkeypatch):
    error = AudioError("ffmpeg exit 1: Invalid data", permanent=True, reason="unsupported_media")
    outcome, _, mq = _run(cfg, monkeypatch, extract_error=error)
    assert outcome == "dead_lettered"
    assert mq.sent[0]["attributes"]["FailureReason"] == "unsupported_media"


# ── transient failures back off, then dead-letter ───────────────────────────

@pytest.mark.parametrize(
    "error, reason",
    [
        (StorageError("http fetch → 503"), "storage_unavailable"),
        (AudioError("ffmpeg timed out after 60s", reason="ffmpeg_timeout"), "ffmpeg_timeout"),
        (EngineError("engine crashed"), "engine_error"),
        (RuntimeError("bug"), "unexpected_error"),
    ],
)
def test_transient_failure_is_retried_after_short_backoff(cfg, monkeypatch, error, reason):
    transcriber = FakeTranscriber(fail_with=error)
    with capture_logs() as logs:
        outcome, _, mq = _run(cfg, monkeypatch, transcriber=transcriber)
    assert outcome == "retry_scheduled"
    assert mq.visibility == [("rh-1", 30)]
    assert mq.deleted == []
    assert mq.sent == []
    failed = next(e for e in logs if e["event"] == "transcription_failed")
    assert failed["reason"] == reason
    assert failed["permanent"] is False


def test_backoff_grows_per_attempt_and_is_capped(cfg, monkeypatch):
    cfg = dataclasses.replace(cfg, max_attempts=10, retry_base_seconds=30, retry_max_seconds=100)
    delays = []
    for rc in (1, 2, 3, 4):
        _, _, mq = _run(cfg, monkeypatch, transcriber=FakeTranscriber(fail_with=EngineError("x")), receive_count=rc)
        delays.append(mq.visibility[-1][1])
    assert delays == [30, 60, 100, 100]


def test_transient_failure_on_last_attempt_is_dead_lettered(cfg, monkeypatch):
    outcome, _, mq = _run(
        cfg, monkeypatch, transcriber=FakeTranscriber(fail_with=EngineError("engine crashed")), receive_count=3
    )
    assert outcome == "dead_lettered"
    [dead] = mq.sent
    assert dead["queue"] == DLQ
    assert dead["attributes"]["FailureReason"] == "engine_error"
    assert dead["attributes"]["FailurePermanent"] == "false"
    assert dead["attributes"]["ReceiveCount"] == "3"
    assert "engine crashed" in dead["attributes"]["FailureDetail"]
    assert mq.deleted == ["rh-1"]


def test_max_attempts_comes_from_env(monkeypatch):
    with patch.dict(os.environ, {"TRANSCRIPTION_MAX_ATTEMPTS": "5"}, clear=True):
        cfg = load_config()
    outcome, _, _ = _run(cfg, monkeypatch, transcriber=FakeTranscriber(fail_with=EngineError("x")), receive_count=3)
    assert outcome == "retry_scheduled"


def test_failed_dlq_send_keeps_the_original_message(cfg, monkeypatch):
    mq = FakeMQ()
    mq.send_error[DLQ] = MQError(503, "HttpError", "down")
    url = track(1)["url"]
    storage = FakeStorage({url: StorageError("gone", permanent=True, reason="source_missing")})
    outcome, _, mq = _run(cfg, monkeypatch, storage=storage, mq=mq)
    assert outcome == "left_in_flight"
    assert mq.deleted == []


# ── failure logs: ids yes, secrets no ───────────────────────────────────────

SIGNED = "http://lvs:3901/api/channels/a/recordings/r/segments/p.mp4?X-Amz-Signature=SIGSECRET&token=QSECRET"


def test_failure_logs_carry_ids_but_no_token_or_query_string(cfg, monkeypatch, tmp_path):
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(503, text=f"upstream echoed {req.url}")

    storage = LocalBackend(recording_dir=str(tmp_path), lvs_base_url="http://lvs:3901", lvs_admin_token="TOKENSECRET")
    storage._http.close()
    storage._http = httpx.Client(transport=httpx.MockTransport(handler))

    with capture_logs() as logs:
        outcome, _, mq = _run(cfg, monkeypatch, storage=storage, body=job(tracks=[track(1, url=SIGNED)]), receive_count=3)

    assert outcome == "dead_lettered"
    failed = next(e for e in logs if e["event"] == "transcription_failed")
    assert failed["recording_id"] == VALID_ID
    assert failed["call_id"] == "call-1"
    assert failed["message_id"] == "m1"
    assert "/segments/p.mp4" in failed["error"]
    dumped = json.dumps(logs, default=str) + json.dumps(mq.sent[0]["attributes"])
    for secret in ("SIGSECRET", "QSECRET", "TOKENSECRET"):
        assert secret not in dumped


def test_unexpected_error_traceback_is_scrubbed(cfg, monkeypatch):
    transcriber = FakeTranscriber(fail_with=ValueError(f"cannot handle {SIGNED}"))
    with capture_logs() as logs:
        _run(cfg, monkeypatch, transcriber=transcriber)
    failed = next(e for e in logs if e["event"] == "transcription_failed")
    assert "ValueError" in failed["traceback"]
    assert "SIGSECRET" not in json.dumps(logs, default=str)
