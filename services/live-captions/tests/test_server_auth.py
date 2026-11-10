"""Shared-secret authentication on the live-captions ingest endpoints.

Anyone who can reach the sidecar's port could otherwise publish captions for
any channel ARN (/pcm) or drive dictation sessions (/dictate/*). Every POST
must carry the shared secret; /healthz stays open; the server refuses to be
built without a secret unless insecure development mode is on.
"""

from __future__ import annotations

import struct
import sys
import threading
import urllib.error
import urllib.request
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import config as config_mod  # noqa: E402
from src.captions import CaptionEmitter  # noqa: E402
from src.server import SECRET_HEADER, build_server  # noqa: E402

SECRET = "s3cr3t-shared-value"


class _StubTranscriber:
    def transcribe_pcm(self, pcm, sample_rate):
        return "text", 1.0


class _FakePublisher:
    def __init__(self):
        self.published = []

    def publish(self, channel, message):
        self.published.append((channel, message))


class _FakeDictation:
    def __init__(self):
        self.calls = []

    def append(self, did, rate, body):
        self.calls.append(("append", did))

    def end(self, did, body):
        self.calls.append(("end", did))
        return {"id": did, "text": ""}

    def cancel(self, did):
        self.calls.append(("cancel", did))


def _cfg(**overrides) -> config_mod.Config:
    fields = {"port": 0, "shared_secret": SECRET, "insecure_dev_mode": False, **overrides}
    return replace(config_mod.load(), **fields)


@contextmanager
def _running(cfg, dictation=None):
    server, service = build_server(
        cfg, _StubTranscriber(), CaptionEmitter(_FakePublisher()), dictation
    )
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{server.server_address[1]}", service
    finally:
        service.stop()
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)


def _post(url, body, headers) -> int:
    req = urllib.request.Request(url, data=body, method="POST")
    req.add_header("Content-Type", "application/octet-stream")
    for k, v in headers.items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=5) as res:
            return res.status
    except urllib.error.HTTPError as e:
        return e.code


def _get(url) -> int:
    try:
        with urllib.request.urlopen(url, timeout=5) as res:
            return res.status
    except urllib.error.HTTPError as e:
        return e.code


CHUNK = struct.pack("<3200h", *([4000] * 3200))
TAP = {"X-Channel-Arn": "arn:victim", "X-Participant-Id": "alice"}
DID = {"X-Dictation-Id": "dictation_0001"}


# ── /pcm ─────────────────────────────────────────────────────────────────────

def test_pcm_without_secret_is_401_and_ingests_nothing():
    with _running(_cfg()) as (base, service):
        assert _post(f"{base}/pcm", CHUNK, TAP) == 401
        # Nothing was buffered for the targeted channel, nothing queued.
        assert service.accumulators._accumulators == {}
        assert len(service.queue) == 0


def test_pcm_with_wrong_secret_is_401():
    with _running(_cfg()) as (base, _service):
        assert _post(f"{base}/pcm", CHUNK, {**TAP, SECRET_HEADER: "wrong"}) == 401
        assert _post(f"{base}/pcm", CHUNK, {**TAP, SECRET_HEADER: SECRET + "x"}) == 401
        assert _post(f"{base}/pcm", CHUNK, {**TAP, SECRET_HEADER: ""}) == 401


def test_pcm_with_secret_is_accepted():
    with _running(_cfg()) as (base, _service):
        assert _post(f"{base}/pcm", CHUNK, {**TAP, SECRET_HEADER: SECRET}) == 200


def test_secret_header_name_is_case_insensitive():
    with _running(_cfg()) as (base, _service):
        assert _post(f"{base}/pcm", CHUNK, {**TAP, SECRET_HEADER.lower(): SECRET}) == 200


# ── /dictate/* ───────────────────────────────────────────────────────────────

@pytest.mark.parametrize("action", ["pcm", "end", "cancel"])
def test_dictate_without_secret_is_401_and_untouched(action):
    dictation = _FakeDictation()
    with _running(_cfg(), dictation) as (base, _service):
        assert _post(f"{base}/dictate/{action}", CHUNK, DID) == 401
    assert dictation.calls == []


@pytest.mark.parametrize("action,expected", [("pcm", 202), ("end", 200), ("cancel", 200)])
def test_dictate_with_secret_is_accepted(action, expected):
    dictation = _FakeDictation()
    with _running(_cfg(), dictation) as (base, _service):
        assert _post(f"{base}/dictate/{action}", CHUNK, {**DID, SECRET_HEADER: SECRET}) == expected
    assert [c[0] for c in dictation.calls] == [{"pcm": "append"}.get(action, action)]


def test_unknown_post_path_is_also_gated():
    with _running(_cfg()) as (base, _service):
        assert _post(f"{base}/nope", b"x", {}) == 401
        assert _post(f"{base}/nope", b"x", {SECRET_HEADER: SECRET}) == 404


# ── health stays open ────────────────────────────────────────────────────────

def test_healthz_needs_no_secret():
    with _running(_cfg()) as (base, _service):
        assert _get(f"{base}/healthz") == 200


# ── start-up policy ──────────────────────────────────────────────────────────

def test_build_refuses_without_secret_outside_insecure_dev():
    cfg = _cfg(shared_secret="")
    with pytest.raises(config_mod.ConfigError):
        build_server(cfg, _StubTranscriber(), CaptionEmitter(_FakePublisher()))


def test_insecure_dev_without_secret_accepts_unauthenticated():
    with _running(_cfg(shared_secret="", insecure_dev_mode=True)) as (base, _service):
        assert _post(f"{base}/pcm", CHUNK, TAP) == 200


def test_insecure_dev_with_secret_still_requires_it():
    with _running(_cfg(insecure_dev_mode=True)) as (base, _service):
        assert _post(f"{base}/pcm", CHUNK, TAP) == 401
        assert _post(f"{base}/pcm", CHUNK, {**TAP, SECRET_HEADER: SECRET}) == 200


def test_rejected_keepalive_connection_does_not_desync():
    # A 401 leaves the request body unread; the server must close the
    # connection rather than parse the leftover PCM as the next request.
    import http.client

    with _running(_cfg()) as (base, _service):
        host, port = base.removeprefix("http://").split(":")
        conn = http.client.HTTPConnection(host, int(port), timeout=5)
        try:
            conn.request("POST", "/pcm", body=CHUNK, headers=TAP)
            res = conn.getresponse()
            res.read()
            assert res.status == 401
            assert res.getheader("Connection", "").lower() == "close"
        finally:
            conn.close()
