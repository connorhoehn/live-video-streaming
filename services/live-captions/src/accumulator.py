"""Per-(channelArn, participantId) PCM accumulation + utterance windowing.

An utterance window is cut when EITHER:
  - buffered audio >= window_seconds (long monologue — cut mid-speech so
    captions stay live), OR
  - trailing silence >= min_trailing_silence_seconds AND at least
    min_speech_seconds of speech is buffered (natural pause — flush early).

Windows that contain no speech at all (every chunk below the RMS threshold)
are dropped: the buffer resets but nothing is queued for ASR, so dead air
costs zero inference and bounded memory.

Pure python — trivially unit-testable with synthetic PCM.
"""

from __future__ import annotations

import threading
from dataclasses import dataclass, field

from .pcm import rms


@dataclass
class Window:
    """One cut utterance window, ready for the ASR queue."""

    channel_arn: str
    participant_id: str
    sample_rate: int
    pcm: bytes


@dataclass
class _Chunk:
    data: bytes
    seconds: float
    is_speech: bool


class UtteranceAccumulator:
    """Accumulates PCM for ONE participant and cuts utterance windows."""

    def __init__(
        self,
        channel_arn: str,
        participant_id: str,
        sample_rate: int = 16000,
        window_seconds: float = 3.0,
        silence_rms: int = 300,
        min_trailing_silence_seconds: float = 0.5,
        min_speech_seconds: float = 0.6,
    ) -> None:
        self.channel_arn = channel_arn
        self.participant_id = participant_id
        self.sample_rate = sample_rate
        self._window_seconds = window_seconds
        self._silence_rms = silence_rms
        self._min_trailing_silence = min_trailing_silence_seconds
        self._min_speech = min_speech_seconds
        self._chunks: list[_Chunk] = []
        self._buffered_s = 0.0
        self._speech_s = 0.0
        self._trailing_silence_s = 0.0

    @property
    def buffered_seconds(self) -> float:
        return self._buffered_s

    @property
    def speech_seconds(self) -> float:
        return self._speech_s

    def append(self, chunk: bytes) -> Window | None:
        """Append one PCM chunk. Returns a cut Window when a boundary is hit,
        else None. Pure-silence windows return None but still reset the buffer
        (bounded memory on dead air)."""
        if not chunk:
            return None
        seconds = (len(chunk) // 2) / float(self.sample_rate)
        if seconds <= 0.0:
            return None
        is_speech = rms(chunk) >= self._silence_rms
        self._chunks.append(_Chunk(chunk, seconds, is_speech))
        self._buffered_s += seconds
        if is_speech:
            self._speech_s += seconds
            self._trailing_silence_s = 0.0
        else:
            self._trailing_silence_s += seconds

        if self._buffered_s >= self._window_seconds:
            return self._cut()
        if (
            self._trailing_silence_s >= self._min_trailing_silence
            and self._speech_s >= self._min_speech
        ):
            return self._cut()
        return None

    def _cut(self) -> Window | None:
        had_speech = self._speech_s > 0.0
        pcm = b"".join(c.data for c in self._chunks)
        self._chunks = []
        self._buffered_s = 0.0
        self._speech_s = 0.0
        self._trailing_silence_s = 0.0
        if not had_speech:
            return None  # pure silence — drop
        return Window(
            channel_arn=self.channel_arn,
            participant_id=self.participant_id,
            sample_rate=self.sample_rate,
            pcm=pcm,
        )


@dataclass
class AccumulatorSet:
    """Thread-safe registry of accumulators keyed by (channelArn, participantId).

    ThreadingHTTPServer handles each POST on its own thread; the lock keeps
    get-or-create + append atomic per call.
    """

    window_seconds: float = 3.0
    silence_rms: int = 300
    min_trailing_silence_seconds: float = 0.5
    min_speech_seconds: float = 0.6
    _accumulators: dict = field(default_factory=dict)
    _lock: threading.Lock = field(default_factory=threading.Lock)

    def append(
        self, channel_arn: str, participant_id: str, sample_rate: int, chunk: bytes
    ) -> Window | None:
        key = (channel_arn, participant_id)
        with self._lock:
            acc = self._accumulators.get(key)
            if acc is None or acc.sample_rate != sample_rate:
                acc = UtteranceAccumulator(
                    channel_arn,
                    participant_id,
                    sample_rate=sample_rate,
                    window_seconds=self.window_seconds,
                    silence_rms=self.silence_rms,
                    min_trailing_silence_seconds=self.min_trailing_silence_seconds,
                    min_speech_seconds=self.min_speech_seconds,
                )
                self._accumulators[key] = acc
            return acc.append(chunk)
