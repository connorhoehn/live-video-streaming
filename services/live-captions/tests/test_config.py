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
    assert cfg.port == 3915
    assert cfg.window_seconds == 3.0
    assert cfg.silence_rms == 300
    assert cfg.min_trailing_silence_seconds == 0.5
    assert cfg.min_speech_seconds == 0.6
    assert cfg.asr_model == "base"
    assert cfg.asr_compute_type == "int8"
    assert cfg.asr_language == "en"
    assert cfg.redis_url == "redis://localhost:16379"
    assert cfg.max_queue_windows == 8


def test_overrides():
    overrides = {
        "LIVE_CAPTIONS_PORT": "4001",
        "LIVE_WINDOW_SECONDS": "5.5",
        "LIVE_SILENCE_RMS": "450",
        "LIVE_MIN_TRAILING_SILENCE": "0.8",
        "LIVE_MIN_SPEECH": "1.2",
        "LIVE_ASR_MODEL": "small",
        "LIVE_ASR_COMPUTE": "float32",
        "LIVE_ASR_LANGUAGE": "de",
        "REDIS_URL": "redis://redis.svc:6379",
        "LIVE_MAX_QUEUE_WINDOWS": "4",
    }
    with patch.dict(os.environ, overrides, clear=True):
        cfg = config.load()
    assert cfg.port == 4001
    assert cfg.window_seconds == 5.5
    assert cfg.silence_rms == 450
    assert cfg.min_trailing_silence_seconds == 0.8
    assert cfg.min_speech_seconds == 1.2
    assert cfg.asr_model == "small"
    assert cfg.asr_compute_type == "float32"
    assert cfg.asr_language == "de"
    assert cfg.redis_url == "redis://redis.svc:6379"
    assert cfg.max_queue_windows == 4
