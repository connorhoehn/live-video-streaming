"""transcription-worker entry point.

Long-poll loop on `transcription-jobs`. For each message:
  1. Parse payload: {recordingId, callId, channelArn, tracks[]}.
  2. For every audio-bearing track (skips screen-share video-only legs):
     a. Fetch the mp4 via the storage backend.
     b. ffmpeg-demux audio → temp WAV.
     c. faster-whisper.transcribe(wav) → segments + meta.
  3. merge.merge() — combine all legs into a TranscriptDoc with speaker
     attribution and global timeline alignment.
  4. Write transcript.json to the storage backend at:
        <arnSafe>/<recordingId>/transcript.json
  5. MQ-publish `transcription:transcript.ready` so platform-api's
     summary consumer kicks off LLM markdown generation.
  6. Delete the message (success) — releases the MQ visibility hold.

Failure path: any exception → log + DO NOT delete the message. MQ
re-delivers after visibility_timeout, with redrive to the DLQ after 3
attempts. The worker process keeps running; only the bad message is
retried.

Cleanup is best-effort: temp WAV files in /tmp are unlinked in a
finally block. Pod restart wipes the rest.
"""

from __future__ import annotations

import json
import os
import re
import signal
import sys
import time
from typing import Any

from . import config, log
from .audio import AudioError, extract_wav, probe_has_audio
from .engine_osw import EngineError, OpenSuperWhisperTranscriber
from .merge import merge
from .mq_client import MQClient, Message
from .storage import LocalBackend, S3Backend, StorageError, build as build_storage
from .transcribe import Segment, Transcriber


logger = log.get(__name__)
shutdown_requested = False


def _install_signal_handlers() -> None:
    def handler(signum: int, _frame: Any) -> None:
        global shutdown_requested
        logger.info("shutdown_signal_received", signum=signum)
        shutdown_requested = True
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


def _process_message(
    msg: Message,
    cfg: config.Config,
    storage: LocalBackend | S3Backend,
    transcriber: "Transcriber | OpenSuperWhisperTranscriber",
    mq: MQClient,
) -> None:
    body = _unwrap_envelope(msg.body)
    recording_id = body.get("recordingId", "")
    call_id = body.get("callId", "")
    channel_arn = body.get("channelArn", "")
    tracks = body.get("tracks", []) or []
    ids_ok = (
        isinstance(recording_id, str)
        and isinstance(channel_arn, str)
        and _valid_recording_id(recording_id)
        and _valid_arn_component(_arn_safe(channel_arn))
    )
    if not recording_id or not tracks or not ids_ok:
        # Malformed — log + DLQ via the receive-count threshold. No
        # point retrying; the payload won't change between attempts.
        logger.warn(
            "malformed_message",
            message_id=msg.message_id,
            has_recording_id=bool(recording_id),
            ids_valid=ids_ok,
            track_count=len(tracks),
        )
        # Delete so it doesn't loop forever — operator can grep the log
        # for malformed_message + correlate with the MQ admin UI.
        mq.delete(cfg.jobs_queue, msg.receipt_handle)
        return

    started = time.time()
    logger.info(
        "transcription_start",
        message_id=msg.message_id,
        recording_id=recording_id,
        call_id=call_id,
        channel_arn=channel_arn,
        track_count=len(tracks),
        receive_count=msg.receive_count,
    )

    legs: list[dict[str, Any]] = []
    temp_paths: list[str] = []
    try:
        for track in tracks:
            url = track.get("url", "")
            leg_id = track.get("legId", "?")
            kind = track.get("kind", "")
            if not url:
                logger.warn("track_missing_url", leg_id=leg_id)
                continue
            # Skip screen-share legs — they're video-only. Probe before
            # spending a full Whisper run.
            if kind == "video":
                logger.info("skip_video_only_leg", leg_id=leg_id)
                continue

            mp4_bytes = storage.fetch(url)
            if not probe_has_audio(mp4_bytes):
                logger.info("leg_has_no_audio_stream", leg_id=leg_id)
                continue

            wav_path = extract_wav(mp4_bytes)
            temp_paths.append(wav_path)

            segments, meta = transcriber.transcribe(wav_path)
            logger.info(
                "leg_transcribed",
                leg_id=leg_id,
                participant_id=track.get("participantId"),
                segment_count=len(segments),
                duration=meta.get("duration"),
                language=meta.get("language"),
            )
            legs.append({"track": track, "segments": segments, "meta": meta})

        if not legs:
            # All tracks were video-only or missing audio. Treat as a
            # benign "nothing to transcribe" and still publish the
            # ready event so the recording's status flips to ready
            # with an empty transcript (downstream can decide what to
            # show — usually a "no audio captured" badge).
            logger.warn("no_audible_legs", recording_id=recording_id)

        doc = merge(
            recording_id=recording_id,
            call_id=call_id,
            channel_arn=channel_arn,
            legs=legs,
            engine=getattr(transcriber, "engine_name", ""),
        )

        # Storage key mirrors the LVS recording dir layout so the
        # transcript ends up next to the per-peer mp4s. The platform-api
        # GET /api/recordings/:id/transcript endpoint can then serve it
        # via the same blob backend without an extra index.
        key = f"{_arn_safe(channel_arn)}/{recording_id}/transcript.json"
        transcript_url = storage.put(
            key,
            json.dumps(doc.to_dict(), separators=(",", ":")),
            content_type="application/json",
        )

        # Publish transcript.ready downstream. The summary worker
        # (platform-api consumer) listens on transcription-summaries
        # and will fetch the transcript, call the LLM, and write
        # summary.md alongside.
        #
        # IMPORTANT: event-catalog wraps publishes in
        #   { eventName, payload, metadata }
        # before MQ-publishing. catalog.subscribe handlers destructure
        # `envelope.payload`. The worker doesn't use event-catalog (it's
        # in Python) so it must construct this envelope shape by hand —
        # otherwise the subscribe handler sees envelope.payload === undefined
        # and crashes on the first destructure.
        from ulid import ULID
        envelope = {
            "eventName": "transcription:transcript.ready",
            "payload": {
                "recordingId": recording_id,
                "callId": call_id,
                "transcriptKey": key,
                "transcriptUrl": transcript_url,
                "durationMs": doc.durationMs,
                "speakerCount": doc.speakerCount,
                "languages": doc.languages,
            },
            "metadata": {
                "id": str(ULID()),
                "producer": "transcription-worker",
                "timestamp": int(time.time() * 1000),
            },
        }
        mq.send(cfg.summaries_queue, envelope)

        # Success — release the MQ visibility hold.
        mq.delete(cfg.jobs_queue, msg.receipt_handle)

        elapsed = time.time() - started
        logger.info(
            "transcription_done",
            recording_id=recording_id,
            transcript_key=key,
            speaker_count=doc.speakerCount,
            segment_count=len(doc.segments),
            duration_ms=doc.durationMs,
            wall_time_s=round(elapsed, 1),
        )

    except (StorageError, AudioError, EngineError) as e:
        # Recoverable infra error — don't delete the message; MQ will
        # redeliver after visibility timeout. After 3 attempts the
        # redrive policy moves it to the DLQ.
        logger.error(
            "transcription_failed_recoverable",
            recording_id=recording_id,
            error=str(e),
            receive_count=msg.receive_count,
            exc_info=True,
        )
    except Exception as e:  # noqa: BLE001 — last-resort safety net
        logger.error(
            "transcription_failed_unexpected",
            recording_id=recording_id,
            error=str(e),
            receive_count=msg.receive_count,
            exc_info=True,
        )
    finally:
        # Always sweep temp WAVs — they can be hundreds of MB per leg.
        for p in temp_paths:
            try:
                os.unlink(p)
            except OSError:
                pass


def main() -> int:
    log.configure(os.environ.get("LOG_LEVEL", "INFO"))
    cfg = config.load()
    logger.info(
        "worker_starting",
        mq_url=cfg.mq_url,
        jobs_queue=cfg.jobs_queue,
        summaries_queue=cfg.summaries_queue,
        destination=cfg.destination,
        recording_dir=cfg.recording_dir if cfg.destination == "local" else None,
        s3_bucket=cfg.s3_bucket if cfg.destination == "s3" else None,
        engine=cfg.engine,
        whisper_model=cfg.whisper_model,
        whisper_compute_type=cfg.whisper_compute_type,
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
    mq = MQClient(cfg.mq_url)

    # Bootstrap the MQ queues idempotently — the message-queue service
    # doesn't auto-create on receive, so a fresh cluster would otherwise
    # 404 the worker into a tight retry loop. Both queues are created
    # here even though the worker only consumes one; the summary queue
    # being absent would break the worker's send() at finalize time.
    for queue_name, visibility in [
        (cfg.jobs_queue, cfg.mq_visibility_timeout),
        (cfg.summaries_queue, 300),  # summary worker is fast — 5min plenty
    ]:
        try:
            mq.ensure_queue(queue_name, visibility_timeout_seconds=visibility)
            logger.info("queue_ready", queue=queue_name, visibility_timeout=visibility)
        except Exception as e:  # noqa: BLE001
            logger.warn("queue_ensure_failed_continuing", queue=queue_name, error=str(e))

    # Pre-load the model so the first message doesn't pay 20-30s cold
    # start while holding the MQ visibility lease. For faster-whisper the
    # Dockerfile pre-cache populated /models and this maps it into RAM;
    # for opensuperwhisper it just verifies the bundle binary exists.
    logger.info("warming_engine", engine=cfg.engine, model=cfg.whisper_model)
    transcriber._ensure_loaded()  # noqa: SLF001 — intentional warmup
    logger.info("ready", engine=cfg.engine)

    processed = 0
    try:
        while not shutdown_requested:
            try:
                messages = mq.receive(
                    cfg.jobs_queue,
                    wait_seconds=cfg.mq_wait_seconds,
                    visibility_timeout=cfg.mq_visibility_timeout,
                    max_messages=1,
                )
            except Exception as e:  # noqa: BLE001 — keep loop alive on transient errors
                logger.warn("mq_receive_failed_retrying", error=str(e))
                # Dev MQ runs with persistence disabled — a pod restart
                # wipes all queues and every receive 404s forever after.
                # Re-ensure both queues on any receive failure that looks
                # like a missing queue so the worker self-heals instead
                # of needing a manual restart.
                if "404" in str(e):
                    for queue_name, visibility in [
                        (cfg.jobs_queue, cfg.mq_visibility_timeout),
                        (cfg.summaries_queue, 300),
                    ]:
                        try:
                            mq.ensure_queue(queue_name, visibility_timeout_seconds=visibility)
                            logger.info("queue_recreated_after_404", queue=queue_name)
                        except Exception as ee:  # noqa: BLE001
                            logger.warn("queue_recreate_failed", queue=queue_name, error=str(ee))
                time.sleep(2)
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
