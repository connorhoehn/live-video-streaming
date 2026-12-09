"""transcription-worker entry point.

Long-poll loop on `transcription-job-queued`. For each message:
  1. Parse payload: {recordingId, callId, channelArn, tracks[], durationMs?}
     and check it against the job limits.
  2. If this recording's transcript was already produced for the same set
     of legs, finish without transcribing again (see "Idempotency").
  3. For every audio-bearing track (skips screen-share video-only legs):
     a. Stream the mp4 to a temp file (size-capped).
     b. ffprobe it (audio stream? duration?) and enforce the duration cap.
     c. ffmpeg-demux audio → temp WAV, with a duration-scaled timeout.
     d. Transcribe the WAV → segments + meta.
  4. merge.merge() — combine all legs into a TranscriptDoc with speaker
     attribution and global timeline alignment.
  5. Write transcript.json to <arnSafe>/<recordingId>/transcript.json, then
     the job record (transcript.job.json, state "written").
  6. MQ-publish `transcription:transcript.ready`, then mark the job record
     "published".
  7. Delete the message.

While a job runs, a heartbeat renews the message's visibility so a long job
is not redelivered to another worker mid-run (src/lease.py).

Failures (see README "Failure handling"):
  - permanent (malformed job, limits exceeded, source missing or refused,
    unsupported media) → dead-lettered at once;
  - transient (network, 5xx, timeouts, engine errors, anything unexpected)
    → retried after a short backoff, dead-lettered on the
    TRANSCRIPTION_MAX_ATTEMPTS-th receive.
Dead-lettering sends the original body unchanged to MQ_JOBS_DLQ with the
failure reason in message attributes, then deletes the original.

Idempotency: transcript.job.json records the job fingerprint (the set of
legs) and how far the run got. A redelivered job whose fingerprint matches
a "published" record is deleted without work; a "written" record means the
transcript exists but transcript.ready may not have gone out, so only the
publish is redone.

Shutdown: SIGTERM/SIGINT stop new receives. A running job stops at the
next leg boundary and its message is made visible again immediately
(visibility 0) so another worker picks it up; a job past its last leg
finishes.
"""

from __future__ import annotations

import hashlib
import json
import os
import posixpath
import re
import shutil
import signal
import sys
import tempfile
import threading
import time
import traceback
import urllib.parse
from datetime import datetime, timezone
from typing import Any

from . import config, log
from .audio import AudioError, extract_wav, ffmpeg_timeout, probe_media
from .engine_osw import EngineError, OpenSuperWhisperTranscriber
from .lease import JobLease
from .merge import merge
from .mq_client import MQClient, MQError, Message
from .storage import LocalBackend, S3Backend, StorageError, build as build_storage, redact_url
from .transcribe import Transcriber


logger = log.get(__name__)
shutdown_event = threading.Event()

TRANSCRIPT_FILE = "transcript.json"
JOB_RECORD_FILE = "transcript.job.json"

# platform-api declares both transcription queues through event-catalog with
# retention 7 days and dlqAfterAttempts 3 (platform-api
# src/lib/event-catalog.ts). The worker ensures them with the same settings
# so whichever side creates a queue first, the other's ensure is a no-op
# instead of a configuration conflict.
QUEUE_RETENTION_SECONDS = 7 * 24 * 60 * 60
SUMMARIES_DLQ_AFTER_ATTEMPTS = 3

# Longest failure detail forwarded to the DLQ / logs.
MAX_DETAIL_CHARS = 1000

_URL_RE = re.compile(r"\b[a-zA-Z][a-zA-Z0-9+.-]*://[^\s'\"<>]+")


def _install_signal_handlers() -> None:
    def handler(signum: int, _frame: Any) -> None:
        logger.info("shutdown_signal_received", signum=signum)
        shutdown_event.set()
    signal.signal(signal.SIGTERM, handler)
    signal.signal(signal.SIGINT, handler)


def _arn_safe(arn: str) -> str:
    """Mirror LVS's `arnSafe()` (RecordingManager.js:195-197) so the
    transcript.json lands in the same recording dir as the per-peer mp4s."""
    return re.sub(r"[^A-Za-z0-9._-]", "_", arn)


# A recordingId becomes a path component of the transcript's storage key.
# LVS mints them as `<ISO-ish timestamp>-<8 hex>` (RecordingManager.js), so a
# conservative charset that cannot spell a separator or a dot-segment covers
# every legitimate id. The leading alphanumeric rules out '.', '..' and
# option-like ids.
RECORDING_ID_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")


def _valid_recording_id(value: str) -> bool:
    return bool(RECORDING_ID_PATTERN.fullmatch(value))


def _valid_arn_component(arn_safe: str) -> bool:
    """_arn_safe() already strips separators, but '', '.' and '..' survive it
    and would still move the key out of its directory."""
    return arn_safe not in ("", ".", "..")


def _unwrap_envelope(body: dict[str, Any]) -> dict[str, Any]:
    """platform-api publishes `transcription:job.queued` through
    event-catalog, which wraps every durable message as
    {eventName, payload, metadata} — the job fields live under `payload`.
    The original worker read them at the top level, so every real job
    was classified malformed and deleted (THE root cause of "jobs queued,
    zero transcripts", alongside the dead pod). Accept both shapes so a
    hand-rolled bare payload (tests, manual re-drive) still works."""
    payload = body.get("payload")
    if isinstance(payload, dict) and "eventName" in body:
        return payload
    return body


# ---- Failure classification ---------------------------------------------

class JobFailure(Exception):
    """A failure the worker has already classified."""

    def __init__(self, reason: str, detail: str, *, permanent: bool) -> None:
        super().__init__(detail)
        self.reason = reason
        self.detail = detail
        self.permanent = permanent


class ShutdownInterrupt(Exception):
    """Shutdown was requested while the job was between legs."""


def _scrub(text: str) -> str:
    """Strip query strings and credentials from every URL in `text`."""
    return _URL_RE.sub(lambda m: redact_url(m.group(0)), text)


def _classify(exc: BaseException) -> tuple[str, bool, str]:
    """(reason, permanent, detail) for a job failure."""
    if isinstance(exc, JobFailure):
        return exc.reason, exc.permanent, exc.detail
    if isinstance(exc, (StorageError, AudioError)):
        return exc.reason, exc.permanent, str(exc)
    if isinstance(exc, EngineError):
        return "engine_error", False, str(exc)
    if isinstance(exc, MQError):
        return "queue_unavailable", False, str(exc)
    return "unexpected_error", False, f"{type(exc).__name__}: {exc}"


def _retry_delay_seconds(receive_count: int, cfg: config.Config) -> int:
    exponent = max(receive_count - 1, 0)
    return int(min(cfg.retry_base_seconds * (2 ** min(exponent, 20)), cfg.retry_max_seconds))


# ---- Job identity ---------------------------------------------------------

def job_fingerprint(tracks: list[dict[str, Any]]) -> str:
    """Stable identity of a job's set of legs. Track URLs are reduced to
    their file name: hosts and presigned query strings change between
    enqueues of the same recording, the leg files do not."""
    legs = []
    for track in tracks:
        url = str(track.get("url", ""))
        try:
            path = urllib.parse.urlsplit(url).path
        except ValueError:
            path = url
        legs.append(
            json.dumps(
                {
                    "legId": track.get("legId"),
                    "participantId": track.get("participantId"),
                    "kind": track.get("kind"),
                    "file": posixpath.basename(path),
                },
                sort_keys=True,
            )
        )
    return hashlib.sha256("\n".join(sorted(legs)).encode()).hexdigest()


def _read_job_record(storage: LocalBackend | S3Backend, key: str) -> dict[str, Any] | None:
    raw = storage.read(key)
    if raw is None:
        return None
    try:
        record = json.loads(raw)
    except (ValueError, UnicodeDecodeError):
        logger.warn("job_record_unreadable_ignoring", key=key)
        return None
    return record if isinstance(record, dict) else None


def _write_job_record(storage: LocalBackend | S3Backend, key: str, record: dict[str, Any]) -> None:
    record = dict(record, updatedAt=datetime.now(timezone.utc).isoformat())
    storage.put(key, json.dumps(record, separators=(",", ":")), content_type="application/json")


# ---- Job ------------------------------------------------------------------

def _validate_job(msg: Message, cfg: config.Config) -> dict[str, Any]:
    """The job fields, or a permanent JobFailure."""
    if msg.body.get("_parse_error"):
        raise JobFailure("malformed_job", "message body is not a JSON object", permanent=True)
    body = _unwrap_envelope(msg.body)
    recording_id = body.get("recordingId", "")
    channel_arn = body.get("channelArn", "")
    tracks = body.get("tracks")
    if not recording_id or not isinstance(tracks, list) or not tracks:
        raise JobFailure(
            "malformed_job", "job needs recordingId and a non-empty tracks list", permanent=True
        )
    if not all(isinstance(t, dict) for t in tracks):
        raise JobFailure("malformed_job", "every track must be an object", permanent=True)
    ids_ok = (
        isinstance(recording_id, str)
        and isinstance(channel_arn, str)
        and _valid_recording_id(recording_id)
        and _valid_arn_component(_arn_safe(channel_arn))
    )
    if not ids_ok:
        raise JobFailure(
            "invalid_job_ids", "recordingId or channelArn cannot form a storage key", permanent=True
        )
    if len(tracks) > cfg.max_legs:
        raise JobFailure(
            "too_many_legs",
            f"job lists {len(tracks)} tracks; TRANSCRIPTION_MAX_LEGS is {cfg.max_legs}",
            permanent=True,
        )
    declared_ms = body.get("durationMs")
    if isinstance(declared_ms, (int, float)) and declared_ms > cfg.max_audio_seconds * 1000:
        raise JobFailure(
            "media_too_long",
            f"declared duration {declared_ms / 1000:.0f}s exceeds "
            f"TRANSCRIPTION_MAX_AUDIO_SECONDS={cfg.max_audio_seconds}",
            permanent=True,
        )
    return body


def _transcribe_legs(
    tracks: list[dict[str, Any]],
    cfg: config.Config,
    storage: LocalBackend | S3Backend,
    transcriber: "Transcriber | OpenSuperWhisperTranscriber",
    work_dir: str,
) -> list[dict[str, Any]]:
    legs: list[dict[str, Any]] = []
    total_audio_s = 0.0
    unreadable = 0
    for index, track in enumerate(tracks):
        if shutdown_event.is_set():
            raise ShutdownInterrupt()
        url = track.get("url", "")
        leg_id = track.get("legId", "?")
        if not url:
            logger.warn("track_missing_url", leg_id=leg_id)
            continue
        # Skip screen-share legs — they're video-only.
        if track.get("kind", "") == "video":
            logger.info("skip_video_only_leg", leg_id=leg_id)
            continue

        media_path = os.path.join(work_dir, f"leg-{index}.media")
        storage.fetch(url, media_path, cfg.max_leg_bytes)
        try:
            info = probe_media(media_path)
        except AudioError as e:
            if e.reason != "unreadable_media":
                raise
            # One corrupt leg (a peer that crashed mid-write) should not
            # cost the other speakers their transcript.
            unreadable += 1
            logger.warn("leg_unreadable_skipped", leg_id=leg_id, error=_scrub(str(e))[:300])
            os.unlink(media_path)
            continue
        if not info.has_audio:
            logger.info("leg_has_no_audio_stream", leg_id=leg_id)
            os.unlink(media_path)
            continue
        if info.duration_s is not None:
            total_audio_s += info.duration_s
            if total_audio_s > cfg.max_audio_seconds:
                raise JobFailure(
                    "media_too_long",
                    f"legs total at least {total_audio_s:.0f}s of audio; "
                    f"TRANSCRIPTION_MAX_AUDIO_SECONDS is {cfg.max_audio_seconds}",
                    permanent=True,
                )

        wav_path = extract_wav(
            media_path,
            timeout_s=ffmpeg_timeout(
                info.duration_s,
                per_media_second=cfg.ffmpeg_timeout_per_media_second,
                min_s=cfg.ffmpeg_timeout_min_seconds,
                max_s=cfg.ffmpeg_timeout_max_seconds,
            ),
            out_dir=work_dir,
        )
        # The source can be gigabytes; free it before inference.
        os.unlink(media_path)
        try:
            segments, meta = transcriber.transcribe(wav_path)
        finally:
            os.unlink(wav_path)
        logger.info(
            "leg_transcribed",
            leg_id=leg_id,
            participant_id=track.get("participantId"),
            segment_count=len(segments),
            duration=meta.get("duration"),
            language=meta.get("language"),
        )
        legs.append({"track": track, "segments": segments, "meta": meta})

    if not legs and unreadable:
        raise JobFailure(
            "unsupported_media",
            f"none of the job's audio legs could be read ({unreadable} unreadable)",
            permanent=True,
        )
    return legs


def _publish_ready(mq: MQClient, cfg: config.Config, recording_id: str, call_id: str, record: dict[str, Any]) -> None:
    # event-catalog wraps publishes in { eventName, payload, metadata } and
    # catalog.subscribe handlers destructure `envelope.payload`; the worker
    # is not an event-catalog client, so it builds the envelope by hand.
    from ulid import ULID
    envelope = {
        "eventName": "transcription:transcript.ready",
        "payload": {
            "recordingId": recording_id,
            "callId": call_id,
            "transcriptKey": record["transcriptKey"],
            "transcriptUrl": record["transcriptUrl"],
            "durationMs": record["durationMs"],
            "speakerCount": record["speakerCount"],
            "languages": record["languages"],
        },
        "metadata": {
            "id": str(ULID()),
            "producer": "transcription-worker",
            "timestamp": int(time.time() * 1000),
        },
    }
    mq.send(cfg.summaries_queue, envelope)


def _run_job(
    body: dict[str, Any],
    cfg: config.Config,
    storage: LocalBackend | S3Backend,
    transcriber: "Transcriber | OpenSuperWhisperTranscriber",
    mq: MQClient,
    log_fields: dict[str, Any],
) -> str:
    """Do the work. Returns the outcome name; raises on failure."""
    recording_id = body["recordingId"]
    call_id = body.get("callId", "")
    channel_arn = body.get("channelArn", "")
    tracks = body["tracks"]
    base = f"{_arn_safe(channel_arn)}/{recording_id}"
    key = f"{base}/{TRANSCRIPT_FILE}"
    record_key = f"{base}/{JOB_RECORD_FILE}"
    fingerprint = job_fingerprint(tracks)

    previous = _read_job_record(storage, record_key)
    if previous and previous.get("jobFingerprint") == fingerprint:
        if previous.get("state") == "published":
            logger.info("transcription_already_complete", **log_fields)
            return "already_complete"
        if previous.get("state") == "written":
            # The transcript is stored; the earlier run stopped before (or
            # while) publishing transcript.ready. Publish without
            # re-transcribing.
            _publish_ready(mq, cfg, recording_id, call_id, previous)
            _mark_published(storage, record_key, previous, log_fields)
            logger.info("transcription_ready_republished", **log_fields)
            return "republished"

    work_dir = tempfile.mkdtemp(prefix="transcription-")
    try:
        legs = _transcribe_legs(tracks, cfg, storage, transcriber, work_dir)
    finally:
        # Always sweep — legs and WAVs can be gigabytes.
        shutil.rmtree(work_dir, ignore_errors=True)

    if not legs:
        # Every track was video-only or silent. Still publish so the
        # recording's status flips to ready with an empty transcript.
        logger.warn("no_audible_legs", **log_fields)

    doc = merge(
        recording_id=recording_id,
        call_id=call_id,
        channel_arn=channel_arn,
        legs=legs,
        engine=getattr(transcriber, "engine_name", ""),
    )
    transcript_url = storage.put(
        key,
        json.dumps(doc.to_dict(), separators=(",", ":")),
        content_type="application/json",
    )
    record = {
        "jobFingerprint": fingerprint,
        "state": "written",
        "transcriptKey": key,
        "transcriptUrl": transcript_url,
        "durationMs": doc.durationMs,
        "speakerCount": doc.speakerCount,
        "languages": doc.languages,
    }
    _write_job_record(storage, record_key, record)
    _publish_ready(mq, cfg, recording_id, call_id, record)
    _mark_published(storage, record_key, record, log_fields)
    logger.info(
        "transcription_done",
        **log_fields,
        transcript_key=key,
        speaker_count=doc.speakerCount,
        segment_count=len(doc.segments),
        duration_ms=doc.durationMs,
    )
    return "completed"


def _mark_published(storage: LocalBackend | S3Backend, record_key: str, record: dict[str, Any], log_fields: dict[str, Any]) -> None:
    try:
        _write_job_record(storage, record_key, dict(record, state="published"))
    except StorageError as e:
        # transcript.ready is already out. Failing the job now would only
        # publish it again; a redelivery will see "written" and do exactly
        # that once, which is the at-least-once contract anyway.
        logger.warn("job_record_publish_mark_failed", **log_fields, error=str(e))


# ---- Message disposition ----------------------------------------------------

def _dead_letter(
    msg: Message,
    handle: str,
    cfg: config.Config,
    mq: MQClient,
    *,
    reason: str,
    detail: str,
    permanent: bool,
    log_fields: dict[str, Any],
) -> str:
    attributes = {
        "FailureReason": reason,
        "FailureDetail": detail[:MAX_DETAIL_CHARS],
        "FailurePermanent": "true" if permanent else "false",
        "ReceiveCount": str(msg.receive_count),
        "SourceQueue": cfg.jobs_queue,
        "OriginalMessageId": msg.message_id,
        "FailedAt": datetime.now(timezone.utc).isoformat(),
        "FailedBy": "transcription-worker",
    }
    raw = msg.raw_body or json.dumps(msg.body)
    try:
        mq.send(cfg.jobs_dlq, raw, attributes=attributes)
    except Exception as e:  # noqa: BLE001
        # Keep the original: it becomes visible again when its lease runs
        # out, and the next attempt dead-letters it again.
        logger.error("dead_letter_send_failed", **log_fields, reason=reason, error=_scrub(str(e)))
        return "left_in_flight"
    try:
        mq.delete(cfg.jobs_queue, handle)
    except Exception as e:  # noqa: BLE001
        logger.error("dead_letter_delete_failed", **log_fields, reason=reason, error=_scrub(str(e)))
    logger.error(
        "transcription_dead_lettered",
        **log_fields,
        reason=reason,
        permanent=permanent,
        dlq=cfg.jobs_dlq,
    )
    return "dead_lettered"


def _set_visibility(mq: MQClient, cfg: config.Config, handle: str, seconds: int, log_fields: dict[str, Any], event: str) -> bool:
    try:
        mq.change_visibility(cfg.jobs_queue, handle, seconds)
        return True
    except Exception as e:  # noqa: BLE001
        logger.error(f"{event}_failed", **log_fields, error=_scrub(str(e)))
        return False


def _process_message(
    msg: Message,
    cfg: config.Config,
    storage: LocalBackend | S3Backend,
    transcriber: "Transcriber | OpenSuperWhisperTranscriber",
    mq: MQClient,
) -> str:
    """Handle one message end to end; never raises. Returns the outcome:
    completed, already_complete, republished, dead_lettered,
    retry_scheduled, released or left_in_flight."""
    body = _unwrap_envelope(msg.body) if not msg.body.get("_parse_error") else {}
    log_fields: dict[str, Any] = {
        "message_id": msg.message_id,
        "receive_count": msg.receive_count,
        "recording_id": body.get("recordingId") if isinstance(body.get("recordingId"), str) else None,
        "call_id": body.get("callId") if isinstance(body.get("callId"), str) else None,
        "channel_arn": body.get("channelArn") if isinstance(body.get("channelArn"), str) else None,
    }

    if shutdown_event.is_set():
        # Received while the long-poll was in flight; hand it straight back.
        _set_visibility(mq, cfg, msg.receipt_handle, 0, log_fields, "release_for_shutdown")
        logger.info("job_released_for_shutdown", **log_fields, started=False)
        return "released"

    try:
        job = _validate_job(msg, cfg)
    except JobFailure as e:
        logger.warn("job_rejected", **log_fields, reason=e.reason, error=e.detail)
        return _dead_letter(
            msg, msg.receipt_handle, cfg, mq,
            reason=e.reason, detail=e.detail, permanent=True, log_fields=log_fields,
        )

    started = time.time()
    logger.info("transcription_start", **log_fields, track_count=len(job["tracks"]))

    lease = JobLease(
        mq,
        cfg.jobs_queue,
        msg.receipt_handle,
        visibility_s=cfg.mq_visibility_timeout,
        interval_s=cfg.mq_heartbeat_seconds,
        logger=logger,
        log_fields=log_fields,
    )
    error: BaseException | None = None
    outcome = ""
    lease.start()
    try:
        outcome = _run_job(job, cfg, storage, transcriber, mq, log_fields)
    except Exception as e:  # noqa: BLE001 — every failure is classified below
        error = e
    finally:
        lease.stop()
    handle = lease.receipt_handle
    log_fields["wall_time_s"] = round(time.time() - started, 1)

    if error is None:
        try:
            mq.delete(cfg.jobs_queue, handle)
        except Exception as e:  # noqa: BLE001
            # The job record makes the redelivery a no-op.
            logger.error("delete_after_success_failed", **log_fields, error=_scrub(str(e)))
        return outcome

    if isinstance(error, ShutdownInterrupt):
        _set_visibility(mq, cfg, handle, 0, log_fields, "release_for_shutdown")
        logger.info("job_released_for_shutdown", **log_fields, started=True)
        return "released"

    reason, permanent, detail = _classify(error)
    detail = _scrub(detail)
    failure_fields: dict[str, Any] = dict(log_fields, reason=reason, permanent=permanent, error=detail[:MAX_DETAIL_CHARS])
    if reason == "unexpected_error":
        failure_fields["traceback"] = _scrub("".join(traceback.format_exception(error)))[-4000:]
    logger.error("transcription_failed", **failure_fields)

    if lease.lost:
        # Another worker may own the message now; touching it with a dead
        # handle would fail anyway.
        return "left_in_flight"
    if permanent or msg.receive_count >= cfg.max_attempts:
        return _dead_letter(
            msg, handle, cfg, mq,
            reason=reason,
            detail=detail, permanent=permanent, log_fields=log_fields,
        )
    delay = _retry_delay_seconds(msg.receive_count, cfg)
    if _set_visibility(mq, cfg, handle, delay, log_fields, "retry_schedule"):
        logger.warn("transcription_retry_scheduled", **log_fields, reason=reason, retry_in_s=delay)
        return "retry_scheduled"
    return "left_in_flight"


# ---- Queue bootstrap --------------------------------------------------------

def _queue_plan(cfg: config.Config) -> list[tuple[str, dict[str, Any]]]:
    """Queues to ensure, dead-letter queues first (the service only routes
    to a DLQ that exists). Visibility is not part of the plan: every receive
    passes its own, and naming it here would conflict with a queue
    platform-api created at the default."""
    summaries_dlq = f"{cfg.summaries_queue}-dlq"

    def main_queue(dlq: str, max_receives: int) -> dict[str, Any]:
        return {
            "fifo_queue": False,
            "message_retention_period_seconds": QUEUE_RETENTION_SECONDS,
            "redrive_policy": {
                "dead_letter_target_arn": f"arn:message-queue:queue:{dlq}",
                "max_receive_count": max_receives,
            },
        }

    return [
        (cfg.jobs_dlq, {"fifo_queue": False}),
        (cfg.jobs_queue, main_queue(cfg.jobs_dlq, cfg.max_attempts)),
        (summaries_dlq, {"fifo_queue": False}),
        (cfg.summaries_queue, main_queue(summaries_dlq, SUMMARIES_DLQ_AFTER_ATTEMPTS)),
    ]


def _ensure_queues(mq: MQClient, cfg: config.Config) -> None:
    for queue_name, configuration in _queue_plan(cfg):
        try:
            result = mq.ensure_queue(queue_name, configuration)
        except Exception as e:  # noqa: BLE001
            logger.warn("queue_ensure_failed_continuing", queue=queue_name, error=_scrub(str(e)))
            continue
        if result.get("status") == "conflict":
            logger.warn(
                "queue_config_conflict",
                queue=queue_name,
                conflicts=result.get("conflicts", []),
            )
        else:
            logger.info("queue_ready", queue=queue_name, status=result.get("status"))


def main() -> int:
    log.configure(os.environ.get("LOG_LEVEL", "INFO"))
    cfg = config.load()
    logger.info(
        "worker_starting",
        mq_url=redact_url(cfg.mq_url),
        jobs_queue=cfg.jobs_queue,
        jobs_dlq=cfg.jobs_dlq,
        summaries_queue=cfg.summaries_queue,
        destination=cfg.destination,
        recording_dir=cfg.recording_dir if cfg.destination == "local" else None,
        s3_bucket=cfg.s3_bucket if cfg.destination == "s3" else None,
        engine=cfg.engine,
        whisper_model=cfg.whisper_model,
        whisper_compute_type=cfg.whisper_compute_type,
        max_attempts=cfg.max_attempts,
        visibility_timeout=cfg.mq_visibility_timeout,
        heartbeat_seconds=cfg.mq_heartbeat_seconds,
    )

    _install_signal_handlers()

    storage = build_storage(cfg)
    # Engine seam — TRANSCRIPTION_ENGINE selects the ASR backend. Both
    # implementations are lazy about their heavy dependency (faster_whisper
    # import / app-bundle spawn), so the host worker never needs
    # faster-whisper installed when running opensuperwhisper and vice versa.
    transcriber: Transcriber | OpenSuperWhisperTranscriber
    if cfg.engine == "opensuperwhisper":
        transcriber = OpenSuperWhisperTranscriber(bin_path=cfg.osw_bin)
    elif cfg.engine == "faster-whisper":
        transcriber = Transcriber(
            model_size=cfg.whisper_model,
            compute_type=cfg.whisper_compute_type,
            cache_dir=cfg.whisper_cache_dir,
            beam_size=cfg.whisper_beam_size,
            language=cfg.whisper_language,
        )
    else:
        logger.error("unknown_engine", engine=cfg.engine)
        return 1
    mq = MQClient(cfg.mq_url, admin_token=cfg.mq_admin_token)

    # The message-queue service doesn't auto-create on receive, so a fresh
    # cluster would otherwise 404 the worker into a retry loop.
    _ensure_queues(mq, cfg)

    # Pre-load the model so the first message doesn't pay 20-30s cold
    # start while holding the MQ visibility lease.
    logger.info("warming_engine", engine=cfg.engine, model=cfg.whisper_model)
    transcriber._ensure_loaded()  # noqa: SLF001 — intentional warmup
    logger.info("ready", engine=cfg.engine)

    processed = 0
    try:
        while not shutdown_event.is_set():
            try:
                messages = mq.receive(
                    cfg.jobs_queue,
                    wait_seconds=cfg.mq_wait_seconds,
                    visibility_timeout=cfg.mq_visibility_timeout,
                    max_messages=1,
                )
            except Exception as e:  # noqa: BLE001 — keep loop alive on transient errors
                logger.warn("mq_receive_failed_retrying", error=_scrub(str(e)))
                # Dev MQ runs with persistence disabled — a restart wipes
                # every queue. Re-ensure so the worker self-heals.
                if isinstance(e, MQError) and e.code == "QueueDoesNotExist":
                    _ensure_queues(mq, cfg)
                shutdown_event.wait(2)
                continue
            for msg in messages:
                _process_message(msg, cfg, storage, transcriber, mq)
                processed += 1
                if (
                    cfg.max_messages_before_exit
                    and processed >= cfg.max_messages_before_exit
                ):
                    logger.info("max_messages_reached_exiting", processed=processed)
                    return 0
    finally:
        try:
            storage.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            mq.close()
        except Exception:  # noqa: BLE001
            pass

    logger.info("worker_stopped", processed=processed)
    return 0


if __name__ == "__main__":
    sys.exit(main())
