"""Blob storage abstraction — mirrors the pluggable StorageBackend
pattern LVS uses (src/storage/index.js). Two implementations:

  - LocalBackend  : hostPath read+write, used when RECORDING_DESTINATION=local.
                    The recording_dir is the same directory LVS writes its
                    fMP4 files to; we both read per-peer mp4s from it (via
                    LVS's segments HTTP endpoint OR direct file path) and
                    write transcript.json alongside.

  - S3Backend     : S3-compatible (AWS S3, R2, MinIO). Used in prod.

Both expose the same surface:

  fetch(url_or_key) -> bytes
  put(key, body, content_type) -> str   # returns the URL/key consumers should
                                          serve from

We deliberately keep the surface narrow because the worker only does
two things: fetch input mp4s and write transcript JSON. No listing,
no signed-URL generation, no multipart.
"""

from __future__ import annotations

import io
import os
import urllib.parse
from typing import Any

import httpx


class StorageError(Exception):
    pass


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
    ) -> None:
        self._dir = recording_dir.rstrip("/")
        self._lvs_base = lvs_base_url.rstrip("/")
        self._lvs_token = lvs_admin_token
        self._http = httpx.Client(timeout=60.0)

    def fetch(self, url_or_key: str) -> bytes:
        # Absolute URL → HTTP fetch (LVS segments endpoint). The track
        # URLs in `tracks[]` are either:
        #   - http://<host>:<port>/api/channels/<arn>/recordings/<id>/segments/<file>
        #     (when the recording is being served via LVS's segments route)
        #   - file:///recordings/<arnSafe>/<id>/peer_leg-NNN.mp4
        #     (legacy local-mode passthrough, rare)
        if url_or_key.startswith(("http://", "https://")):
            return self._fetch_http(url_or_key)
        if url_or_key.startswith("file://"):
            path = urllib.parse.urlparse(url_or_key).path
            return self._fetch_file(path)
        # Bare key — assume relative to recording_dir
        return self._fetch_file(os.path.join(self._dir, url_or_key))

    def _fetch_http(self, url: str) -> bytes:
        headers = {}
        if self._lvs_token:
            headers["Authorization"] = f"Bearer {self._lvs_token}"
        r = self._http.get(url, headers=headers)
        if r.status_code != 200:
            raise StorageError(
                f"LVS fetch {url} → {r.status_code}: {r.text[:200]}"
            )
        return r.content

    def _fetch_file(self, path: str) -> bytes:
        if not os.path.isfile(path):
            # LVS stamps track URLs as HOST-absolute file:// paths (the
            # SFU is a host process). Inside the pod the same directory
            # is hostPath-mounted at recording_dir, so remap by joining
            # the trailing <arnSafe>/<recordingId>/<file> onto our dir.
            tail = "/".join(path.rstrip("/").split("/")[-3:])
            candidate = os.path.join(self._dir, tail)
            if os.path.isfile(candidate):
                path = candidate
        if not os.path.isfile(path):
            raise StorageError(f"local read miss: {path}")
        with open(path, "rb") as f:
            return f.read()

    def put(self, key: str, body: bytes | str, content_type: str = "application/json") -> str:
        """Write to <recording_dir>/<key>. Returns the absolute file
        URL (useful for serving via LVS's segments endpoint later)."""
        abs_path = os.path.join(self._dir, key)
        os.makedirs(os.path.dirname(abs_path), exist_ok=True)
        if isinstance(body, str):
            body = body.encode("utf-8")
        with open(abs_path, "wb") as f:
            f.write(body)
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
    ) -> None:
        import boto3  # lazy import — only paid when destination=s3

        self._bucket = bucket
        self._prefix = prefix.strip("/")
        self._lvs_token = lvs_admin_token
        self._http = httpx.Client(timeout=60.0)
        self._s3 = boto3.client(
            "s3",
            region_name=region,
            endpoint_url=endpoint,
        )

    def fetch(self, url_or_key: str) -> bytes:
        if url_or_key.startswith(("http://", "https://")):
            headers = {}
            if self._lvs_token and "lvs" in url_or_key.lower():
                headers["Authorization"] = f"Bearer {self._lvs_token}"
            r = self._http.get(url_or_key, headers=headers, follow_redirects=True)
            if r.status_code != 200:
                raise StorageError(
                    f"http fetch {url_or_key} → {r.status_code}"
                )
            return r.content
        if url_or_key.startswith("s3://"):
            without_scheme = url_or_key[5:]
            bucket, _, key = without_scheme.partition("/")
            obj = self._s3.get_object(Bucket=bucket, Key=key)
            return obj["Body"].read()
        # Bare key
        obj = self._s3.get_object(Bucket=self._bucket, Key=url_or_key)
        return obj["Body"].read()

    def put(self, key: str, body: bytes | str, content_type: str = "application/json") -> str:
        full_key = f"{self._prefix}/{key}" if self._prefix else key
        if isinstance(body, str):
            body = body.encode("utf-8")
        self._s3.put_object(
            Bucket=self._bucket,
            Key=full_key,
            Body=body,
            ContentType=content_type,
        )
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
        )
    return LocalBackend(
        recording_dir=cfg.recording_dir,
        lvs_base_url=cfg.lvs_base_url,
        lvs_admin_token=cfg.lvs_admin_token,
    )
