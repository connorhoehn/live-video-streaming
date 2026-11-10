"""Access control on what a queued job can make the storage backends read.

A job's track URLs come off the message queue, so anyone who can enqueue a
job controls them. These tests pin the rules that keep such a job from:

  - sending the LVS admin token to a host that is not an allowlisted LVS
    origin (including by redirect or by look-alike host names),
  - reading files outside the recording directory via file:// or bare keys,
  - reading S3 buckets other than the configured ones,
  - writing outside the recording directory.

Network and S3 are mocked; nothing here touches a real service.
"""

from __future__ import annotations

import io
import os
import sys
import tempfile
from pathlib import Path

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.storage import LocalBackend, S3Backend, StorageError, origin_of  # noqa: E402


def fetch_bytes(backend, url_or_key: str, max_bytes: int = 1 << 30) -> bytes:
    """fetch() streams to a file; read it back for byte-level assertions."""
    with tempfile.TemporaryDirectory() as d:
        dest = os.path.join(d, "leg.media")
        backend.fetch(url_or_key, dest, max_bytes)
        with open(dest, "rb") as f:
            return f.read()


TOKEN = "admin-secret"


def _local(tmp_path, handler=None, **kwargs) -> LocalBackend:
    backend = LocalBackend(
        recording_dir=str(tmp_path),
        lvs_base_url=kwargs.pop("lvs_base_url", "http://lvs:3901"),
        lvs_admin_token=TOKEN,
        **kwargs,
    )
    if handler is not None:
        backend._http.close()
        backend._http = httpx.Client(transport=httpx.MockTransport(handler))
    return backend


class _FakeS3:
    def __init__(self) -> None:
        self.gets: list[tuple[str, str]] = []
        self.puts: list[tuple[str, str]] = []

    def get_object(self, Bucket: str, Key: str):  # noqa: N803 — boto3 API
        self.gets.append((Bucket, Key))
        return {"Body": io.BytesIO(b"s3-bytes")}

    def put_object(self, Bucket: str, Key: str, Body, ContentType: str):  # noqa: N803
        self.puts.append((Bucket, Key))


def _s3(handler=None, **kwargs) -> tuple[S3Backend, _FakeS3]:
    fake = _FakeS3()
    backend = S3Backend(
        bucket=kwargs.pop("bucket", "recordings"),
        region="us-east-1",
        endpoint=None,
        prefix="",
        lvs_admin_token=TOKEN,
        s3_client=fake,
        **kwargs,
    )
    if handler is not None:
        backend._http.close()
        backend._http = httpx.Client(transport=httpx.MockTransport(handler))
    return backend, fake


def _recording_handler(seen: list[tuple[str, str | None]], routes=None):
    routes = routes or {}

    def handler(req: httpx.Request) -> httpx.Response:
        seen.append((str(req.url), req.headers.get("authorization")))
        if str(req.url) in routes:
            return routes[str(req.url)]
        return httpx.Response(200, content=b"bytes")

    return handler


# ── origin normalisation ────────────────────────────────────────────────────

def test_origin_of_normalises_default_ports_and_case():
    assert origin_of("http://LVS:80/x") == "http://lvs:80"
    assert origin_of("http://lvs/x") == "http://lvs:80"
    assert origin_of("https://lvs/x") == "https://lvs:443"
    assert origin_of("http://lvs:3901/api") == "http://lvs:3901"


def test_origin_of_rejects_non_http_and_hostless():
    assert origin_of("file:///etc/passwd") is None
    assert origin_of("s3://bucket/key") is None
    assert origin_of("not a url") is None
    assert origin_of("") is None


# ── token only goes to allowlisted LVS origins ──────────────────────────────

def test_local_token_not_sent_to_non_allowlisted_host(tmp_path):
    seen: list = []
    backend = _local(tmp_path, _recording_handler(seen))
    fetch_bytes(backend, "http://attacker.example/steal.mp4")
    assert seen == [("http://attacker.example/steal.mp4", None)]


def test_local_token_not_sent_on_port_mismatch(tmp_path):
    seen: list = []
    backend = _local(tmp_path, _recording_handler(seen))
    fetch_bytes(backend, "http://lvs:9999/x.mp4")
    assert seen[0][1] is None


def test_local_token_not_sent_on_scheme_mismatch(tmp_path):
    seen: list = []
    backend = _local(tmp_path, _recording_handler(seen), lvs_base_url="https://lvs:3901")
    fetch_bytes(backend, "http://lvs:3901/x.mp4")
    assert seen[0][1] is None


def test_local_token_not_sent_to_userinfo_lookalike(tmp_path):
    # "http://lvs:3901@attacker.example/" has host attacker.example.
    seen: list = []
    backend = _local(tmp_path, _recording_handler(seen))
    fetch_bytes(backend, "http://lvs:3901@attacker.example/x.mp4")
    # httpx turns URL userinfo into its own Basic header; what matters is
    # that our bearer never goes along.
    assert seen and all(TOKEN not in (auth or "") for _url, auth in seen)


def test_local_token_sent_to_explicit_allowlist_entry(tmp_path):
    seen: list = []
    backend = _local(
        tmp_path,
        _recording_handler(seen),
        token_origins=["http://lvs-0.lvs:3901", "http://lvs-1.lvs:3901"],
    )
    fetch_bytes(backend, "http://lvs-1.lvs:3901/api/channels/a/recordings/r/segments/p.mp4")
    assert seen[0][1] == f"Bearer {TOKEN}"
    # The explicit list replaces the LVS_BASE_URL default.
    fetch_bytes(backend, "http://lvs:3901/x.mp4")
    assert seen[1][1] is None


def test_s3_token_not_sent_on_lvs_substring(tmp_path):
    seen: list = []
    backend, _ = _s3(_recording_handler(seen), token_origins=["http://lvs:3901"])
    fetch_bytes(backend, "http://evil-lvs.example/x.mp4")
    fetch_bytes(backend, "http://attacker.example/?q=lvs")
    assert [auth for _u, auth in seen] == [None, None]


def test_s3_token_sent_to_allowlisted_origin():
    seen: list = []
    backend, _ = _s3(_recording_handler(seen), token_origins=["http://lvs:3901"])
    fetch_bytes(backend, "http://lvs:3901/api/channels/a/recordings/r/segments/p.mp4")
    assert seen[0][1] == f"Bearer {TOKEN}"


def test_s3_no_token_without_allowlist():
    seen: list = []
    backend, _ = _s3(_recording_handler(seen))
    fetch_bytes(backend, "http://lvs:3901/x.mp4")
    assert seen[0][1] is None


# ── redirects never carry the token off the allowlist ───────────────────────

@pytest.mark.parametrize("make", ["local", "s3"])
def test_redirect_to_foreign_origin_is_refused_with_token(tmp_path, make):
    seen: list = []
    routes = {
        "http://lvs:3901/x.mp4": httpx.Response(
            302, headers={"location": "http://attacker.example/catch"}
        )
    }
    handler = _recording_handler(seen, routes)
    if make == "local":
        backend = _local(tmp_path, handler)
    else:
        backend, _ = _s3(handler, token_origins=["http://lvs:3901"])
    with pytest.raises(StorageError):
        fetch_bytes(backend, "http://lvs:3901/x.mp4")
    assert [u for u, _a in seen] == ["http://lvs:3901/x.mp4"]


def test_redirect_within_allowlist_is_followed_with_token(tmp_path):
    seen: list = []
    routes = {
        "http://lvs-0:3901/x.mp4": httpx.Response(
            307, headers={"location": "http://lvs-1:3901/x.mp4"}
        )
    }
    backend = _local(
        tmp_path,
        _recording_handler(seen, routes),
        token_origins=["http://lvs-0:3901", "http://lvs-1:3901"],
    )
    assert fetch_bytes(backend, "http://lvs-0:3901/x.mp4") == b"bytes"
    assert seen == [
        ("http://lvs-0:3901/x.mp4", f"Bearer {TOKEN}"),
        ("http://lvs-1:3901/x.mp4", f"Bearer {TOKEN}"),
    ]


def test_relative_redirect_stays_on_origin_with_token(tmp_path):
    seen: list = []
    routes = {
        "http://lvs:3901/a.mp4": httpx.Response(302, headers={"location": "/b.mp4"})
    }
    backend = _local(tmp_path, _recording_handler(seen, routes))
    assert fetch_bytes(backend, "http://lvs:3901/a.mp4") == b"bytes"
    assert seen[1] == ("http://lvs:3901/b.mp4", f"Bearer {TOKEN}")


def test_redirect_loop_is_bounded(tmp_path):
    def handler(req: httpx.Request) -> httpx.Response:
        return httpx.Response(302, headers={"location": str(req.url)})

    backend = _local(tmp_path, handler)
    with pytest.raises(StorageError):
        fetch_bytes(backend, "http://lvs:3901/loop.mp4")


# ── file:// and bare keys stay inside the recording dir ──────────────────────

def test_file_url_outside_recording_dir_is_refused(tmp_path):
    root = tmp_path / "recordings"
    root.mkdir()
    secret = tmp_path / "secret.txt"
    secret.write_bytes(b"do not read")
    backend = _local(root)
    with pytest.raises(StorageError):
        fetch_bytes(backend, f"file://{secret}")


def test_file_url_short_absolute_path_is_refused(tmp_path):
    # Pre-fix, the host-path remap joined the last three components of the
    # path onto the recording dir; for /etc/hosts those components are
    # ('', 'etc', 'hosts'), and os.path.join with a leading '' yields the
    # absolute /etc/hosts again.
    backend = _local(tmp_path)
    with pytest.raises(StorageError):
        fetch_bytes(backend, "file:///etc/hosts")


def test_bare_key_traversal_is_refused(tmp_path):
    root = tmp_path / "recordings"
    root.mkdir()
    (tmp_path / "secret.txt").write_bytes(b"do not read")
    backend = _local(root)
    with pytest.raises(StorageError):
        fetch_bytes(backend, "../secret.txt")
    with pytest.raises(StorageError):
        fetch_bytes(backend, str(tmp_path / "secret.txt"))


def test_symlink_out_of_recording_dir_is_refused(tmp_path):
    root = tmp_path / "recordings"
    (root / "arn" / "rec").mkdir(parents=True)
    secret = tmp_path / "secret.txt"
    secret.write_bytes(b"do not read")
    (root / "arn" / "rec" / "peer_leg-001.mp4").symlink_to(secret)
    backend = _local(root)
    with pytest.raises(StorageError):
        fetch_bytes(backend, f"file://{root}/arn/rec/peer_leg-001.mp4")


def test_host_absolute_file_url_is_remapped_into_recording_dir(tmp_path):
    # LVS stamps host-absolute paths; inside the pod the same files sit
    # under recording_dir. The remap must keep working.
    root = tmp_path / "recordings"
    leg = root / "arn_local_chan" / "2026-08-23T20-14-20-466Z-ca6a924e" / "peer_leg-001.mp4"
    leg.parent.mkdir(parents=True)
    leg.write_bytes(b"AV")
    backend = _local(root)
    data = fetch_bytes(backend, 
        "file:///Users/someone/lvs/recordings/arn_local_chan/"
        "2026-08-23T20-14-20-466Z-ca6a924e/peer_leg-001.mp4"
    )
    assert data == b"AV"


def test_file_inside_symlinked_recording_dir_is_allowed(tmp_path):
    # macOS: /tmp -> /private/tmp. A recording dir reached through a
    # symlink must still accept its own files.
    real = tmp_path / "real"
    (real / "a" / "r").mkdir(parents=True)
    (real / "a" / "r" / "p.mp4").write_bytes(b"AV")
    link = tmp_path / "link"
    link.symlink_to(real)
    backend = _local(link)
    assert fetch_bytes(backend, f"file://{link}/a/r/p.mp4") == b"AV"
    assert fetch_bytes(backend, f"file://{real}/a/r/p.mp4") == b"AV"


def test_put_outside_recording_dir_is_refused(tmp_path):
    root = tmp_path / "recordings"
    root.mkdir()
    backend = _local(root)
    with pytest.raises(StorageError):
        backend.put("../escaped.json", "{}")
    with pytest.raises(StorageError):
        backend.put(str(tmp_path / "abs.json"), "{}")
    assert not (tmp_path / "escaped.json").exists()
    assert not (tmp_path / "abs.json").exists()


# ── s3:// limited to configured buckets ─────────────────────────────────────

def test_s3_url_for_other_bucket_is_refused():
    backend, fake = _s3()
    with pytest.raises(StorageError):
        fetch_bytes(backend, "s3://someone-elses-bucket/secrets.json")
    assert fake.gets == []


def test_s3_url_for_configured_bucket_is_read():
    backend, fake = _s3()
    assert fetch_bytes(backend, "s3://recordings/arn/r/peer_leg-001.mp4") == b"s3-bytes"
    assert fake.gets == [("recordings", "arn/r/peer_leg-001.mp4")]


def test_s3_url_for_extra_allowed_bucket_is_read():
    backend, fake = _s3(allowed_buckets=["recordings", "legacy-recordings"])
    fetch_bytes(backend, "s3://legacy-recordings/k.mp4")
    assert fake.gets == [("legacy-recordings", "k.mp4")]


def test_s3_bare_key_reads_configured_bucket():
    backend, fake = _s3()
    fetch_bytes(backend, "arn/r/peer_leg-001.mp4")
    assert fake.gets == [("recordings", "arn/r/peer_leg-001.mp4")]
