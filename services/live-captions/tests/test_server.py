"""Tests for src/server.py — header parsing + end-to-end HTTP flow with the
ASR engine and Redis publisher stubbed."""

from __future__ import annotations

import json
import struct
import sys
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import config as config_mod  # noqa: E402
from src.captions import CaptionEmitter  # noqa: E402
from src.server import build_server, parse_tap_headers  # noqa: E402

RATE = 16000


# ── parse_tap_headers ────────────────────────────────────────────────────────

def test_parse_full_headers():
    req = parse_tap_headers({
        "X-Tap-Id": "tap_abc",
        "X-Channel-Arn": "arn:chan",
        "X-Sample-Rate": "16000",
        "X-Encoding": "pcm_s16le",
        "X-Channels": "1",
        "X-Participant-Id": "alice",
        "X-Producer-Id": "prod_1",
    })
    assert req.channel_arn == "arn:chan"
    assert req.participant_id == "alice"
    assert req.sample_rate == 16000
    assert req.tap_id == "tap_abc"
    assert req.producer_id == "prod_1"


def test_parse_headers_case_insensitive():
    req = parse_tap_headers({
        "x-channel-arn": "arn:chan",
        "X-PARTICIPANT-ID": "bob",
        "x-sample-rate": "8000",
    })
    assert req.channel_arn == "arn:chan"
    assert req.participant_id == "bob"
    assert req.sample_rate == 8000


def test_parse_headers_defaults():
    # Non-perParticipant taps omit X-Participant-Id — captions land under
    # 'unknown' rather than being rejected.
    req = parse_tap_headers({"X-Channel-Arn": "arn:chan"})
    assert req.participant_id == "unknown"
    assert req.sample_rate == 16000
    assert req.producer_id == ""


def test_parse_headers_bad_sample_rate_falls_back():
    req = parse_tap_headers({"X-Channel-Arn": "a", "X-Sample-Rate": "banana"})
    assert req.sample_rate == 16000
    req = parse_tap_headers({"X-Channel-Arn": "a", "X-Sample-Rate": "-5"})
    assert req.sample_rate == 16000


# ── end-to-end over real HTTP with stubs ─────────────────────────────────────

class StubTranscriber:
    def __init__(self, text="hello from stub"):
        self.text = text
        self.calls = []

    def transcribe_pcm(self, pcm, sample_rate):
        self.calls.append((len(pcm), sample_rate))
        return self.text, 1.0


class FakePublisher:
    def __init__(self):
        self.published = []

    def publish(self, channel, message):
        self.published.append((channel, message))


def make_cfg(port=0, window_seconds=1.0):
    base = config_mod.load()
    return config_mod.Config(
        port=port,
        window_seconds=window_seconds,
        silence_rms=base.silence_rms,
        min_trailing_silence_seconds=base.min_trailing_silence_seconds,
        min_speech_seconds=base.min_speech_seconds,
        asr_model=base.asr_model,
        asr_compute_type=base.asr_compute_type,
        asr_language=base.asr_language,
        redis_url=base.redis_url,
        max_queue_windows=base.max_queue_windows,
        # Auth is covered in test_server_auth.py; these tests exercise the
        # caption path itself, so run them in insecure dev mode.
        shared_secret="",
        insecure_dev_mode=True,
    )


def loud_chunk(seconds: float) -> bytes:
    n = int(RATE * seconds)
    return struct.pack(f"<{n}h", *([4000] * n))


def post(url, body, headers):
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Content-Type", "application/octet-stream")
    for k, v in headers.items():
        req.add_header(k, v)
    with urllib.request.urlopen(req, timeout=5) as res:
        return res.status


def test_pcm_post_to_caption_publish():
    cfg = make_cfg(window_seconds=1.0)
    transcriber = StubTranscriber("live caption text")
    publisher = FakePublisher()
    server, service = build_server(cfg, transcriber, CaptionEmitter(publisher))
    service.start_worker()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]
    url = f"http://127.0.0.1:{port}/pcm"

    try:
        headers = {
            "X-Tap-Id": "tap_x",
            "X-Channel-Arn": "arn:e2e",
            "X-Sample-Rate": str(RATE),
            "X-Participant-Id": "alice",
            "X-Producer-Id": "prod_a",
        }
        # 5 × 200ms loud chunks + one more to cross the 1.0s window.
        for _ in range(6):
            assert post(url, loud_chunk(0.2), headers) == 200

        deadline = time.time() + 5
        while not publisher.published and time.time() < deadline:
            time.sleep(0.02)

        assert publisher.published, "caption should have been published"
        channel, message = publisher.published[0]
        assert channel == "captions:arn:e2e"
        wire = json.loads(message)
        assert wire["participantId"] == "alice"
        assert wire["text"] == "live caption text"
        assert wire["seq"] == 1
        assert wire["interim"] is False
        # ASR received the full cut window at the negotiated rate.
        assert transcriber.calls[0][1] == RATE
        assert transcriber.calls[0][0] >= RATE * 1.0 * 2  # >= 1s of s16le
    finally:
        service.stop()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def test_missing_channel_arn_is_400_and_wrong_path_404():
    cfg = make_cfg()
    server, service = build_server(cfg, StubTranscriber(), CaptionEmitter(FakePublisher()))
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    port = server.server_address[1]

    try:
        try:
            post(f"http://127.0.0.1:{port}/pcm", b"\x00\x00", {})
            raise AssertionError("expected HTTP 400")
        except urllib.error.HTTPError as e:
            assert e.code == 400

        try:
            post(f"http://127.0.0.1:{port}/nope", b"\x00\x00", {"X-Channel-Arn": "a"})
            raise AssertionError("expected HTTP 404")
        except urllib.error.HTTPError as e:
            assert e.code == 404
    finally:
        service.stop()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
