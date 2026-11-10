"""Blob storage abstraction — mirrors the pluggable StorageBackend
pattern LVS uses (src/storage/index.js). Two implementations:

  - LocalBackend  : hostPath read+write, used when RECORDING_DESTINATION=local.
                    The recording_dir is the same directory LVS writes its
                    fMP4 files to; we both read per-peer mp4s from it (via
                    LVS's segments HTTP endpoint OR direct file path) and
                    write transcript.json alongside.

  - S3Backend     : S3-compatible (AWS S3, R2, MinIO). Used in prod.

Both expose the same surface:

  fetch(url_or_key, dest_path, max_bytes) -> int
                                        # streams the object to dest_path,
                                          never more than max_bytes; returns
                                          the byte count
  read(key) -> bytes | None             # small object under the worker's own
                                          keyspace (None when absent)
  put(key, body, content_type) -> str   # returns the URL/key consumers should
                                          serve from

Inputs are streamed to disk, never held in memory: a per-peer mp4 can be
gigabytes. No listing, no signed-URL generation, no multipart.

Errors
------
StorageError.permanent is True when retrying cannot help: the object does
not exist (404/410, NoSuchKey, missing file), the job named a location the
trust rules below refuse, the request was otherwise rejected as a client
error, or the object exceeds the size cap. Network failures, timeouts, 5xx,
401/403/408/429 are transient. Error messages carry URLs with their query
string and credentials removed, so a presigned signature never reaches a log.

Trust boundary
--------------
The URLs handed to `fetch()` come from queued jobs, and anyone who can
enqueue a job chooses them. So:

  - The LVS admin token is attached only to requests whose origin
    (scheme + host + port, exact match) is in the configured allowlist
    (LVS_TOKEN_ORIGINS, default: the origin of LVS_BASE_URL). Token-bearing
    requests never follow redirects automatically; a redirect is followed by
    hand only when its target origin is also allowlisted, otherwise the fetch
    fails. Requests to any other origin go out with no Authorization header.
  - file:// URLs and bare keys resolve (symlinks included) to a path that
    must sit inside the recording directory.
  - s3:// URLs must name an allowlisted bucket (S3_ALLOWED_BUCKETS, default:
    S3_BUCKET).
  - put() refuses keys that resolve outside the recording directory.
"""

from __future__ import annotations

import os
import urllib.parse
from typing import Any, Iterable

import httpx


# Enough for an LVS pod hand-off or two; a chain longer than this is a loop
# or someone probing.
MAX_TOKEN_REDIRECTS = 5

_DEFAULT_PORTS = {"http": 80, "https": 443}


# Streamed copy chunk size.
CHUNK_BYTES = 1024 * 1024

# Client errors a retry can fix: auth misconfiguration, timeouts, throttling.
_TRANSIENT_4XX = frozenset({401, 403, 408, 425, 429})


class StorageError(Exception):
    def __init__(self, message: str, *, permanent: bool = False, reason: str = "storage_unavailable") -> None:
        super().__init__(message)
        self.permanent = permanent
        self.reason = reason


def _refused(message: str) -> StorageError:
    return StorageError(message, permanent=True, reason="source_refused")


def _missing(message: str) -> StorageError:
    return StorageError(message, permanent=True, reason="source_missing")


def _too_large(what: str, max_bytes: int) -> StorageError:
    return StorageError(
        f"{what} exceeds the {max_bytes}-byte download cap",
        permanent=True,
        reason="media_too_large",
    )


def redact_url(url: str) -> str:
    """URL without userinfo, query string or fragment — safe to log."""
    try:
        parts = urllib.parse.urlsplit(url)
    except ValueError:
        return "<unparseable url>"
    host = parts.hostname or ""
    if parts.port:
        host = f"{host}:{parts.port}"
    return urllib.parse.urlunsplit((parts.scheme, host, parts.path, "", ""))


def _status_error(what: str, status: int) -> StorageError:
    if status in (404, 410):
        return _missing(f"{what} → {status}")
    if 400 <= status < 500 and status not in _TRANSIENT_4XX:
        return StorageError(f"{what} → {status}", permanent=True, reason="source_rejected")
    return StorageError(f"{what} → {status}")


def _copy_capped(chunks: Iterable[bytes], dest_path: str, max_bytes: int, what: str) -> int:
    written = 0
    with open(dest_path, "wb") as out:
        for chunk in chunks:
            if not chunk:
                continue
            written += len(chunk)
            if written > max_bytes:
                raise _too_large(what, max_bytes)
            out.write(chunk)
    return written


def _check_declared_length(r: httpx.Response, max_bytes: int, what: str) -> None:
    declared = r.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > max_bytes:
        raise _too_large(what, max_bytes)


def _stream_http(
    client: httpx.Client,
    url: str,
    token: str,
    token_origins: frozenset[str],
    dest_path: str,
    max_bytes: int,
    *,
    follow_untrusted_redirects: bool,
) -> int:
    what = f"http fetch {redact_url(url)}"
    try:
        r = _http_fetch(
            client,
            url,
            token,
            token_origins,
            follow_untrusted_redirects=follow_untrusted_redirects,
        )
        try:
            if r.status_code != 200:
                raise _status_error(what, r.status_code)
            _check_declared_length(r, max_bytes, what)
            return _copy_capped(r.iter_bytes(CHUNK_BYTES), dest_path, max_bytes, what)
        finally:
            r.close()
    except httpx.HTTPError as e:
        # `from None`: httpx exception text can echo the full request URL.
        raise StorageError(f"{what} failed: {type(e).__name__}") from None


def origin_of(url: str) -> str | None:
    """`scheme://host:port` for an http(s) URL, lower-cased with the default
    port made explicit, or None when the URL is not http(s) or has no host.

    Parsed with httpx — the same parser that sends the request — so the
    origin compared here is the one the request actually goes to."""
    try:
        parsed = httpx.URL(url)
    except Exception:  # noqa: BLE001 — any parse failure means "not an origin"
        return None
    scheme = parsed.scheme.lower()
    if scheme not in _DEFAULT_PORTS or not parsed.host:
        return None
    port = parsed.port or _DEFAULT_PORTS[scheme]
    return f"{scheme}://{parsed.host.lower()}:{port}"


def _normalise_origins(origins: Iterable[str]) -> frozenset[str]:
    out = set()
    for raw in origins:
        o = origin_of(raw)
        if o is None:
            raise StorageError(f"not an http(s) origin: {raw!r}")
        out.add(o)
    return frozenset(out)


def _http_fetch(
    client: httpx.Client,
    url: str,
    token: str,
    token_origins: frozenset[str],
    *,
    follow_untrusted_redirects: bool,
) -> httpx.Response:
    """GET `url`, attaching the bearer token only for allowlisted origins.

    Token-bearing requests follow redirects by hand and only within the
    allowlist, so the Authorization header can never be replayed to another
    origin. Requests that carry no token behave as before for each backend.

    The response is returned unread (streaming); the caller closes it."""
    if not token or origin_of(url) not in token_origins:
        return client.send(
            client.build_request("GET", url),
            stream=True,
            follow_redirects=follow_untrusted_redirects,
        )

    headers = {"Authorization": f"Bearer {token}"}
    current = httpx.URL(url)
    for _ in range(MAX_TOKEN_REDIRECTS + 1):
        r = client.send(
            client.build_request("GET", current, headers=headers),
            stream=True,
            follow_redirects=False,
        )
        if not r.is_redirect:
            return r
        r.close()
        target = current.join(r.headers["location"])
        if origin_of(str(target)) not in token_origins:
            raise _refused(
                f"refusing token-bearing redirect from {redact_url(str(current))} to "
                f"non-allowlisted origin {origin_of(str(target))}"
            )
        current = target
    raise _refused(f"too many redirects fetching {redact_url(url)}")


def _s3_error(what: str, e: Exception) -> StorageError:
    """Classify a boto3 failure. NoSuchKey/404 is permanent; everything
    else (throttling, 5xx, connection errors, AccessDenied while IAM is
    being fixed) is transient."""
    error = (getattr(e, "response", None) or {}).get("Error") or {}
    code = str(error.get("Code") or "")
    if code in ("NoSuchKey", "404", "NotFound"):
        return _missing(f"{what}: {code}")
    if code in ("NoSuchBucket", "InvalidBucketName", "InvalidObjectState"):
        return StorageError(f"{what}: {code}", permanent=True, reason="source_rejected")
    return StorageError(f"{what}: {code or type(e).__name__}")


def _contained(path: str, root_real: str) -> str | None:
    """Fully resolved `path` when it lies inside `root_real`, else None."""
    real = os.path.realpath(path)
    try:
        if os.path.commonpath([root_real, real]) == root_real:
            return real
    except ValueError:  # different drives / mixed abs+rel — never contained
        pass
    return None


class LocalBackend:
    """Hostpath read+write. mp4 fetch goes through LVS HTTP because the
    worker container can mount the recording dir but doesn't know the
    LVS-internal naming convention — far safer to let LVS resolve the
    URL → file path mapping."""

    def __init__(
        self,
        recording_dir: str,
        lvs_base_url: str,
        lvs_admin_token: str,
        token_origins: Iterable[str] | None = None,
    ) -> None:
        self._dir = recording_dir.rstrip("/") or "/"
        self._lvs_base = lvs_base_url.rstrip("/")
        self._lvs_token = lvs_admin_token
        # None → derive from LVS_BASE_URL (the only LVS the worker is told
        # about). An explicit list, even empty, replaces that default.
        if token_origins is None:
            token_origins = [lvs_base_url] if origin_of(lvs_base_url) else []
        self._token_origins = _normalise_origins(token_origins)
        self._http = httpx.Client(timeout=60.0)

    def _root(self) -> str:
        return os.path.realpath(self._dir)

    def fetch(self, url_or_key: str, dest_path: str, max_bytes: int) -> int:
        # Absolute URL → HTTP fetch (LVS segments endpoint). The track
        # URLs in `tracks[]` are either:
        #   - http://<host>:<port>/api/channels/<arn>/recordings/<id>/segments/<file>
        #     (when the recording is being served via LVS's segments route)
        #   - file:///recordings/<arnSafe>/<id>/peer_leg-NNN.mp4
        #     (legacy local-mode passthrough, rare)
        if url_or_key.startswith(("http://", "https://")):
            return _stream_http(
                self._http,
                url_or_key,
                self._lvs_token,
                self._token_origins,
                dest_path,
                max_bytes,
                follow_untrusted_redirects=False,
            )
        if url_or_key.startswith("file://"):
            path = urllib.parse.urlparse(url_or_key).path
            return self._fetch_file(path, dest_path, max_bytes)
        # Bare key — relative to recording_dir
        return self._fetch_file(os.path.join(self._dir, url_or_key), dest_path, max_bytes)

    def _resolve_input(self, path: str) -> str:
        root = self._root()
        resolved = _contained(path, root)
        if resolved is None or not os.path.isfile(resolved):
            # LVS stamps track URLs as HOST-absolute file:// paths (the
            # SFU is a host process). Inside the pod the same directory
            # is hostPath-mounted at recording_dir, so remap by joining
            # the trailing <arnSafe>/<recordingId>/<file> onto our dir.
            # The joined path is held to the same containment check, so a
            # short path like /etc/hosts cannot re-surface as itself.
            parts = [p for p in path.split("/") if p]
            if len(parts) >= 3:
                candidate = _contained(os.path.join(root, *parts[-3:]), root)
                if candidate is not None and os.path.isfile(candidate):
                    resolved = candidate
        if resolved is None:
            raise _refused(f"local read outside recording dir: {path}")
        if not os.path.isfile(resolved):
            raise _missing(f"local read miss: {path}")
        return resolved

    def _fetch_file(self, path: str, dest_path: str, max_bytes: int) -> int:
        resolved = self._resolve_input(path)
        what = f"local file {path}"
        try:
            if os.path.getsize(resolved) > max_bytes:
                raise _too_large(what, max_bytes)
            with open(resolved, "rb") as src:
                return _copy_capped(iter(lambda: src.read(CHUNK_BYTES), b""), dest_path, max_bytes, what)
        except OSError as e:
            raise StorageError(f"{what}: {e.strerror or type(e).__name__}") from None

    def _own_path(self, key: str) -> str:
        abs_path = os.path.join(self._dir, key)
        # Resolve the parent (the file itself may not exist yet) and require
        # it to stay under the recording dir.
        parent = _contained(os.path.dirname(abs_path), self._root())
        if parent is None or os.path.basename(abs_path) in ("", ".", ".."):
            raise _refused(f"local path outside recording dir: {key}")
        return abs_path

    def read(self, key: str) -> bytes | None:
        """Small object the worker itself wrote, or None when absent."""
        abs_path = self._own_path(key)
        try:
            with open(abs_path, "rb") as f:
                return f.read()
        except FileNotFoundError:
            return None
        except OSError as e:
            raise StorageError(f"local read {key}: {e.strerror or type(e).__name__}") from None

    def put(self, key: str, body: bytes | str, content_type: str = "application/json") -> str:
        """Write to <recording_dir>/<key>. Returns the absolute file
        URL (useful for serving via LVS's segments endpoint later).

        Written to a sibling temp file and renamed, so a reader (or a
        restarted worker) never sees a half-written object."""
        abs_path = self._own_path(key)
        if isinstance(body, str):
            body = body.encode("utf-8")
        tmp_path = f"{abs_path}.tmp-{os.getpid()}"
        try:
            os.makedirs(os.path.dirname(abs_path), exist_ok=True)
            with open(tmp_path, "wb") as f:
                f.write(body)
            os.replace(tmp_path, abs_path)
        except OSError as e:
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
            raise StorageError(f"local write {key}: {e.strerror or type(e).__name__}") from None
        return f"file://{abs_path}"

    def close(self) -> None:
        self._http.close()


class S3Backend:
    """boto3-backed put + httpx-backed fetch (works for both S3 URLs
    and presigned URLs in the same code path)."""

    def __init__(
        self,
        bucket: str,
        region: str,
        endpoint: str | None,
        prefix: str,
        lvs_admin_token: str,
        token_origins: Iterable[str] | None = None,
        allowed_buckets: Iterable[str] | None = None,
        s3_client: Any | None = None,
    ) -> None:
        self._bucket = bucket
        self._prefix = prefix.strip("/")
        self._lvs_token = lvs_admin_token
        self._token_origins = _normalise_origins(token_origins or [])
        self._allowed_buckets = frozenset(
            b for b in (allowed_buckets if allowed_buckets is not None else [bucket]) if b
        )
        self._http = httpx.Client(timeout=60.0)
        if s3_client is None:
            import boto3  # lazy import — only paid when destination=s3

            s3_client = boto3.client(
                "s3",
                region_name=region,
                endpoint_url=endpoint,
            )
        self._s3 = s3_client

    def fetch(self, url_or_key: str, dest_path: str, max_bytes: int) -> int:
        if url_or_key.startswith(("http://", "https://")):
            # Presigned and S3-endpoint URLs need no token and may redirect;
            # only allowlisted LVS origins get the bearer.
            return _stream_http(
                self._http,
                url_or_key,
                self._lvs_token,
                self._token_origins,
                dest_path,
                max_bytes,
                follow_untrusted_redirects=True,
            )
        if url_or_key.startswith("s3://"):
            without_scheme = url_or_key[5:]
            bucket, _, key = without_scheme.partition("/")
            if bucket not in self._allowed_buckets:
                raise _refused(f"s3 bucket not allowed: {bucket!r}")
        else:
            bucket, key = self._bucket, url_or_key
        what = f"s3://{bucket}/{key}"
        try:
            obj = self._s3.get_object(Bucket=bucket, Key=key)
            length = obj.get("ContentLength")
            if isinstance(length, int) and length > max_bytes:
                obj["Body"].close()
                raise _too_large(what, max_bytes)
            body = obj["Body"]
            try:
                return _copy_capped(iter(lambda: body.read(CHUNK_BYTES), b""), dest_path, max_bytes, what)
            finally:
                body.close()
        except StorageError:
            raise
        except Exception as e:  # noqa: BLE001 — botocore errors are not importable without boto3
            raise _s3_error(what, e) from None

    def read(self, key: str) -> bytes | None:
        """Small object the worker itself wrote, or None when absent."""
        full_key = self._full_key(key)
        what = f"s3://{self._bucket}/{full_key}"
        try:
            obj = self._s3.get_object(Bucket=self._bucket, Key=full_key)
            return obj["Body"].read()
        except Exception as e:  # noqa: BLE001
            err = _s3_error(what, e)
            if err.reason == "source_missing":
                return None
            raise err from None

    def _full_key(self, key: str) -> str:
        return f"{self._prefix}/{key}" if self._prefix else key

    def put(self, key: str, body: bytes | str, content_type: str = "application/json") -> str:
        full_key = self._full_key(key)
        if isinstance(body, str):
            body = body.encode("utf-8")
        try:
            self._s3.put_object(
                Bucket=self._bucket,
                Key=full_key,
                Body=body,
                ContentType=content_type,
            )
        except Exception as e:  # noqa: BLE001
            raise StorageError(f"s3 put {full_key}: {type(e).__name__}") from None
        return f"s3://{self._bucket}/{full_key}"

    def close(self) -> None:
        self._http.close()


def build(cfg: Any) -> LocalBackend | S3Backend:
    if cfg.destination == "s3":
        if not cfg.s3_bucket:
            raise StorageError("RECORDING_DESTINATION=s3 but S3_BUCKET is unset")
        return S3Backend(
            bucket=cfg.s3_bucket,
            region=cfg.s3_region,
            endpoint=cfg.s3_endpoint,
            prefix=cfg.s3_prefix,
            lvs_admin_token=cfg.lvs_admin_token,
            token_origins=cfg.lvs_token_origins,
            allowed_buckets=cfg.s3_allowed_buckets,
        )
    return LocalBackend(
        recording_dir=cfg.recording_dir,
        lvs_base_url=cfg.lvs_base_url,
        lvs_admin_token=cfg.lvs_admin_token,
        token_origins=cfg.lvs_token_origins,
    )
