"""Live-captions HTTP sink + ASR worker.

Data path:

    LVS per-participant webhook-pcm tap
        POST /pcm (s16le chunks + X-Channel-Arn / X-Participant-Id headers)
    -> per-(channel, participant) UtteranceAccumulator (window cutting)
    -> DropOldestQueue (bounded; oldest window dropped under pressure)
    -> single ASR worker thread (resident faster-whisper, loaded once at boot)
    -> Redis PUBLISH captions:<channelArn>

The HTTP handler never blocks on ASR — it appends bytes, maybe enqueues a cut
window, and returns 200 immediately. ThreadingHTTPServer keeps concurrent
participant streams from serializing behind each other.

Run host-mode:  python -m src.server   (from services/live-captions/)
"""

from __future__ import annotations

import logging
import threading
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import config as config_mod
from .accumulator import AccumulatorSet, Window
from .captions import CaptionEmitter, RedisPublisher
from .queueing import DropOldestQueue

log = logging.getLogger("live-captions")

DEFAULT_SAMPLE_RATE = 16000
# Hard cap on a single POST body — a tap chunk is ~6.4 KB at 200 ms/16 kHz,
# so 1 MB is already ~30 s of audio in one request. Reject anything bigger.
MAX_BODY_BYTES = 1 << 20


@dataclass(frozen=True)
class TapRequest:
    """Parsed tap headers for one PCM POST."""

    channel_arn: str
    participant_id: str
    sample_rate: int
    tap_id: str
    producer_id: str


def parse_tap_headers(headers) -> TapRequest:
    """Parse the tap webhook headers into a TapRequest.

    `headers` is any case-insensitive-get mapping (http.client's Message is;
    tests pass plain dicts, which are normalized here). Missing values fall
    back safely: sample rate 16000, participant 'unknown' (a non-perParticipant
    tap omits X-Participant-Id — its captions land under one pseudo-speaker
    rather than being rejected).
    """

    def get(name: str, default: str = "") -> str:
        val = headers.get(name)
        if val is None and hasattr(headers, "keys"):
            # Plain-dict normalization for tests / other callers.
            lname = name.lower()
            for k in headers.keys():
                if str(k).lower() == lname:
                    val = headers[k]
                    break
        return str(val).strip() if val is not None else default

    raw_rate = get("X-Sample-Rate", "")
    try:
        sample_rate = int(raw_rate) if raw_rate else DEFAULT_SAMPLE_RATE
    except ValueError:
        sample_rate = DEFAULT_SAMPLE_RATE
    if sample_rate <= 0:
        sample_rate = DEFAULT_SAMPLE_RATE

    return TapRequest(
        channel_arn=get("X-Channel-Arn", ""),
        participant_id=get("X-Participant-Id", "") or "unknown",
        sample_rate=sample_rate,
        tap_id=get("X-Tap-Id", ""),
        producer_id=get("X-Producer-Id", ""),
    )


class CaptionService:
    """Wires accumulators -> queue -> ASR worker -> emitter."""

    def __init__(self, cfg, transcriber, emitter: CaptionEmitter) -> None:
        self.cfg = cfg
        self.transcriber = transcriber
        self.emitter = emitter
        self.accumulators = AccumulatorSet(
            window_seconds=cfg.window_seconds,
            silence_rms=cfg.silence_rms,
            min_trailing_silence_seconds=cfg.min_trailing_silence_seconds,
            min_speech_seconds=cfg.min_speech_seconds,
        )
        self.queue = DropOldestQueue(cfg.max_queue_windows)
        self._stop = threading.Event()
        self._worker: threading.Thread | None = None

    # -- ingest (HTTP handler thread) ---------------------------------------
    def ingest(self, req: TapRequest, body: bytes) -> None:
        window = self.accumulators.append(
            req.channel_arn, req.participant_id, req.sample_rate, body
        )
        if window is not None:
            self.queue.put(window)

    # -- ASR worker (single thread — serialized inference) -------------------
    def start_worker(self) -> None:
        self._worker = threading.Thread(
            target=self._worker_loop, name="asr-worker", daemon=True
        )
        self._worker.start()

    def stop(self) -> None:
        self._stop.set()

    def _worker_loop(self) -> None:
        while not self._stop.is_set():
            window = self.queue.get(timeout=0.5)
            if window is None:
                continue
            self._process(window)

    def _process(self, window: Window) -> None:
        try:
            text, asr_ms = self.transcriber.transcribe_pcm(
                window.pcm, window.sample_rate
            )
        except Exception as err:  # noqa: BLE001 — one bad window must not kill the loop
            log.warning(
                "ASR failed (participant=%s): %s", window.participant_id, err
            )
            return
        payload = self.emitter.emit(window.channel_arn, window.participant_id, text)
        if payload is not None:
            log.info(
                "caption participant=%s seq=%d chars=%d asr_ms=%.0f",
                window.participant_id,
                payload["seq"],
                len(payload["text"]),
                asr_ms,
            )


def build_server(cfg, transcriber, emitter: CaptionEmitter) -> tuple[ThreadingHTTPServer, CaptionService]:
    """Build (but do not start) the HTTP server + service. Injectable
    transcriber/emitter keep this testable without faster-whisper or redis."""
    service = CaptionService(cfg, transcriber, emitter)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):  # noqa: N802 — BaseHTTPRequestHandler API
            if self.path.split("?", 1)[0] != "/pcm":
                self._respond(404, b"not found")
                return
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = 0
            if length <= 0 or length > MAX_BODY_BYTES:
                self._respond(400, b"bad content-length")
                return
            body = self.rfile.read(length)
            req = parse_tap_headers(self.headers)
            if not req.channel_arn:
                self._respond(400, b"missing X-Channel-Arn")
                return
            # 200 fast: accumulate (+ maybe enqueue) only — ASR happens on the
            # worker thread, never on this socket.
            service.ingest(req, body)
            self._respond(200, b"ok")

        def do_GET(self):  # noqa: N802
            if self.path == "/healthz":
                self._respond(200, b"ok")
            else:
                self._respond(404, b"not found")

        def _respond(self, code: int, body: bytes) -> None:
            self.send_response(code)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_args) -> None:
            # Per-chunk request logging is pure noise at 5 POSTs/s/participant.
            pass

    server = ThreadingHTTPServer(("0.0.0.0", cfg.port), Handler)
    return server, service


def main() -> None:
    logging.basicConfig(
        level=logging.INFO,
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
    )
    cfg = config_mod.load()

    from .asr import LiveTranscriber  # lazy chain — faster_whisper loads below

    transcriber = LiveTranscriber(
        model_size=cfg.asr_model,
        compute_type=cfg.asr_compute_type,
        language=cfg.asr_language,
    )
    log.info(
        "loading ASR model '%s' (%s) — one resident instance",
        cfg.asr_model,
        cfg.asr_compute_type,
    )
    transcriber.load()  # resident: loaded ONCE at boot
    log.info("ASR model loaded")

    emitter = CaptionEmitter(RedisPublisher(cfg.redis_url))
    server, service = build_server(cfg, transcriber, emitter)
    service.start_worker()
    log.info(
        "live-captions listening on :%d (window=%.1fs silence_rms=%d redis=%s)",
        cfg.port,
        cfg.window_seconds,
        cfg.silence_rms,
        cfg.redis_url,
    )
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        service.stop()
        server.server_close()


if __name__ == "__main__":
    main()
