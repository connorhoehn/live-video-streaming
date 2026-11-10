"""Cost and resource limits on a job, ffmpeg timeouts, and temp-file cleanup.

A job over TRANSCRIPTION_MAX_LEGS or TRANSCRIPTION_MAX_AUDIO_SECONDS is a
permanent failure with a clear reason. ffmpeg gets a timeout proportional to
the leg's measured duration, clamped to a floor and ceiling. Downloaded legs
and WAVs never outlive the job.
"""

from __future__ import annotations

import dataclasses
import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import worker  # noqa: E402
from src.audio import AudioError, MediaInfo  # noqa: E402
from src.config import load as load_config  # noqa: E402
from tests.fakes import (  # noqa: E402
    FakeMQ,
    FakeStorage,
    FakeTranscriber,
    install_media,
    job,
    message,
    track,
)


@pytest.fixture
def cfg():
    with patch.dict(os.environ, {}, clear=True):
        return load_config()


def _run(cfg, body, storage=None, transcriber=None):
    storage = storage or FakeStorage()
    mq = FakeMQ()
    outcome = worker._process_message(message(body), cfg, storage, transcriber or FakeTranscriber(), mq)
    return outcome, storage, mq


def _reason(mq):
    return mq.sent[0]["attributes"]["FailureReason"]


def test_too_many_legs_is_a_permanent_failure_before_any_download(cfg, monkeypatch):
    install_media(monkeypatch)
    cfg = dataclasses.replace(cfg, max_legs=2)
    outcome, storage, mq = _run(cfg, job(tracks=[track(1), track(2), track(3)]))
    assert outcome == "dead_lettered"
    assert _reason(mq) == "too_many_legs"
    assert "TRANSCRIPTION_MAX_LEGS" in mq.sent[0]["attributes"]["FailureDetail"]
    assert storage.fetched == []


def test_declared_duration_over_cap_fails_before_any_download(cfg, monkeypatch):
    install_media(monkeypatch)
    cfg = dataclasses.replace(cfg, max_audio_seconds=3600)
    outcome, storage, mq = _run(cfg, job(durationMs=3601 * 1000))
    assert outcome == "dead_lettered"
    assert _reason(mq) == "media_too_long"
    assert storage.fetched == []


def test_measured_audio_over_cap_is_a_permanent_failure(cfg, monkeypatch):
    install_media(monkeypatch, info=MediaInfo(has_audio=True, duration_s=2000.0))
    cfg = dataclasses.replace(cfg, max_audio_seconds=3600)
    transcriber = FakeTranscriber()
    outcome, storage, mq = _run(cfg, job(tracks=[track(1), track(2)]), transcriber=transcriber)
    assert outcome == "dead_lettered"
    assert _reason(mq) == "media_too_long"
    # The first leg fit; the second pushed the total over and was never decoded.
    assert len(transcriber.calls) == 1


@pytest.mark.parametrize(
    "duration, expected",
    [(600.0, 150.0), (10.0, 60.0), (100_000.0, 3600.0), (None, 3600.0)],
)
def test_ffmpeg_timeout_scales_with_duration_within_floor_and_ceiling(cfg, monkeypatch, duration, expected):
    seen = install_media(monkeypatch, info=MediaInfo(has_audio=True, duration_s=duration))
    cfg = dataclasses.replace(cfg, max_audio_seconds=10**6)
    outcome, _, _ = _run(cfg, job())
    assert outcome == "completed"
    assert seen["timeouts"] == [expected]


def test_one_unreadable_leg_is_skipped(cfg, monkeypatch):
    bad = AudioError("ffprobe exit 1", permanent=True, reason="unreadable_media")

    def info(path):
        if path.endswith("leg-0.media"):
            raise bad
        return MediaInfo(has_audio=True, duration_s=5.0)

    install_media(monkeypatch, info=info)
    transcriber = FakeTranscriber()
    outcome, _, _ = _run(cfg, job(tracks=[track(1), track(2)]), transcriber=transcriber)
    assert outcome == "completed"
    assert len(transcriber.calls) == 1


def test_all_legs_unreadable_is_unsupported_media(cfg, monkeypatch):
    def info(path):
        raise AudioError("ffprobe exit 1", permanent=True, reason="unreadable_media")

    install_media(monkeypatch, info=info)
    outcome, _, mq = _run(cfg, job(tracks=[track(1), track(2)]))
    assert outcome == "dead_lettered"
    assert _reason(mq) == "unsupported_media"


def test_ffmpeg_receives_the_downloaded_file_not_bytes(cfg, monkeypatch):
    seen = install_media(monkeypatch)
    _, storage, _ = _run(cfg, job())
    assert seen["probed"] == storage.fetch_dests


@pytest.mark.parametrize("fail", [False, True])
def test_temp_files_are_removed_after_success_and_failure(cfg, monkeypatch, fail):
    seen = install_media(monkeypatch)
    transcriber = FakeTranscriber(fail_with=RuntimeError("boom") if fail else None)
    _, storage, _ = _run(cfg, job(tracks=[track(1), track(2)]), transcriber=transcriber)
    work_dirs = {os.path.dirname(p) for p in storage.fetch_dests}
    assert work_dirs, "the job downloaded nothing"
    for d in work_dirs:
        assert not os.path.exists(d)
    for wav in seen["wavs"]:
        assert not os.path.exists(wav)


def test_config_rejects_heartbeat_not_shorter_than_visibility():
    with patch.dict(os.environ, {"MQ_VISIBILITY_TIMEOUT": "60", "MQ_HEARTBEAT_SECONDS": "60"}, clear=True):
        with pytest.raises(ValueError, match="MQ_HEARTBEAT_SECONDS"):
            load_config()


def test_limits_come_from_env():
    env = {
        "TRANSCRIPTION_MAX_LEGS": "4",
        "TRANSCRIPTION_MAX_AUDIO_SECONDS": "900",
        "TRANSCRIPTION_MAX_LEG_BYTES": "1000",
        "TRANSCRIPTION_FFMPEG_TIMEOUT_PER_MEDIA_SECOND": "0.5",
        "TRANSCRIPTION_FFMPEG_TIMEOUT_MIN_SECONDS": "10",
        "TRANSCRIPTION_FFMPEG_TIMEOUT_MAX_SECONDS": "20",
    }
    with patch.dict(os.environ, env, clear=True):
        cfg = load_config()
    assert (cfg.max_legs, cfg.max_audio_seconds, cfg.max_leg_bytes) == (4, 900, 1000)
    assert (cfg.ffmpeg_timeout_per_media_second, cfg.ffmpeg_timeout_min_seconds, cfg.ffmpeg_timeout_max_seconds) == (0.5, 10, 20)


def test_leg_byte_cap_is_passed_to_storage(cfg, monkeypatch):
    install_media(monkeypatch)
    caps = []

    class CapturingStorage(FakeStorage):
        def fetch(self, url, dest_path, max_bytes):
            caps.append(max_bytes)
            return super().fetch(url, dest_path, max_bytes)

    cfg = dataclasses.replace(cfg, max_leg_bytes=12345)
    _run(cfg, job(), storage=CapturingStorage())
    assert caps == [12345]
