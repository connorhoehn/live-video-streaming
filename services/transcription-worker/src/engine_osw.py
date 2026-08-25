"""OpenSuperWhisper engine — shells out to the operator's macOS
OpenSuperWhisper.app (Metal-accelerated whisper.cpp, ggml-large-v3-turbo).

This engine is HOST-ONLY: the binary is a macOS app-bundle executable
and can never run inside the k8s worker pod. It exists for the dev-host
worker instance (Tilt `transcription-worker-host` local_resource) where
it transcribes a leg in ~18s vs minutes for CPU faster-whisper.

Invocation contract (hard-won — do not "simplify"):
  <bundle>/Contents/MacOS/opensuperwhisper transcribe <file> --json
    → {"file": "<path>", "text": "<transcript>"}
  - MUST be the full bundle path. The brew shim at
    /opt/homebrew/bin/opensuperwhisper copies the bare binary out of the
    bundle and dies instantly with contextInitializationFailed.
  - `--json` is mandatory: the plain-text mode prints segment timestamps
    that can be NEGATIVE (fork quirk, e.g. "00:-15:-17.-300"); the JSON
    mode returns clean text only.
  - Engine/model selection lives in the `defaults` domain
    fr.my-monkey.opensuperwhisper (selectedEngine=whisper,
    selectedModelPath → ggml-large-v3-turbo.bin).

Output shape: the binary yields TEXT ONLY — no per-segment timestamps
and no confidence scores. We therefore return exactly one Segment per
leg spanning [0, measured-duration] (duration probed via ffprobe — a
real measurement, not a fabricated alignment) with None confidence
fields, and tag the meta with timestampGranularity="leg" so merge()
and downstream consumers know the timeline is per-leg coarse.
"""

from __future__ import annotations

import json
import os
import subprocess
import time
from typing import Any

from .audio import probe_duration_seconds
from .transcribe import Segment


DEFAULT_BIN = "/Applications/OpenSuperWhisper.app/Contents/MacOS/opensuperwhisper"


class EngineError(Exception):
    """Recoverable engine failure — the worker treats this like
    StorageError/AudioError: message is NOT deleted, MQ redelivers,
    DLQ after 3 attempts."""


class OpenSuperWhisperTranscriber:
    """Same duck-typed surface as transcribe.Transcriber:
    `_ensure_loaded()` warmup + `transcribe(wav_path) -> (segments, meta)`.
    """

    engine_name = "opensuperwhisper"

    def __init__(
        self,
        bin_path: str = DEFAULT_BIN,
        # A leg takes ~18s on Metal for a few MB of audio; 600s absorbs a
        # long recording plus a cold model load without hanging the loop
        # forever if the app wedges.
        timeout_s: float = 600.0,
        # Metal model load fails fast (exit 1 at whisper_model_load) when
        # ANOTHER OpenSuperWhisper process holds the GPU context — e.g.
        # the operator dictating via the app's hotkey, or an ad-hoc CLI
        # run. Observed live 2026-08-24: worker-side failures correlated
        # 1:1 with concurrent manual invocations; the serial worker alone
        # never failed. A short retry ladder absorbs that contention.
        retries: int = 3,
        retry_delay_s: float = 3.0,
    ) -> None:
        self._bin = bin_path
        self._timeout_s = timeout_s
        self._retries = max(1, retries)
        self._retry_delay_s = retry_delay_s

    def _ensure_loaded(self) -> None:
        """Warmup hook (mirrors Transcriber._ensure_loaded). The model is
        owned by the app; all we can verify up-front is that the binary
        exists and is executable — catching the broken-brew-shim case
        before the first message is in flight."""
        if not (os.path.isfile(self._bin) and os.access(self._bin, os.X_OK)):
            raise EngineError(
                f"OpenSuperWhisper binary missing or not executable: {self._bin} "
                "(use the full app-bundle path — the brew shim is broken)"
            )

    def transcribe(
        self,
        wav_path: str,
        **_ignored: Any,  # vad_filter etc. — faster-whisper-only knobs
    ) -> tuple[list[Segment], dict[str, Any]]:
        self._ensure_loaded()
        last_err: str = ""
        proc = None
        for attempt in range(self._retries):
            if attempt:
                time.sleep(self._retry_delay_s * attempt)
            try:
                proc = subprocess.run(
                    [self._bin, "transcribe", wav_path, "--json"],
                    capture_output=True,
                    check=False,
                    timeout=self._timeout_s,
                )
            except subprocess.TimeoutExpired as e:
                raise EngineError(
                    f"opensuperwhisper timed out after {self._timeout_s}s on {wav_path}"
                ) from e
            if proc.returncode == 0:
                break
            # Keep the TAIL of stderr — the whisper.cpp banner is long and
            # the actionable error is the last lines.
            last_err = proc.stderr.decode(errors="replace")[-800:]
        if proc is None or proc.returncode != 0:
            raise EngineError(
                f"opensuperwhisper exit {proc.returncode if proc else '?'} "
                f"after {self._retries} attempts: {last_err}"
            )

        stdout = proc.stdout.decode(errors="replace")
        # The JSON object is the last thing on stdout; tolerate any log
        # noise the app prints before it.
        idx = stdout.find("{")
        if idx < 0:
            raise EngineError(
                f"opensuperwhisper produced no JSON output: {stdout[:200]!r}"
            )
        try:
            data = json.loads(stdout[idx:])
        except json.JSONDecodeError as e:
            raise EngineError(
                f"opensuperwhisper JSON parse failed: {stdout[idx:idx + 200]!r}"
            ) from e

        text = (data.get("text") or "").strip()
        duration = probe_duration_seconds(wav_path)

        segments: list[Segment] = []
        if text:
            segments.append(
                Segment(
                    start=0.0,
                    end=duration if duration is not None else 0.0,
                    text=text,
                    no_speech_prob=None,
                    avg_logprob=None,
                )
            )
        meta: dict[str, Any] = {
            "language": None,  # the binary doesn't report detection
            "language_probability": None,
            "duration": duration,
            "engine": self.engine_name,
            # Signals merge()/consumers that timestamps are leg-level
            # only — this engine yields no within-leg alignment.
            "timestampGranularity": "leg",
        }
        return segments, meta
