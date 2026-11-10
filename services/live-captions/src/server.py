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

Every POST must carry the shared secret (LIVE_CAPTIONS_SHARED_SECRET) in the
X-Live-Captions-Secret header; GET /healthz is open. The server refuses to
start without a secret unless INSECURE_DEV_MODE=true.

Run host-mode:  python -m src.server   (from services/live-captions/)
"""

from __future__ import annotations

import hmac
import json
import logging
import re
import threading
from dataclasses import dataclass
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import config as config_mod
from .accumulator import AccumulatorSet, Window
from .captions import CaptionEmitter, RedisPublisher
from .dictation import DictationRegistry, SerializedTranscriber
from .queueing import DropOldestQueue

log = logging.getLogger("live-captions")

DEFAULT_SAMPLE_RATE = 16000
# Hard cap on a single POST body — a tap chunk is ~6.4 KB at 200 ms/16 kHz,
# so 1 MB is already ~30 s of audio in one request. Reject anything bigger.
MAX_BODY_BYTES = 1 << 20

# A dictation id becomes an in-memory session key. Keep it to the same boring
# charset platform-api already enforces on capture/utterance ids, so a caller
# cannot smuggle anything interesting through it.
DICTATION_ID_PATTERN = re.compile(r"^[A-Za-z0-9_-]{8,64}$")

# Header every ingest POST must carry, holding LIVE_CAPTIONS_SHARED_SECRET.
SECRET_HEADER = "X-Live-Captions-Secret"


def secret_matches(provided: str | None, expected: str) -> bool:
    """Constant-time comparison. An empty expected secret never matches —
    the no-secret case is decided by the caller, not by comparing ''."""
    if not expected or provided is None:
        return False
    return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))


def _valid_dictation_id(value: str) -> bool:
    return bool(DICTATION_ID_PATTERN.match(value))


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


def build_server(
    cfg, transcriber, emitter: CaptionEmitter, dictation: DictationRegistry | None = None
) -> tuple[ThreadingHTTPServer, CaptionService]:
    """Build (but do not start) the HTTP server + service. Injectable
    transcriber/emitter/dictation keep this testable without faster-whisper or
    redis.

    Raises config.ConfigError when there is no shared secret and insecure dev
    mode is off."""
    config_mod.require_ingest_auth(cfg)
    secret = cfg.shared_secret
    service = CaptionService(cfg, transcriber, emitter)

    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def do_POST(self):  # noqa: N802 — BaseHTTPRequestHandler API
            if not self._authorized():
                # The body is left unread, so the connection cannot be reused.
                self.close_connection = True
                self._respond(401, b"unauthorized", close=True)
                return
            path = self.path.split("?", 1)[0]
            if path == "/pcm":
                self._do_pcm()
            elif path.startswith("/dictate/"):
                self._do_dictate(path)
            else:
                self._respond(404, b"not found")

        # -- live captions (call path) --------------------------------------
        def _do_pcm(self) -> None:
            body = self._read_body()
            if body is None:
                return
            if not body:
                self._respond(400, b"bad content-length")
                return
            req = parse_tap_headers(self.headers)
            if not req.channel_arn:
                self._respond(400, b"missing X-Channel-Arn")
                return
            # 200 fast: accumulate (+ maybe enqueue) only — ASR happens on the
            # worker thread, never on this socket.
            service.ingest(req, body)
            self._respond(200, b"ok")

        # -- push-to-talk dictation -----------------------------------------
        def _do_dictate(self, path: str) -> None:
            """`/dictate/pcm` | `/dictate/end` | `/dictate/cancel`.

            Unlike /pcm these are keyed by X-Dictation-Id and never windowed:
            the human's key release is the utterance boundary, so /end returns
            the whole transcript in the HTTP response.
            """
            if dictation is None:
                self._respond(503, b"dictation not enabled")
                return
            did = (self.headers.get("X-Dictation-Id") or "").strip()
            if not _valid_dictation_id(did):
                self._respond(400, b"missing or malformed X-Dictation-Id")
                return
            action = path[len("/dictate/") :]

            if action == "cancel":
                dictation.cancel(did)
                self._respond_json(200, {"id": did, "cancelled": True})
                return

            body = self._read_body()
            if body is None:
                return

            req = parse_tap_headers(self.headers)
            if action == "pcm":
                if not body:
                    self._respond(400, b"empty chunk")
                    return
                # Append only. No ASR on this socket — the hold streams here at
                # 5 POSTs/s and must never block on inference.
                dictation.append(did, req.sample_rate, body)
                self._respond_json(202, {"id": did, "accepted": len(body)})
                return

            if action == "end":
                # SYNCHRONOUS inference. The response body IS the transport for
                # the transcript — see dictation.py for why this does not go
                # back through Redis and the caption fan-out.
                payload = dictation.end(did, body)
                self._respond_json(200, payload)
                return

            self._respond(404, b"not found")

        # -- plumbing --------------------------------------------------------
        def _authorized(self) -> bool:
            if not secret:
                # Only reachable under INSECURE_DEV_MODE (build_server refused
                # otherwise).
                return True
            return secret_matches(self.headers.get(SECRET_HEADER), secret)

        def _read_body(self) -> bytes | None:
            """Read the request body, or None when it was rejected (response
            already sent). An empty body is b'' and is the caller's problem."""
            try:
                length = int(self.headers.get("Content-Length") or 0)
            except ValueError:
                length = -1
            if length < 0 or length > MAX_BODY_BYTES:
                self._respond(400, b"bad content-length")
                return None
            return self.rfile.read(length) if length else b""

        def do_GET(self):  # noqa: N802
            if self.path == "/healthz":
                self._respond(200, b"ok")
            else:
                self._respond(404, b"not found")

        def _respond(self, code: int, body: bytes, close: bool = False) -> None:
            self.send_response(code)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            if close:
                self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(body)

        def _respond_json(self, code: int, payload: dict) -> None:
            body = json.dumps(payload).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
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
    # Fail before the (slow) model load if ingest would be unauthenticated.
    try:
        config_mod.require_ingest_auth(cfg)
    except config_mod.ConfigError as err:
        log.error("%s", err)
        raise SystemExit(2) from err
    if not cfg.shared_secret:
        log.warning(
            "[%s] live-captions is accepting UNAUTHENTICATED /pcm and /dictate/* "
            "requests. Local development only.",
            config_mod.INSECURE_DEV_FLAG,
        )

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

    # Both paths share ONE model through a lock. The caption worker used to be
    # the only caller and honoured LiveTranscriber's single-thread contract by
    # convention; dictation adds an HTTP-thread caller, so the contract needs a
    # real lock. See dictation.SerializedTranscriber.
    shared = SerializedTranscriber(transcriber)
    dictation = DictationRegistry(shared)

    emitter = CaptionEmitter(RedisPublisher(cfg.redis_url))
    server, service = build_server(cfg, shared, emitter, dictation)
    service.start_worker()
    log.info(
        "live-captions listening on :%d (window=%.1fs silence_rms=%d redis=%s) "
        "+ /dictate/{pcm,end,cancel}",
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
