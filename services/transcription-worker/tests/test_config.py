"""Tests for config.load() — env-var parsing with safe defaults."""

from __future__ import annotations

import os
import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import config  # noqa: E402


def test_defaults_when_env_unset():
    with patch.dict(os.environ, {}, clear=True):
        cfg = config.load()
    assert cfg.mq_url == "http://mq-message-queue:3000"
    assert cfg.mq_wait_seconds == 20
    assert cfg.mq_visibility_timeout == 3600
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
