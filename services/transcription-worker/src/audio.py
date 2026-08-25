"""ffmpeg helpers — demux audio from per-peer fMP4 files into the
PCM/WAV format faster-whisper consumes natively (16kHz mono).

ffmpeg is invoked via subprocess (no python-ffmpeg dependency — the
CLI surface is stable and the wrapper libraries add no value here).
stdin/stdout piping is used to avoid hitting the filesystem twice when
the input is in-memory bytes; the wav output goes to a temp file
because faster-whisper's `transcribe()` accepts a path.
"""

from __future__ import annotations

import os
import subprocess
import tempfile


class AudioError(Exception):
    pass


def extract_wav(mp4_bytes: bytes, sample_rate: int = 16000) -> str:
    """Demux + downsample to mono 16kHz WAV. Returns the temp file path;
    caller is responsible for unlinking.

    Why 16kHz mono: faster-whisper's internal resampling pipeline targets
    16kHz mono PCM. Feeding higher rates / stereo costs CPU on internal
    resampling for zero accuracy gain on the speech-specific model.
    """
    out = tempfile.NamedTemporaryFile(
        suffix=".wav",
        delete=False,
        dir=os.environ.get("TMPDIR", "/tmp"),
    )
    out.close()
    cmd = [
        "ffmpeg",
        "-hide_banner",
        "-loglevel", "error",
        # Read mp4 from stdin
        "-i", "pipe:0",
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
        out.name,
    ]
    try:
        proc = subprocess.run(
            cmd,
            input=mp4_bytes,
            capture_output=True,
            check=False,
        )
    except FileNotFoundError as e:
        raise AudioError("ffmpeg binary not found on PATH") from e
    if proc.returncode != 0:
        # ffmpeg's stderr is informative — surface the first 500 chars so
        # operator can diagnose corrupt-fmp4 vs codec-mismatch.
        msg = proc.stderr.decode(errors="replace")[:500]
        raise AudioError(f"ffmpeg exit {proc.returncode}: {msg}")
    # Sanity: a successful run should produce >= 44-byte WAV header.
    if not os.path.isfile(out.name) or os.path.getsize(out.name) < 44:
        raise AudioError("ffmpeg produced no audio output")
    return out.name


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


def probe_has_audio(mp4_bytes: bytes) -> bool:
    """Cheap pre-check — does the mp4 actually have an audio stream?
    Avoids burning a faster-whisper run on a screen-share leg (video
    only). Uses ffprobe's stream-count check.

    Returns False on any probe error — safer to skip than to crash
    the worker loop on a malformed input.
    """
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-hide_banner",
                "-loglevel", "error",
                "-select_streams", "a",
                "-show_entries", "stream=index",
                "-of", "csv=p=0",
                "pipe:0",
            ],
            input=mp4_bytes,
            capture_output=True,
            check=False,
            timeout=30,
        )
    except (FileNotFoundError, subprocess.TimeoutExpired):
        return False
    if proc.returncode != 0:
        return False
    return bool(proc.stdout.strip())
