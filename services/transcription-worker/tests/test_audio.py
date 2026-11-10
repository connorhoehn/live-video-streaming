"""ffmpeg/ffprobe wrappers: file input, bounded run time, failure classes.
subprocess.run is replaced; no binary is executed."""

from __future__ import annotations

import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import audio  # noqa: E402
from src.audio import AudioError, MediaInfo, extract_wav, ffmpeg_timeout, probe_media  # noqa: E402


def _fake_run(monkeypatch, *, returncode=0, stdout=b"", stderr=b"", raises=None, write_wav=True):
    calls = []

    def run(cmd, **kwargs):
        calls.append((cmd, kwargs))
        if raises is not None:
            raise raises
        if write_wav and cmd[0] == "ffmpeg":
            with open(cmd[-1], "wb") as f:
                f.write(b"RIFF" + b"\0" * 60)
        return SimpleNamespace(returncode=returncode, stdout=stdout, stderr=stderr)

    monkeypatch.setattr(audio.subprocess, "run", run)
    return calls


def test_extract_reads_the_file_and_is_bounded(monkeypatch, tmp_path):
    calls = _fake_run(monkeypatch)
    src = tmp_path / "leg.media"
    src.write_bytes(b"mp4")
    wav = extract_wav(str(src), timeout_s=42, out_dir=str(tmp_path))
    cmd, kwargs = calls[0]
    assert cmd[cmd.index("-i") + 1] == str(src)
    assert kwargs["timeout"] == 42
    assert "input" not in kwargs  # nothing piped through memory
    assert os.path.dirname(wav) == str(tmp_path)


def test_extract_timeout_is_transient_and_cleans_up(monkeypatch, tmp_path):
    _fake_run(monkeypatch, raises=subprocess.TimeoutExpired("ffmpeg", 5))
    with pytest.raises(AudioError) as info:
        extract_wav(str(tmp_path / "leg"), timeout_s=5, out_dir=str(tmp_path))
    assert (info.value.permanent, info.value.reason) == (False, "ffmpeg_timeout")
    assert os.listdir(tmp_path) == []


def test_extract_decode_failure_is_permanent_and_cleans_up(monkeypatch, tmp_path):
    _fake_run(monkeypatch, returncode=1, stderr=b"Invalid data found", write_wav=False)
    with pytest.raises(AudioError) as info:
        extract_wav(str(tmp_path / "leg"), timeout_s=5, out_dir=str(tmp_path))
    assert (info.value.permanent, info.value.reason) == (True, "unsupported_media")
    assert os.listdir(tmp_path) == []


def test_extract_missing_binary_is_transient(monkeypatch, tmp_path):
    _fake_run(monkeypatch, raises=FileNotFoundError("ffmpeg"))
    with pytest.raises(AudioError) as info:
        extract_wav(str(tmp_path / "leg"), timeout_s=5, out_dir=str(tmp_path))
    assert info.value.permanent is False


def test_probe_reports_audio_and_duration(monkeypatch, tmp_path):
    out = json.dumps({"streams": [{"codec_type": "video"}, {"codec_type": "audio"}], "format": {"duration": "61.5"}})
    calls = _fake_run(monkeypatch, stdout=out.encode())
    assert probe_media(str(tmp_path / "leg")) == MediaInfo(has_audio=True, duration_s=61.5)
    assert calls[0][1]["timeout"] == audio.PROBE_TIMEOUT_S


def test_probe_video_only(monkeypatch, tmp_path):
    _fake_run(monkeypatch, stdout=json.dumps({"streams": [{"codec_type": "video"}], "format": {}}).encode())
    assert probe_media(str(tmp_path / "leg")) == MediaInfo(has_audio=False, duration_s=None)


def test_probe_unparseable_media_is_permanent(monkeypatch, tmp_path):
    _fake_run(monkeypatch, returncode=1, stderr=b"moov atom not found")
    with pytest.raises(AudioError) as info:
        probe_media(str(tmp_path / "leg"))
    assert (info.value.permanent, info.value.reason) == (True, "unreadable_media")


def test_probe_timeout_is_transient(monkeypatch, tmp_path):
    _fake_run(monkeypatch, raises=subprocess.TimeoutExpired("ffprobe", 60))
    with pytest.raises(AudioError) as info:
        probe_media(str(tmp_path / "leg"))
    assert info.value.permanent is False


@pytest.mark.parametrize(
    "duration, expected",
    [(1000.0, 250.0), (1.0, 60.0), (10**6, 3600.0), (None, 3600.0), (0.0, 3600.0)],
)
def test_ffmpeg_timeout_clamps(duration, expected):
    assert ffmpeg_timeout(duration, per_media_second=0.25, min_s=60, max_s=3600) == expected
