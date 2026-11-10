"""Runtime config — env-var driven, mirroring transcription-worker/src/config.py
so the same conventions (frozen dataclass + load()) hold across both services.
"""

from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Config:
    # ----- HTTP ------------------------------------------------------------
    # Port for the PCM webhook sink. The LVS tap POSTs chunked s16le PCM here
    # (see README for the tap request that feeds this service).
    port: int

    # ----- Windowing --------------------------------------------------------
    # Cut an utterance window once this much audio is buffered for a
    # participant, even mid-speech (keeps captions live on long monologues).
    window_seconds: float
    # RMS threshold below which a chunk counts as silence. s16le amplitude
    # units — 300 is comfortably above ffmpeg decode noise, below speech.
    silence_rms: int
    # Cut early when this much trailing silence accumulates...
    min_trailing_silence_seconds: float
    # ...but only if at least this much speech is buffered (avoids emitting
    # windows for breath noise / keyboard taps).
    min_speech_seconds: float

    # ----- ASR --------------------------------------------------------------
    # faster-whisper model size. 'base' keeps latency low on CPU; bump to
    # 'small'/'distil-large-v3' for accuracy at the cost of lag.
    asr_model: str
    # Compute type — int8 is the CPU sweet spot (same as transcription-worker).
    asr_compute_type: str
    # Language hint. Live captions default to 'en' (auto-detect adds latency
    # and flaps on short windows). Empty string → auto-detect.
    asr_language: str

    # ----- Emit -------------------------------------------------------------
    # Redis to PUBLISH caption events on channel `captions:<channelArn>`.
    redis_url: str

    # ----- Backpressure -----------------------------------------------------
    # Max windows queued for the single ASR worker thread. Beyond this the
    # OLDEST window is dropped (live captions must stay live — a caption for
    # 30 seconds ago is worthless).
    max_queue_windows: int

    # ----- Ingest auth ------------------------------------------------------
    # Shared secret every POST (/pcm, /dictate/*) must carry in the
    # X-Live-Captions-Secret header. Without it, anyone who can reach the
    # port can publish captions for any channel ARN.
    shared_secret: str
    # INSECURE_DEV_MODE=true (and NODE_ENV != production) — the same switch
    # the Node services use. Only then may the server run with no secret.
    insecure_dev_mode: bool


class ConfigError(Exception):
    pass


INSECURE_DEV_FLAG = "INSECURE_DEV_MODE"


def _insecure_dev_mode() -> bool:
    """Mirror of src/config/insecureDev.js: the flag must be (trimmed,
    case-insensitive) 'true' and NODE_ENV must not be 'production'."""
    on = os.environ.get(INSECURE_DEV_FLAG, "").strip().lower() == "true"
    return on and os.environ.get("NODE_ENV") != "production"


def require_ingest_auth(cfg: "Config") -> None:
    """Refuse to serve unauthenticated ingest outside insecure dev mode."""
    if not cfg.shared_secret and not cfg.insecure_dev_mode:
        raise ConfigError(
            "LIVE_CAPTIONS_SHARED_SECRET is unset. Set it (and send it as "
            "X-Live-Captions-Secret from every caller), or set "
            f"{INSECURE_DEV_FLAG}=true for local development only."
        )


def _env(key: str, default: str = "") -> str:
    return os.environ.get(key, default)


def _env_int(key: str, default: int) -> int:
    raw = os.environ.get(key)
    return int(raw) if raw else default


def _env_float(key: str, default: float) -> float:
    raw = os.environ.get(key)
    return float(raw) if raw else default


def load() -> Config:
    return Config(
        port=_env_int("LIVE_CAPTIONS_PORT", 3915),
        window_seconds=_env_float("LIVE_WINDOW_SECONDS", 3.0),
        silence_rms=_env_int("LIVE_SILENCE_RMS", 300),
        min_trailing_silence_seconds=_env_float("LIVE_MIN_TRAILING_SILENCE", 0.5),
        min_speech_seconds=_env_float("LIVE_MIN_SPEECH", 0.6),
        asr_model=_env("LIVE_ASR_MODEL", "base"),
        asr_compute_type=_env("LIVE_ASR_COMPUTE", "int8"),
        asr_language=_env("LIVE_ASR_LANGUAGE", "en"),
        redis_url=_env("REDIS_URL", "redis://localhost:16379"),
        max_queue_windows=_env_int("LIVE_MAX_QUEUE_WINDOWS", 8),
        shared_secret=_env("LIVE_CAPTIONS_SHARED_SECRET", "").strip(),
        insecure_dev_mode=_insecure_dev_mode(),
    )
