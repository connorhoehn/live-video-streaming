"""Runtime config — env-var driven so the same image runs in dev (local
hostPath + dev MQ) and prod (S3 + prod MQ) without code changes."""

from __future__ import annotations

import os
from dataclasses import dataclass


@dataclass(frozen=True)
class Config:
    # ----- MQ ---------------------------------------------------------------
    # Base URL for the message-queue HTTP service. Default matches the
    # in-cluster Service DNS name used by Tilt + helm.
    mq_url: str
    # Operator token for the message-queue service (its MQ_ADMIN_TOKEN).
    # Sent only when creating queues; empty for a service without auth.
    mq_admin_token: str
    # Long-poll wait (seconds). SQS-semantics: server holds the GET open up
    # to this long, returning as soon as a message lands. 20s is the
    # maximum supported by the MQ service.
    mq_wait_seconds: int
    # Visibility timeout requested on every receive, and the lease length
    # each heartbeat renews to. Kept short so a crashed worker's job comes
    # back within minutes; the heartbeat keeps a long job leased.
    mq_visibility_timeout: int
    # How often a running job renews its lease. Must be shorter than
    # mq_visibility_timeout.
    mq_heartbeat_seconds: int
    # Inbound queue name (jobs to process).
    jobs_queue: str
    # Dead-letter queue for jobs. Default `<jobs_queue>-dlq`, the name
    # event-catalog's DurableTransport derives for the same queue, so the
    # worker and the service's own redrive land in one place.
    jobs_dlq: str
    # Outbound queue name (publish transcript.ready events here).
    summaries_queue: str

    # ----- Retry / dead-letter policy --------------------------------------
    # Receives after which a transiently failing job is dead-lettered.
    # Also sent as the jobs queue's redrive max_receive_count; platform-api
    # declares the same queue with dlqAfterAttempts=3, so a different value
    # here makes the ensure call report a conflict (logged, not fatal).
    max_attempts: int
    # Backoff before a transiently failed job is retried:
    # min(retry_base_seconds * 2^(attempt-1), retry_max_seconds).
    retry_base_seconds: int
    retry_max_seconds: int

    # ----- Cost and resource limits ---------------------------------------
    # Tracks a job may list. More is a permanent failure.
    max_legs: int
    # Summed measured audio duration across a job's legs.
    max_audio_seconds: int
    # Bytes one leg may download to disk.
    max_leg_bytes: int
    # ffmpeg timeout = clamp(duration * per_media_second, min, max). An
    # unknown duration gets the maximum.
    ffmpeg_timeout_per_media_second: float
    ffmpeg_timeout_min_seconds: int
    ffmpeg_timeout_max_seconds: int

    # ----- Storage ----------------------------------------------------------
    # Where recordings live. 'local' → mounted hostPath at recording_dir.
    # 's3' → bucket+endpoint via boto3.
    destination: str
    # Local hostPath when destination=='local'. Same path LVS uses so we
    # can read per-peer mp4s directly off the shared volume AND write
    # transcript.json alongside them.
    recording_dir: str
    # S3 config — only used when destination=='s3'.
    s3_bucket: str
    s3_endpoint: str | None
    s3_region: str
    s3_prefix: str

    # ----- LVS access -------------------------------------------------------
    # Base URL used to download per-peer mp4s when the track URL is
    # relative (e.g. '/api/channels/<arn>/recordings/<id>/segments/<file>').
    # Falls back to local-path read when destination=='local'.
    lvs_base_url: str
    # Admin token for the LVS segments endpoint. Required when LVS auth
    # is enabled.
    lvs_admin_token: str
    # Origins (scheme://host:port, exact match) the admin token may be sent
    # to. Track URLs come off the queue, so the token must never follow a
    # URL to an arbitrary host. Default: the origin of lvs_base_url.
    lvs_token_origins: tuple[str, ...]
    # Buckets an s3:// track URL may name. Default: (s3_bucket,).
    s3_allowed_buckets: tuple[str, ...]

    # ----- Engine seam ------------------------------------------------------
    # Which ASR engine to run. 'faster-whisper' (default — the in-cluster
    # CPU path baked into the Docker image) or 'opensuperwhisper' (macOS
    # HOST binary, Metal-accelerated; only valid when the worker runs as a
    # host process, e.g. the Tilt `transcription-worker-host` local_resource).
    engine: str
    # Full path to the OpenSuperWhisper executable INSIDE the app bundle.
    # The brew shim at /opt/homebrew/bin/opensuperwhisper is broken (the
    # cask copies the bare binary out of the bundle so its resources don't
    # resolve → instant contextInitializationFailed). Always point at the
    # bundle binary.
    osw_bin: str

    # ----- Whisper ----------------------------------------------------------
    # Model size. distil-large-v3 is the default — ~6x faster than
    # large-v3 with near-equivalent English accuracy. faster-whisper
    # 1.0.3 doesn't support 'large-v3-turbo' (would require bumping).
    # Supported sizes (faster-whisper 1.0.3): tiny/base/small/medium,
    # large-v1/v2/v3, distil-medium.en/small.en/large-v2/large-v3.
    whisper_model: str
    # Compute type. int8 is the sweet spot for CPU. fp16 / fp32 are
    # available for GPU paths.
    whisper_compute_type: str
    # Beam width. 5 is the openai/whisper default. Lower = faster + slightly
    # worse accuracy. For meeting transcription 5 is the right floor.
    whisper_beam_size: int
    # Override language. Empty → auto-detect.
    whisper_language: str
    # Path to the pre-cached model cache. Matches the Dockerfile's HF_HOME.
    whisper_cache_dir: str

    # ----- Worker behavior --------------------------------------------------
    # Drain N messages then exit (for clean restarts under Tilt's edit
    # loop). 0 = run forever.
    max_messages_before_exit: int


def _env(key: str, default: str = "") -> str:
    return os.environ.get(key, default)


def _env_int(key: str, default: int) -> int:
    raw = os.environ.get(key)
    return int(raw) if raw else default


def _env_float(key: str, default: float) -> float:
    raw = os.environ.get(key)
    return float(raw) if raw else default


def _env_list(key: str) -> tuple[str, ...] | None:
    """Comma-separated list, or None when the var is unset/blank."""
    raw = os.environ.get(key, "").strip()
    if not raw:
        return None
    return tuple(item.strip() for item in raw.split(",") if item.strip())


def _token_origins(lvs_base_url: str) -> tuple[str, ...]:
    from .storage import origin_of  # storage does not import config

    explicit = _env_list("LVS_TOKEN_ORIGINS")
    entries = explicit if explicit is not None else ((lvs_base_url,) if lvs_base_url else ())
    origins = []
    for entry in entries:
        origin = origin_of(entry)
        if origin is None:
            raise ValueError(
                f"LVS_TOKEN_ORIGINS / LVS_BASE_URL entry is not an http(s) origin: {entry!r}"
            )
        origins.append(origin)
    return tuple(origins)


def _allowed_buckets(s3_bucket: str) -> tuple[str, ...]:
    explicit = _env_list("S3_ALLOWED_BUCKETS")
    if explicit is not None:
        return explicit
    return (s3_bucket,) if s3_bucket else ()


def load() -> Config:
    lvs_base_url = _env("LVS_BASE_URL", "http://host.docker.internal:3901")
    s3_bucket = _env("S3_BUCKET", "")
    jobs_queue = _env("MQ_JOBS_QUEUE", "transcription-job-queued")
    cfg = Config(
        mq_url=_env("MQ_URL", "http://mq-message-queue:3000"),
        mq_admin_token=_env("MQ_ADMIN_TOKEN", ""),
        mq_wait_seconds=_env_int("MQ_WAIT_SECONDS", 20),
        mq_visibility_timeout=_env_int("MQ_VISIBILITY_TIMEOUT", 600),
        mq_heartbeat_seconds=_env_int("MQ_HEARTBEAT_SECONDS", 120),
        # Queue names match event-catalog's auto-derivation from the
        # declared event names:
        #   transcription:job.queued      → transcription-job-queued
        #   transcription:transcript.ready → transcription-transcript-ready
        # The `queue:` field on catalog.declare() is informational only;
        # the durable transport routes by name-derived queue.
        jobs_queue=jobs_queue,
        jobs_dlq=_env("MQ_JOBS_DLQ", f"{jobs_queue}-dlq"),
        summaries_queue=_env("MQ_SUMMARIES_QUEUE", "transcription-transcript-ready"),
        max_attempts=_env_int("TRANSCRIPTION_MAX_ATTEMPTS", 3),
        retry_base_seconds=_env_int("TRANSCRIPTION_RETRY_BASE_SECONDS", 30),
        retry_max_seconds=_env_int("TRANSCRIPTION_RETRY_MAX_SECONDS", 600),
        max_legs=_env_int("TRANSCRIPTION_MAX_LEGS", 64),
        max_audio_seconds=_env_int("TRANSCRIPTION_MAX_AUDIO_SECONDS", 12 * 3600),
        max_leg_bytes=_env_int("TRANSCRIPTION_MAX_LEG_BYTES", 4 * 1024**3),
        ffmpeg_timeout_per_media_second=_env_float(
            "TRANSCRIPTION_FFMPEG_TIMEOUT_PER_MEDIA_SECOND", 0.25
        ),
        ffmpeg_timeout_min_seconds=_env_int("TRANSCRIPTION_FFMPEG_TIMEOUT_MIN_SECONDS", 60),
        ffmpeg_timeout_max_seconds=_env_int("TRANSCRIPTION_FFMPEG_TIMEOUT_MAX_SECONDS", 3600),
        destination=_env("RECORDING_DESTINATION", "local"),
        recording_dir=_env("RECORDING_DIR", "/recordings"),
        s3_bucket=s3_bucket,
        s3_endpoint=_env("S3_ENDPOINT") or None,
        s3_region=_env("S3_REGION", "us-east-1"),
        s3_prefix=_env("S3_PREFIX", ""),
        lvs_base_url=lvs_base_url,
        lvs_admin_token=_env("LVS_ADMIN_TOKEN", ""),
        lvs_token_origins=_token_origins(lvs_base_url),
        s3_allowed_buckets=_allowed_buckets(s3_bucket),
        engine=_env("TRANSCRIPTION_ENGINE", "faster-whisper"),
        osw_bin=_env(
            "OPENSUPERWHISPER_BIN",
            "/Applications/OpenSuperWhisper.app/Contents/MacOS/opensuperwhisper",
        ),
        whisper_model=_env("WHISPER_MODEL", "distil-large-v3"),
        whisper_compute_type=_env("WHISPER_COMPUTE_TYPE", "int8"),
        whisper_beam_size=_env_int("WHISPER_BEAM_SIZE", 5),
        whisper_language=_env("WHISPER_LANGUAGE", ""),
        whisper_cache_dir=_env("HF_HOME", "/models"),
        max_messages_before_exit=_env_int("MAX_MESSAGES_BEFORE_EXIT", 0),
    )
    _validate(cfg)
    return cfg


def _validate(cfg: Config) -> None:
    if not 0 < cfg.mq_heartbeat_seconds < cfg.mq_visibility_timeout:
        raise ValueError(
            "MQ_HEARTBEAT_SECONDS must be positive and shorter than MQ_VISIBILITY_TIMEOUT "
            f"(got {cfg.mq_heartbeat_seconds} and {cfg.mq_visibility_timeout})"
        )
    if cfg.max_attempts < 1:
        raise ValueError("TRANSCRIPTION_MAX_ATTEMPTS must be at least 1")
    if cfg.retry_base_seconds < 0 or cfg.retry_max_seconds < cfg.retry_base_seconds:
        raise ValueError(
            "TRANSCRIPTION_RETRY_BASE_SECONDS must be >= 0 and <= TRANSCRIPTION_RETRY_MAX_SECONDS"
        )
    for name, value in (
        ("TRANSCRIPTION_MAX_LEGS", cfg.max_legs),
        ("TRANSCRIPTION_MAX_AUDIO_SECONDS", cfg.max_audio_seconds),
        ("TRANSCRIPTION_MAX_LEG_BYTES", cfg.max_leg_bytes),
        ("TRANSCRIPTION_FFMPEG_TIMEOUT_MIN_SECONDS", cfg.ffmpeg_timeout_min_seconds),
    ):
        if value <= 0:
            raise ValueError(f"{name} must be positive")
    if cfg.ffmpeg_timeout_per_media_second <= 0:
        raise ValueError("TRANSCRIPTION_FFMPEG_TIMEOUT_PER_MEDIA_SECOND must be positive")
    if cfg.ffmpeg_timeout_max_seconds < cfg.ffmpeg_timeout_min_seconds:
        raise ValueError(
            "TRANSCRIPTION_FFMPEG_TIMEOUT_MAX_SECONDS must be >= TRANSCRIPTION_FFMPEG_TIMEOUT_MIN_SECONDS"
        )
