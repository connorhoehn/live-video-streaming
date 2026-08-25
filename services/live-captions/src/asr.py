"""Resident faster-whisper ASR for live windows.

One model instance, loaded ONCE at boot (load() from server main), consumed by
a SINGLE worker thread — inference is serialized by design so there is never
CT2 thread contention. Raw s16le PCM is converted to a float32 numpy array and
fed to faster-whisper directly (it accepts 16 kHz float arrays) — no temp
files.

faster_whisper is imported lazily (mirrors transcription-worker/src/
transcribe.py) so the pure-python unit suite runs without the runtime install.
"""

from __future__ import annotations

import time
from typing import TYPE_CHECKING

from .pcm import s16le_to_float32

if TYPE_CHECKING:  # pragma: no cover
    from faster_whisper import WhisperModel  # type: ignore[import-untyped]

TARGET_SAMPLE_RATE = 16000


class LiveTranscriber:
    """Thread-unsafe by contract: exactly one worker thread calls
    transcribe_pcm() serially."""

    engine_name = "faster-whisper"

    def __init__(
        self,
        model_size: str = "base",
        compute_type: str = "int8",
        language: str = "en",
    ) -> None:
        self._model_size = model_size
        self._compute_type = compute_type
        self._language = language or None
        self._model: "WhisperModel | None" = None

    def load(self) -> None:
        """Load the model. Called once at boot so the first caption doesn't
        pay the cold-load."""
        if self._model is None:
            from faster_whisper import WhisperModel  # type: ignore[import-untyped]

            self._model = WhisperModel(
                self._model_size,
                device="cpu",
                compute_type=self._compute_type,
            )

    def transcribe_pcm(self, pcm: bytes, sample_rate: int) -> tuple[str, float]:
        """Transcribe one utterance window of raw s16le mono PCM.

        Returns (text, asr_ms). text is '' when whisper heard nothing.
        """
        if self._model is None:
            self.load()
        audio = s16le_to_float32(pcm)
        if sample_rate != TARGET_SAMPLE_RATE and sample_rate > 0:
            audio = _resample_linear(audio, sample_rate, TARGET_SAMPLE_RATE)
        t0 = time.monotonic()
        segments, _info = self._model.transcribe(
            audio,
            language=self._language,
            # Greedy decode — live captions trade a little accuracy for
            # latency. The VAD is redundant with our RMS windowing.
            beam_size=1,
            vad_filter=False,
            word_timestamps=False,
        )
        text = " ".join(s.text.strip() for s in segments if s.text.strip())
        asr_ms = (time.monotonic() - t0) * 1000.0
        return text, asr_ms


def _resample_linear(audio, src_rate: int, dst_rate: int):
    """Naive linear resample. The LVS tap always sends 16 kHz, so this is a
    defensive path only."""
    import numpy as np

    if src_rate == dst_rate or audio.size == 0:
        return audio
    dst_len = max(1, int(round(audio.size * dst_rate / src_rate)))
    src_x = np.linspace(0.0, 1.0, num=audio.size, endpoint=False)
    dst_x = np.linspace(0.0, 1.0, num=dst_len, endpoint=False)
    return np.interp(dst_x, src_x, audio).astype(np.float32)
