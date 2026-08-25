"""Tests for the OpenSuperWhisper engine — subprocess is mocked; the
assertions pin the invocation contract (full bundle path + `transcribe`
subcommand + `--json`) so a refactor can't silently regress to the
broken brew shim or the negative-timestamp plain-text mode.
"""

from __future__ import annotations

import json
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

# Make `from src...` work without installing the package.
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src import engine_osw  # noqa: E402
from src.engine_osw import EngineError, OpenSuperWhisperTranscriber  # noqa: E402


BUNDLE_BIN = "/Applications/OpenSuperWhisper.app/Contents/MacOS/opensuperwhisper"


@pytest.fixture()
def fake_bin(tmp_path, monkeypatch):
    """An executable placeholder so _ensure_loaded passes."""
    p = tmp_path / "opensuperwhisper"
    p.write_text("#!/bin/sh\n")
    p.chmod(0o755)
    return str(p)


def _completed(stdout: str, returncode: int = 0, stderr: str = "") -> SimpleNamespace:
    return SimpleNamespace(
        returncode=returncode,
        stdout=stdout.encode(),
        stderr=stderr.encode(),
    )


def test_default_bin_is_the_bundle_path():
    # The brew shim (/opt/homebrew/bin/opensuperwhisper) is broken —
    # bundle resources don't resolve. The default MUST be the bundle.
    assert OpenSuperWhisperTranscriber().engine_name == "opensuperwhisper"
    assert engine_osw.DEFAULT_BIN == BUNDLE_BIN


def test_transcribe_invokes_bundle_with_json_flag(fake_bin, monkeypatch):
    captured: dict = {}

    def fake_run(argv, **kwargs):
        captured["argv"] = argv
        return _completed(json.dumps({"file": "/x.wav", "text": " hello world "}))

    monkeypatch.setattr(subprocess, "run", fake_run)
    monkeypatch.setattr(engine_osw, "probe_duration_seconds", lambda _p: 12.5)

    t = OpenSuperWhisperTranscriber(bin_path=fake_bin)
    segments, meta = t.transcribe("/x.wav")

    assert captured["argv"] == [fake_bin, "transcribe", "/x.wav", "--json"]
    assert len(segments) == 1
    seg = segments[0]
    assert seg.text == "hello world"
    assert seg.start == 0.0
    assert seg.end == 12.5  # measured via ffprobe, not fabricated
    # No confidence fabrication — the engine doesn't report any.
    assert seg.no_speech_prob is None
    assert seg.avg_logprob is None
    assert meta["engine"] == "opensuperwhisper"
    assert meta["timestampGranularity"] == "leg"
    assert meta["duration"] == 12.5


def test_transcribe_tolerates_log_noise_before_json(fake_bin, monkeypatch):
    noisy = "ggml_metal_init: loaded\n" + json.dumps({"file": "f", "text": "ok"})
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _completed(noisy))
    monkeypatch.setattr(engine_osw, "probe_duration_seconds", lambda _p: None)

    segments, meta = OpenSuperWhisperTranscriber(bin_path=fake_bin).transcribe("/x.wav")
    assert segments[0].text == "ok"
    assert segments[0].end == 0.0  # duration probe failed → 0, not invented
    assert meta["duration"] is None


def test_empty_text_yields_no_segments(fake_bin, monkeypatch):
    monkeypatch.setattr(
        subprocess, "run",
        lambda *a, **k: _completed(json.dumps({"file": "f", "text": "  "})),
    )
    monkeypatch.setattr(engine_osw, "probe_duration_seconds", lambda _p: 3.0)
    segments, meta = OpenSuperWhisperTranscriber(bin_path=fake_bin).transcribe("/x.wav")
    assert segments == []
    assert meta["engine"] == "opensuperwhisper"


def test_nonzero_exit_retries_then_raises_engine_error(fake_bin, monkeypatch):
    calls = {"n": 0}

    def failing_run(*a, **k):
        calls["n"] += 1
        return _completed("", returncode=1, stderr="contextInitializationFailed")

    monkeypatch.setattr(subprocess, "run", failing_run)
    monkeypatch.setattr(engine_osw.time, "sleep", lambda _s: None)
    with pytest.raises(EngineError, match="contextInitializationFailed"):
        OpenSuperWhisperTranscriber(bin_path=fake_bin, retries=3).transcribe("/x.wav")
    assert calls["n"] == 3  # exhausted the retry ladder


def test_transient_failure_recovers_on_retry(fake_bin, monkeypatch):
    # Concurrent-invocation Metal contention: first load fails, second
    # succeeds. The worker-facing call must succeed transparently.
    calls = {"n": 0}

    def flaky_run(*a, **k):
        calls["n"] += 1
        if calls["n"] == 1:
            return _completed("", returncode=1, stderr="whisper_model_load failed")
        return _completed(json.dumps({"file": "f", "text": "recovered"}))

    monkeypatch.setattr(subprocess, "run", flaky_run)
    monkeypatch.setattr(engine_osw.time, "sleep", lambda _s: None)
    monkeypatch.setattr(engine_osw, "probe_duration_seconds", lambda _p: 1.0)
    segments, _meta = OpenSuperWhisperTranscriber(bin_path=fake_bin).transcribe("/x.wav")
    assert segments[0].text == "recovered"
    assert calls["n"] == 2


def test_no_json_output_raises_engine_error(fake_bin, monkeypatch):
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: _completed("not json at all"))
    with pytest.raises(EngineError, match="no JSON"):
        OpenSuperWhisperTranscriber(bin_path=fake_bin).transcribe("/x.wav")


def test_timeout_raises_engine_error(fake_bin, monkeypatch):
    def raise_timeout(argv, **kwargs):
        raise subprocess.TimeoutExpired(cmd=argv, timeout=1)

    monkeypatch.setattr(subprocess, "run", raise_timeout)
    with pytest.raises(EngineError, match="timed out"):
        OpenSuperWhisperTranscriber(bin_path=fake_bin, timeout_s=1).transcribe("/x.wav")


def test_missing_binary_fails_warmup(tmp_path):
    t = OpenSuperWhisperTranscriber(bin_path=str(tmp_path / "nope"))
    with pytest.raises(EngineError, match="bundle path"):
        t._ensure_loaded()
