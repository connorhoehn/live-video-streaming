"""Tests for storage.LocalBackend — hostpath + httpx-based read/write."""

from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.storage import LocalBackend, StorageError, build  # noqa: E402


def fetch_bytes(backend, url_or_key: str, max_bytes: int = 1 << 30) -> bytes:
    """fetch() streams to a file; read it back for byte-level assertions."""
    with tempfile.TemporaryDirectory() as d:
        dest = os.path.join(d, "leg.media")
        backend.fetch(url_or_key, dest, max_bytes)
        with open(dest, "rb") as f:
            return f.read()


class _StubConfig:
    def __init__(self, **kwargs):
        for k, v in kwargs.items():
            setattr(self, k, v)


def test_local_backend_put_creates_file_and_dirs(tmp_path):
    backend = LocalBackend(
        recording_dir=str(tmp_path),
        lvs_base_url="http://lvs:3901",
        lvs_admin_token="t",
    )
    url = backend.put("arn_test/r1/transcript.json", '{"ok":true}')
    assert url.startswith("file://")
    out = tmp_path / "arn_test" / "r1" / "transcript.json"
    assert out.exists()
    assert out.read_text() == '{"ok":true}'


def test_local_backend_put_bytes_payload(tmp_path):
    backend = LocalBackend(recording_dir=str(tmp_path), lvs_base_url="", lvs_admin_token="")
    backend.put("x/y.json", b'{"binary":1}')
    out = tmp_path / "x" / "y.json"
    assert out.read_bytes() == b'{"binary":1}'


def test_local_backend_fetch_file_url(tmp_path):
    target = tmp_path / "leg.mp4"
    target.write_bytes(b"\x00\x01\x02\x03")
    backend = LocalBackend(recording_dir=str(tmp_path), lvs_base_url="", lvs_admin_token="")
    data = fetch_bytes(backend, f"file://{target}")
    assert data == b"\x00\x01\x02\x03"


def test_local_backend_fetch_relative_key(tmp_path):
    target = tmp_path / "rec" / "peer_leg-001.mp4"
    target.parent.mkdir(parents=True)
    target.write_bytes(b"AV")
    backend = LocalBackend(recording_dir=str(tmp_path), lvs_base_url="", lvs_admin_token="")
    data = fetch_bytes(backend, "rec/peer_leg-001.mp4")
    assert data == b"AV"


def test_local_backend_fetch_missing_file_raises(tmp_path):
    backend = LocalBackend(recording_dir=str(tmp_path), lvs_base_url="", lvs_admin_token="")
    with pytest.raises(StorageError):
        fetch_bytes(backend, "file:///does/not/exist.mp4")


def test_local_backend_fetch_http_uses_admin_token(tmp_path):
    seen = {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen["url"] = str(req.url)
        seen["auth"] = req.headers.get("authorization")
        return httpx.Response(200, content=b"video-bytes")

    backend = LocalBackend(
        recording_dir=str(tmp_path),
        lvs_base_url="http://lvs:3901",
        lvs_admin_token="t-secret",
    )
    backend._http.close()
    backend._http = httpx.Client(transport=httpx.MockTransport(handler))

    data = fetch_bytes(backend, "http://lvs:3901/api/channels/arn/recordings/r1/segments/peer_leg-001.mp4")
    assert data == b"video-bytes"
    assert seen["auth"] == "Bearer t-secret"


def test_local_backend_fetch_http_4xx_raises(tmp_path):
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(404, text="not found")

    backend = LocalBackend(recording_dir=str(tmp_path), lvs_base_url="", lvs_admin_token="")
    backend._http.close()
    backend._http = httpx.Client(transport=httpx.MockTransport(handler))

    with pytest.raises(StorageError):
        fetch_bytes(backend, "http://lvs:3901/missing.mp4")


def test_build_local_when_destination_local(tmp_path):
    cfg = _StubConfig(
        destination="local",
        recording_dir=str(tmp_path),
        lvs_base_url="http://lvs:3901",
        lvs_admin_token="t",
        lvs_token_origins=("http://lvs:3901",),
    )
    backend = build(cfg)
    assert isinstance(backend, LocalBackend)


def test_build_s3_raises_without_bucket():
    cfg = _StubConfig(
        destination="s3",
        s3_bucket="",
        s3_endpoint=None,
        s3_region="us-east-1",
        s3_prefix="",
        lvs_admin_token="",
    )
    with pytest.raises(StorageError):
        build(cfg)
