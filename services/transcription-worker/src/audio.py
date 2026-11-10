"""ffmpeg helpers — demux audio from per-peer fMP4 files into the
PCM/WAV format faster-whisper consumes natively (16kHz mono).

ffmpeg is invoked via subprocess (no python-ffmpeg dependency — the
CLI surface is stable and the wrapper libraries add no value here).
Inputs are files on disk (the storage layer streams each leg to a temp
file), and every ffmpeg/ffprobe call has a timeout: a pathological input
must not hang the worker while it holds a queue lease.
"""

from __future__ import annotations

import json
import os
import subprocess
import tempfile
from dataclasses import dataclass

# ffprobe only reads container headers; anything slower than this is a
# stuck process, not a big file.
PROBE_TIMEOUT_S = 60


class AudioError(Exception):
    def __init__(self, message: str, *, permanent: bool = False, reason: str = "audio_error") -> None:
        super().__init__(message)
        self.permanent = permanent
        self.reason = reason


@dataclass(frozen=True)
class MediaInfo:
    has_audio: bool
    # Container duration in seconds; None when the container does not say.
    duration_s: float | None


def ffmpeg_timeout(
    duration_s: float | None,
    *,
    per_media_second: float,
    min_s: float,
    max_s: float,
) -> float:
    """Timeout proportional to media length, clamped to [min_s, max_s]. An
    unknown duration gets the ceiling."""
    if duration_s is None or duration_s <= 0:
        return max_s
    return min(max(duration_s * per_media_second, min_s), max_s)


def probe_media(path: str) -> MediaInfo:
    """One ffprobe pass: does the file have an audio stream, and how long is
    it? A file ffprobe cannot parse raises a permanent AudioError
    ("unreadable_media"); a missing binary or a stuck probe is transient."""
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-hide_banner",
                "-loglevel", "error",
                "-show_entries", "format=duration:stream=codec_type",
                "-of", "json",
                path,
            ],
            capture_output=True,
            check=False,
            timeout=PROBE_TIMEOUT_S,
        )
    except FileNotFoundError as e:
        raise AudioError("ffprobe binary not found on PATH", reason="ffmpeg_unavailable") from e
    except subprocess.TimeoutExpired:
        raise AudioError(
            f"ffprobe timed out after {PROBE_TIMEOUT_S}s", reason="ffmpeg_timeout"
        ) from None
    if proc.returncode != 0:
        msg = proc.stderr.decode(errors="replace")[:300]
        raise AudioError(
            f"ffprobe exit {proc.returncode}: {msg}", permanent=True, reason="unreadable_media"
        )
    try:
        info = json.loads(proc.stdout.decode(errors="replace") or "{}")
    except json.JSONDecodeError:
        raise AudioError(
            "ffprobe produced unparseable output", permanent=True, reason="unreadable_media"
        ) from None
    streams = info.get("streams") or []
    has_audio = any(s.get("codec_type") == "audio" for s in streams if isinstance(s, dict))
    raw_duration = (info.get("format") or {}).get("duration")
    try:
        duration = float(raw_duration) if raw_duration is not None else None
    except (TypeError, ValueError):
        duration = None
    return MediaInfo(has_audio=has_audio, duration_s=duration)


def extract_wav(
    input_path: str,
    *,
    timeout_s: float,
    sample_rate: int = 16000,
    out_dir: str | None = None,
) -> str:
    """Demux + downsample to mono 16kHz WAV. Returns the temp file path;
    caller is responsible for unlinking (or for removing `out_dir`).

    Why 16kHz mono: faster-whisper's internal resampling pipeline targets
    16kHz mono PCM. Feeding higher rates / stereo costs CPU on internal
    resampling for zero accuracy gain on the speech-specific model.

    A decode failure is permanent ("unsupported_media"); a timeout or a
    missing binary is transient.
    """
    fd, out_path = tempfile.mkstemp(suffix=".wav", dir=out_dir)
    os.close(fd)
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel", "error",
        "-nostdin",
        "-i", input_path,
        # Audio-only: drop video stream entirely
        "-vn",
        # PCM little-endian 16-bit
        "-acodec", "pcm_s16le",
        # Mono
        "-ac", "1",
        # 16 kHz
        "-ar", str(sample_rate),
        # Overwrite (we own the temp path)
        "-y",
        out_path,
    ]
    try:
        try:
            proc = subprocess.run(cmd, capture_output=True, check=False, timeout=timeout_s)
        except FileNotFoundError as e:
            raise AudioError("ffmpeg binary not found on PATH", reason="ffmpeg_unavailable") from e
        except subprocess.TimeoutExpired:
            # subprocess.run kills the child before raising.
            raise AudioError(
                f"ffmpeg timed out after {timeout_s:.0f}s", reason="ffmpeg_timeout"
            ) from None
        if proc.returncode != 0:
            # ffmpeg's stderr is informative — surface the first 500 chars so
            # operator can diagnose corrupt-fmp4 vs codec-mismatch.
            msg = proc.stderr.decode(errors="replace")[:500]
            raise AudioError(
                f"ffmpeg exit {proc.returncode}: {msg}", permanent=True, reason="unsupported_media"
            )
        # Sanity: a successful run should produce >= 44-byte WAV header.
        if not os.path.isfile(out_path) or os.path.getsize(out_path) < 44:
            raise AudioError(
                "ffmpeg produced no audio output", permanent=True, reason="unsupported_media"
            )
    except BaseException:
        try:
            os.unlink(out_path)
        except OSError:
            pass
        raise
    return out_path


def probe_duration_seconds(path: str) -> float | None:
    """Measured media duration of a file on disk via ffprobe. Used by the
    opensuperwhisper engine to bound its single per-leg segment with a
    REAL measurement (that engine emits no timestamps of its own, and we
    don't fabricate them). Returns None on any probe failure."""
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-hide_banner",
                "-loglevel", "error",
                "-show_entries", "format=duration",
                "-of", "csv=p=0",
                path,
            ],
            capture_output=True,
            check=False,
            timeout=30,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return None
    if proc.returncode != 0:
        return None
    raw = proc.stdout.decode(errors="replace").strip()
    try:
        return float(raw)
    except ValueError:
        return None
