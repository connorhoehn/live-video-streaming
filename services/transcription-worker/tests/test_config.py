"""Tests for config.load() — env-var parsing with safe defaults."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import config  # noqa: E402


def test_defaults_when_env_unset():
    with patch.dict(os.environ, {}, clear=True):
        cfg = config.load()
    assert cfg.mq_url == "http://mq-message-queue:3000"
    assert cfg.mq_wait_seconds == 20
    assert cfg.mq_visibility_timeout == 600
    assert cfg.mq_heartbeat_seconds == 120
    assert cfg.jobs_dlq == "transcription-job-queued-dlq"
    assert cfg.max_attempts == 3
    assert cfg.retry_base_seconds == 30
    assert cfg.retry_max_seconds == 600
    assert cfg.max_legs == 64
    assert cfg.max_audio_seconds == 12 * 3600
    assert cfg.max_leg_bytes == 4 * 1024**3
    assert cfg.ffmpeg_timeout_per_media_second == 0.25
    assert cfg.ffmpeg_timeout_min_seconds == 60
    assert cfg.ffmpeg_timeout_max_seconds == 3600
    assert cfg.jobs_queue == "transcription-job-queued"
    assert cfg.summaries_queue == "transcription-transcript-ready"
    assert cfg.destination == "local"
    assert cfg.recording_dir == "/recordings"
    assert cfg.whisper_model == "distil-large-v3"
    assert cfg.whisper_compute_type == "int8"
    assert cfg.whisper_beam_size == 5
    assert cfg.whisper_language == ""


def test_overrides():
    overrides = {
        "MQ_URL": "http://test-mq:9999",
        "MQ_WAIT_SECONDS": "10",
        "MQ_VISIBILITY_TIMEOUT": "120",
        "MQ_HEARTBEAT_SECONDS": "40",
        "MQ_JOBS_QUEUE": "test-jobs",
        "RECORDING_DESTINATION": "s3",
        "RECORDING_DIR": "/data",
        "S3_BUCKET": "my-bucket",
        "S3_REGION": "us-west-2",
        "S3_ENDPOINT": "http://minio:9000",
        "WHISPER_MODEL": "small",
        "WHISPER_BEAM_SIZE": "3",
        "WHISPER_LANGUAGE": "en",
        "MAX_MESSAGES_BEFORE_EXIT": "5",
    }
    with patch.dict(os.environ, overrides, clear=True):
        cfg = config.load()
    assert cfg.mq_url == "http://test-mq:9999"
    assert cfg.mq_wait_seconds == 10
    assert cfg.mq_visibility_timeout == 120
    assert cfg.jobs_queue == "test-jobs"
    assert cfg.destination == "s3"
    assert cfg.s3_bucket == "my-bucket"
    assert cfg.s3_region == "us-west-2"
    assert cfg.s3_endpoint == "http://minio:9000"
    assert cfg.whisper_model == "small"
    assert cfg.whisper_beam_size == 3
    assert cfg.whisper_language == "en"
    assert cfg.max_messages_before_exit == 5


def test_s3_endpoint_empty_string_becomes_none():
    """boto3 treats endpoint_url=None as 'use AWS default'. Empty
    string would be a misconfig — coerce to None."""
    with patch.dict(os.environ, {"S3_ENDPOINT": ""}, clear=True):
        cfg = config.load()
    assert cfg.s3_endpoint is None


def test_token_origins_default_to_lvs_base_url_origin():
    with patch.dict(os.environ, {}, clear=True):
        cfg = config.load()
    assert cfg.lvs_token_origins == ("http://host.docker.internal:3901",)
    with patch.dict(os.environ, {"LVS_BASE_URL": "https://LVS.example/api/"}, clear=True):
        cfg = config.load()
    assert cfg.lvs_token_origins == ("https://lvs.example:443",)


def test_token_origins_explicit_list_replaces_default():
    env = {
        "LVS_BASE_URL": "http://127.0.0.1:3901",
        "LVS_TOKEN_ORIGINS": "http://lvs-0.lvs:3901, http://lvs-1.lvs:3901",
    }
    with patch.dict(os.environ, env, clear=True):
        cfg = config.load()
    assert cfg.lvs_token_origins == ("http://lvs-0.lvs:3901", "http://lvs-1.lvs:3901")


def test_token_origins_empty_when_lvs_base_url_blank():
    with patch.dict(os.environ, {"LVS_BASE_URL": ""}, clear=True):
        cfg = config.load()
    assert cfg.lvs_token_origins == ()


def test_token_origins_reject_non_http_entries():
    with patch.dict(os.environ, {"LVS_TOKEN_ORIGINS": "file:///etc"}, clear=True):
        with pytest.raises(ValueError):
            config.load()


def test_s3_allowed_buckets_default_and_override():
    with patch.dict(os.environ, {"S3_BUCKET": "recs"}, clear=True):
        assert config.load().s3_allowed_buckets == ("recs",)
    with patch.dict(os.environ, {}, clear=True):
        assert config.load().s3_allowed_buckets == ()
    env = {"S3_BUCKET": "recs", "S3_ALLOWED_BUCKETS": "recs,legacy-recs"}
    with patch.dict(os.environ, env, clear=True):
        assert config.load().s3_allowed_buckets == ("recs", "legacy-recs")


def test_mq_admin_token_defaults_empty_and_reads_env():
    with patch.dict(os.environ, {}, clear=True):
        assert config.load().mq_admin_token == ""
    with patch.dict(os.environ, {"MQ_ADMIN_TOKEN": "op-token"}, clear=True):
        assert config.load().mq_admin_token == "op-token"
