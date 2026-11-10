"""Leg downloads stream to disk under a size cap, and storage errors say
whether a retry can help.

Network and S3 are mocked; nothing here touches a real service.
"""

from __future__ import annotations

import io
import os
import sys
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.storage import LocalBackend, S3Backend, StorageError, redact_url  # noqa: E402


def _local(tmp_path, handler=None) -> LocalBackend:
    root = tmp_path / "recordings"
    root.mkdir(exist_ok=True)
    backend = LocalBackend(recording_dir=str(root), lvs_base_url="http://lvs:3901", lvs_admin_token="tok")
    if handler is not None:
        backend._http.close()
        backend._http = httpx.Client(transport=httpx.MockTransport(handler))
    return backend


class _Body(io.BytesIO):
    pass


class _ClientError(Exception):
    def __init__(self, code: str) -> None:
        super().__init__(code)
        self.response = {"Error": {"Code": code}}


class _S3:
    def __init__(self, objects=None, error=None) -> None:
        self.objects = objects or {}
        self.error = error

    def get_object(self, Bucket, Key):  # noqa: N803
        if self.error:
            raise self.error
        if Key not in self.objects:
            raise _ClientError("NoSuchKey")
        data = self.objects[Key]
        return {"Body": _Body(data), "ContentLength": len(data)}

    def put_object(self, Bucket, Key, Body, ContentType):  # noqa: N803
        self.objects[Key] = Body


def _s3(**kwargs) -> S3Backend:
    return S3Backend(bucket="recordings", region="us-east-1", endpoint=None, prefix="", lvs_admin_token="", s3_client=_S3(**kwargs))


# ── HTTP ────────────────────────────────────────────────────────────────────

def test_http_leg_is_streamed_to_the_destination_file(tmp_path):
    payload = os.urandom(3 * 1024 * 1024 + 7)
    backend = _local(tmp_path, lambda req: httpx.Response(200, content=payload))
    dest = tmp_path / "leg.media"
    assert backend.fetch("http://lvs:3901/x.mp4", str(dest), 10 * 1024 * 1024) == len(payload)
    assert dest.read_bytes() == payload


def test_http_declared_length_over_cap_is_refused_before_download(tmp_path):
    backend = _local(tmp_path, lambda req: httpx.Response(200, content=b"x" * 2000))
    with pytest.raises(StorageError) as info:
        backend.fetch("http://lvs:3901/x.mp4", str(tmp_path / "leg"), 1000)
    assert info.value.permanent and info.value.reason == "media_too_large"


def test_http_stream_without_length_stops_at_the_cap(tmp_path):
    pulled = []

    def chunks():  # 12.5 MiB, no Content-Length
        for _ in range(200):
            pulled.append(1)
            yield b"x" * 65536

    backend = _local(tmp_path, lambda req: httpx.Response(200, content=chunks()))
    with pytest.raises(StorageError) as info:
        backend.fetch("http://lvs:3901/x.mp4", str(tmp_path / "leg"), 512 * 1024)
    assert info.value.reason == "media_too_large"
    # Reading stopped within one copy chunk (1 MiB) of the cap.
    assert len(pulled) <= (512 * 1024 + 1024 * 1024) // 65536 + 1


@pytest.mark.parametrize(
    "status, permanent, reason",
    [
        (404, True, "source_missing"),
        (410, True, "source_missing"),
        (400, True, "source_rejected"),
        (401, False, "storage_unavailable"),
        (403, False, "storage_unavailable"),
        (429, False, "storage_unavailable"),
        (500, False, "storage_unavailable"),
        (503, False, "storage_unavailable"),
    ],
)
def test_http_status_is_classified(tmp_path, status, permanent, reason):
    backend = _local(tmp_path, lambda req: httpx.Response(status, text="nope"))
    with pytest.raises(StorageError) as info:
        backend.fetch("http://lvs:3901/x.mp4", str(tmp_path / "leg"), 1000)
    assert (info.value.permanent, info.value.reason) == (permanent, reason)


def test_network_error_is_transient_and_hides_the_query_string(tmp_path):
    def handler(req):
        raise httpx.ConnectError(f"cannot reach {req.url}")

    backend = _local(tmp_path, handler)
    with pytest.raises(StorageError) as info:
        backend.fetch("http://other:9000/x.mp4?X-Amz-Signature=SECRET", str(tmp_path / "leg"), 1000)
    assert info.value.permanent is False
    assert "SECRET" not in str(info.value)
    assert info.value.__cause__ is None and info.value.__suppress_context__


def test_status_error_hides_the_query_string(tmp_path):
    backend = _local(tmp_path, lambda req: httpx.Response(503))
    with pytest.raises(StorageError) as info:
        backend.fetch("https://bucket.s3/x.mp4?X-Amz-Signature=SECRET&X-Amz-Credential=AKIA", str(tmp_path / "leg"), 1000)
    assert "SECRET" not in str(info.value) and "AKIA" not in str(info.value)
    assert "https://bucket.s3:443/x.mp4" in str(info.value) or "https://bucket.s3/x.mp4" in str(info.value)


def test_redact_url_drops_credentials_query_and_fragment():
    assert redact_url("https://user:pw@host:8443/a/b.mp4?sig=1#frag") == "https://host:8443/a/b.mp4"


# ── local files ─────────────────────────────────────────────────────────────

def test_local_file_over_cap_is_refused(tmp_path):
    backend = _local(tmp_path)
    src = tmp_path / "recordings" / "a" / "r" / "p.mp4"
    src.parent.mkdir(parents=True)
    src.write_bytes(b"x" * 2000)
    with pytest.raises(StorageError) as info:
        backend.fetch("a/r/p.mp4", str(tmp_path / "leg"), 1000)
    assert info.value.reason == "media_too_large"


def test_local_missing_file_is_permanent(tmp_path):
    backend = _local(tmp_path)
    with pytest.raises(StorageError) as info:
        backend.fetch("a/r/missing.mp4", str(tmp_path / "leg"), 1000)
    assert (info.value.permanent, info.value.reason) == (True, "source_missing")


def test_local_path_outside_recording_dir_is_permanent(tmp_path):
    backend = _local(tmp_path)
    with pytest.raises(StorageError) as info:
        backend.fetch("file:///etc/hosts", str(tmp_path / "leg"), 1000)
    assert (info.value.permanent, info.value.reason) == (True, "source_refused")


def test_local_read_returns_none_when_absent_and_bytes_when_present(tmp_path):
    backend = _local(tmp_path)
    assert backend.read("a/r/transcript.job.json") is None
    backend.put("a/r/transcript.job.json", '{"state":"written"}')
    assert backend.read("a/r/transcript.job.json") == b'{"state":"written"}'


def test_local_put_leaves_no_temp_file(tmp_path):
    backend = _local(tmp_path)
    backend.put("a/r/transcript.json", "{}")
    assert sorted(os.listdir(tmp_path / "recordings" / "a" / "r")) == ["transcript.json"]


# ── S3 ──────────────────────────────────────────────────────────────────────

def test_s3_object_is_streamed_to_the_destination_file(tmp_path):
    backend = _s3(objects={"k.mp4": b"s3-media"})
    dest = tmp_path / "leg"
    assert backend.fetch("k.mp4", str(dest), 1000) == 8
    assert dest.read_bytes() == b"s3-media"


def test_s3_object_over_cap_is_refused(tmp_path):
    backend = _s3(objects={"k.mp4": b"x" * 2000})
    with pytest.raises(StorageError) as info:
        backend.fetch("k.mp4", str(tmp_path / "leg"), 1000)
    assert info.value.reason == "media_too_large"


def test_s3_missing_key_is_permanent(tmp_path):
    with pytest.raises(StorageError) as info:
        _s3().fetch("s3://recordings/nope.mp4", str(tmp_path / "leg"), 1000)
    assert (info.value.permanent, info.value.reason) == (True, "source_missing")


@pytest.mark.parametrize("code", ["SlowDown", "InternalError", "AccessDenied"])
def test_s3_service_errors_are_transient(tmp_path, code):
    with pytest.raises(StorageError) as info:
        _s3(error=_ClientError(code)).fetch("k.mp4", str(tmp_path / "leg"), 1000)
    assert info.value.permanent is False


def test_s3_read_returns_none_for_missing_key():
    assert _s3().read("a/r/transcript.job.json") is None
