"""In-memory stand-ins for the worker's collaborators: queue, storage,
ASR engine and the ffmpeg/ffprobe helpers. Nothing here touches a real
service, binary or model."""

from __future__ import annotations

import json
import os
from typing import Any, Callable

from src import worker
from src.audio import MediaInfo
from src.mq_client import Message, MQError
from src.transcribe import Segment

VALID_ID = "2026-08-23T20-14-20-466Z-ca6a924e"
ARN = "arn:local:ivs:channel/abc"
ARN_SAFE = "arn_local_ivs_channel_abc"
TRANSCRIPT_KEY = f"{ARN_SAFE}/{VALID_ID}/transcript.json"
RECORD_KEY = f"{ARN_SAFE}/{VALID_ID}/transcript.job.json"


class FakeStorage:
    def __init__(self, inputs: dict[str, bytes | Exception] | None = None) -> None:
        self.inputs = dict(inputs or {})
        self.objects: dict[str, bytes] = {}
        self.fetched: list[str] = []
        self.fetch_dests: list[str] = []
        self.puts: list[str] = []
        self.put_errors: dict[str, Exception] = {}

    def fetch(self, url: str, dest_path: str, max_bytes: int) -> int:
        self.fetched.append(url)
        self.fetch_dests.append(dest_path)
        data = self.inputs.get(url, b"media")
        if isinstance(data, Exception):
            raise data
        with open(dest_path, "wb") as f:
            f.write(data)
        return len(data)

    def read(self, key: str) -> bytes | None:
        return self.objects.get(key)

    def put(self, key: str, body: Any, content_type: str = "application/json") -> str:
        if key in self.put_errors:
            raise self.put_errors[key]
        self.puts.append(key)
        self.objects[key] = body.encode() if isinstance(body, str) else body
        return f"file:///recordings/{key}"

    def record(self) -> dict[str, Any] | None:
        raw = self.objects.get(RECORD_KEY)
        return json.loads(raw) if raw is not None else None


class FakeMQ:
    def __init__(self, *, rotate: bool = False) -> None:
        self.deleted: list[str] = []
        self.sent: list[dict[str, Any]] = []
        self.visibility: list[tuple[str, int]] = []
        self.rotate = rotate
        self.visibility_error: Exception | None = None
        self.send_error: dict[str, Exception] = {}
        self._n = 0

    def delete(self, queue: str, receipt: str) -> None:
        self.deleted.append(receipt)

    def send(self, queue: str, body: Any, message_group_id: str | None = None, attributes: dict[str, str] | None = None) -> str:
        if queue in self.send_error:
            raise self.send_error[queue]
        self.sent.append({"queue": queue, "body": body, "attributes": attributes or {}})
        return f"sent-{len(self.sent)}"

    def change_visibility(self, queue: str, receipt: str, seconds: int) -> str:
        self.visibility.append((receipt, seconds))
        if self.visibility_error is not None:
            raise self.visibility_error
        if self.rotate:
            self._n += 1
            return f"{receipt.split('~')[0]}~{self._n}"
        return receipt

    def sent_to(self, queue: str) -> list[dict[str, Any]]:
        return [s for s in self.sent if s["queue"] == queue]


class FakeTranscriber:
    engine_name = "test"

    def __init__(self, fail_with: Exception | None = None, on_call: Callable[[str], None] | None = None) -> None:
        self.calls: list[str] = []
        self.fail_with = fail_with
        self.on_call = on_call

    def transcribe(self, wav_path: str):
        self.calls.append(wav_path)
        if self.on_call:
            self.on_call(wav_path)
        if self.fail_with:
            raise self.fail_with
        return [Segment(start=0.0, end=1.0, text="hello", no_speech_prob=0.1, avg_logprob=-0.2)], {
            "language": "en",
            "duration": 1.0,
        }


def track(n: int = 1, **overrides: Any) -> dict[str, Any]:
    t = {
        "legId": f"leg-{n:03d}",
        "participantId": f"p{n}",
        "url": f"file:///r/{ARN_SAFE}/{VALID_ID}/peer_leg-{n:03d}.mp4",
        "kind": "audio",
        "startedAtMs": 1000 * n,
    }
    t.update(overrides)
    return t


def job(**overrides: Any) -> dict[str, Any]:
    body = {
        "recordingId": VALID_ID,
        "callId": "call-1",
        "channelArn": ARN,
        "tracks": [track(1)],
    }
    body.update(overrides)
    return body


def message(body: dict[str, Any] | None = None, *, receive_count: int = 1, raw: str | None = None) -> Message:
    body = job() if body is None else body
    return Message(
        message_id="m1",
        receipt_handle="rh-1",
        body=body,
        receive_count=receive_count,
        raw_body=raw if raw is not None else json.dumps(body),
    )


def install_media(monkeypatch, *, info: MediaInfo | Callable[[str], MediaInfo] | None = None, extract_error: Exception | None = None) -> dict[str, Any]:
    """Replace ffprobe/ffmpeg in the worker. Returns a dict that records
    the timeouts ffmpeg was given and the WAV paths it produced."""
    seen: dict[str, Any] = {"timeouts": [], "wavs": [], "probed": []}

    def probe(path: str) -> MediaInfo:
        seen["probed"].append(path)
        if callable(info):
            return info(path)
        return info or MediaInfo(has_audio=True, duration_s=60.0)

    def extract(path: str, *, timeout_s: float, out_dir: str | None = None, sample_rate: int = 16000) -> str:
        seen["timeouts"].append(timeout_s)
        if extract_error is not None:
            raise extract_error
        wav = os.path.join(out_dir or os.path.dirname(path), f"{os.path.basename(path)}.wav")
        with open(wav, "wb") as f:
            f.write(b"RIFF" + b"\0" * 40)
        seen["wavs"].append(wav)
        return wav

    monkeypatch.setattr(worker, "probe_media", probe)
    monkeypatch.setattr(worker, "extract_wav", extract)
    return seen


def lost_receipt_error() -> MQError:
    return MQError(404, "InvalidReceiptHandle", "Invalid receipt handle")
