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
    # Long-poll wait (seconds). SQS-semantics: server holds the GET open up
    # to this long, returning as soon as a message lands. 20s is the
    # maximum supported by the MQ service.
    mq_wait_seconds: int
    # Visibility timeout. Generous so a 30-min recording on slow CPU can
    # finish before the message becomes visible to another worker.
    mq_visibility_timeout: int
    # Inbound queue name (jobs to process).
    jobs_queue: str
    # Outbound queue name (publish transcript.ready events here).
    summaries_queue: str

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
    return Config(
        mq_url=_env("MQ_URL", "http://mq-message-queue:3000"),
        mq_wait_seconds=_env_int("MQ_WAIT_SECONDS", 20),
        mq_visibility_timeout=_env_int("MQ_VISIBILITY_TIMEOUT", 3600),
        # Queue names match event-catalog's auto-derivation from the
        # declared event names:
        #   transcription:job.queued      → transcription-job-queued
        #   transcription:transcript.ready → transcription-transcript-ready
        # The `queue:` field on catalog.declare() is informational only;
        # the durable transport routes by name-derived queue.
        jobs_queue=_env("MQ_JOBS_QUEUE", "transcription-job-queued"),
        summaries_queue=_env("MQ_SUMMARIES_QUEUE", "transcription-transcript-ready"),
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
