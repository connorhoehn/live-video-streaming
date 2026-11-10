"""Visibility heartbeat and graceful shutdown.

While a job runs, its message's visibility is renewed so a long job is not
redelivered mid-run. The service may rotate the receipt handle on each
renewal; every later call must use the newest one. The heartbeat stops on
completion, failure and shutdown. On SIGTERM a running job stops at the next
leg boundary and hands its message straight back (visibility 0).
"""

from __future__ import annotations

import dataclasses
import os
import sys
import threading
import time
from pathlib import Path
from unittest.mock import patch

import pytest
import structlog

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import worker  # noqa: E402
from src.config import load as load_config  # noqa: E402
from src.engine_osw import EngineError  # noqa: E402
from src.lease import JobLease  # noqa: E402
from src.mq_client import MQError  # noqa: E402
from tests.fakes import (  # noqa: E402
    FakeMQ,
    FakeStorage,
    FakeTranscriber,
    install_media,
    job,
    lost_receipt_error,
    message,
    track,
)

TICK = 0.01


@pytest.fixture
def cfg():
    with patch.dict(os.environ, {}, clear=True):
        base = load_config()
    return dataclasses.replace(base, mq_heartbeat_seconds=TICK)


@pytest.fixture(autouse=True)
def clear_shutdown():
    worker.shutdown_event.clear()
    yield
    worker.shutdown_event.clear()


def _slow_transcriber(**kwargs):
    # Long enough for several heartbeats.
    return FakeTranscriber(on_call=lambda _p: time.sleep(TICK * 8), **kwargs)


def _wait_for(predicate, timeout=2.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(TICK / 2)
    return False


# ── JobLease ────────────────────────────────────────────────────────────────

def _lease(mq):
    return JobLease(mq, "jobs", "rh-1", visibility_s=600, interval_s=TICK, logger=structlog.get_logger())


def test_lease_renews_and_follows_rotated_handles():
    mq = FakeMQ(rotate=True)
    lease = _lease(mq)
    lease.start()
    assert _wait_for(lambda: len(mq.visibility) >= 3)
    lease.stop()
    handles = [h for h, _ in mq.visibility]
    # Each renewal used the handle the previous one returned.
    assert handles[:3] == ["rh-1", "rh-1~1", "rh-1~2"]
    assert all(seconds == 600 for _, seconds in mq.visibility)
    assert lease.receipt_handle == f"rh-1~{len(mq.visibility)}"


def test_lease_stop_ends_renewals():
    mq = FakeMQ()
    lease = _lease(mq)
    lease.start()
    assert _wait_for(lambda: len(mq.visibility) >= 1)
    lease.stop()
    count = len(mq.visibility)
    time.sleep(TICK * 5)
    assert len(mq.visibility) == count
    lease.stop()  # idempotent


def test_lease_marks_itself_lost_when_the_handle_is_gone():
    mq = FakeMQ()
    mq.visibility_error = lost_receipt_error()
    lease = _lease(mq)
    lease.start()
    assert _wait_for(lambda: lease.lost)
    time.sleep(TICK * 5)
    assert len(mq.visibility) == 1  # gave up after the first answer
    lease.stop()


def test_lease_keeps_trying_through_transient_errors():
    mq = FakeMQ()
    mq.visibility_error = MQError(503, "HttpError", "busy")
    lease = _lease(mq)
    lease.start()
    assert _wait_for(lambda: len(mq.visibility) >= 3)
    lease.stop()
    assert not lease.lost


# ── heartbeat inside the worker ─────────────────────────────────────────────

def test_long_job_is_kept_leased_and_deleted_with_the_latest_handle(cfg, monkeypatch):
    install_media(monkeypatch)
    mq = FakeMQ(rotate=True)
    outcome = worker._process_message(message(), cfg, FakeStorage(), _slow_transcriber(), mq)
    assert outcome == "completed"
    assert len(mq.visibility) >= 2
    assert mq.deleted == [f"rh-1~{len(mq.visibility)}"]
    renewals = len(mq.visibility)
    time.sleep(TICK * 5)
    assert len(mq.visibility) == renewals  # heartbeat stopped


def test_heartbeat_stops_on_failure_and_backoff_uses_latest_handle(cfg, monkeypatch):
    install_media(monkeypatch)
    mq = FakeMQ(rotate=True)
    transcriber = _slow_transcriber(fail_with=EngineError("crashed"))
    outcome = worker._process_message(message(), cfg, FakeStorage(), transcriber, mq)
    assert outcome == "retry_scheduled"
    *renewals, backoff = mq.visibility
    assert renewals, "the job ran long enough to renew"
    assert backoff == (f"rh-1~{len(renewals)}", 30)
    count = len(mq.visibility)
    time.sleep(TICK * 5)
    assert len(mq.visibility) == count


def test_lost_lease_leaves_the_message_alone(cfg, monkeypatch):
    install_media(monkeypatch)
    mq = FakeMQ()
    mq.visibility_error = lost_receipt_error()
    transcriber = _slow_transcriber(fail_with=EngineError("crashed"))
    outcome = worker._process_message(message(receive_count=3), cfg, FakeStorage(), transcriber, mq)
    assert outcome == "left_in_flight"
    assert mq.sent == []
    assert mq.deleted == []


# ── shutdown ────────────────────────────────────────────────────────────────

def test_shutdown_mid_job_releases_the_message_at_the_next_leg(cfg, monkeypatch):
    install_media(monkeypatch)
    mq = FakeMQ()
    storage = FakeStorage()
    transcriber = FakeTranscriber(on_call=lambda _p: worker.shutdown_event.set())
    outcome = worker._process_message(message(job(tracks=[track(1), track(2)])), cfg, storage, transcriber, mq)
    assert outcome == "released"
    assert storage.fetched == [track(1)["url"]]  # second leg never started
    assert mq.visibility[-1] == ("rh-1", 0)
    assert mq.deleted == []
    assert mq.sent == []
    assert storage.puts == []


def test_message_received_after_shutdown_is_handed_back_untouched(cfg, monkeypatch):
    install_media(monkeypatch)
    worker.shutdown_event.set()
    mq, storage = FakeMQ(), FakeStorage()
    outcome = worker._process_message(message(), cfg, storage, FakeTranscriber(), mq)
    assert outcome == "released"
    assert mq.visibility == [("rh-1", 0)]
    assert storage.fetched == []


def test_heartbeat_thread_does_not_outlive_the_job(cfg, monkeypatch):
    install_media(monkeypatch)
    before = {t.name for t in threading.enumerate()}
    worker._process_message(message(), cfg, FakeStorage(), _slow_transcriber(), FakeMQ())
    after = [t for t in threading.enumerate() if t.name == "mq-lease-heartbeat"]
    assert "mq-lease-heartbeat" not in before
    assert after == []
