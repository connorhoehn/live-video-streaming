"""faster-whisper wrapper. One model instance per worker process;
loaded lazily on first call and reused across messages so cold-load
(~20s for distil-large-v3) is paid once.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, TYPE_CHECKING

# faster_whisper is heavy (pulls torch transitively) and is only needed
# when Transcriber._ensure_loaded() is actually called. Import lazily so
# unit tests that only need the Segment dataclass don't need the runtime
# install. Production worker pays the import on first message.
if TYPE_CHECKING:
    from faster_whisper import WhisperModel  # type: ignore[import-untyped]


@dataclass(frozen=True)
class Segment:
    start: float  # seconds, relative to the input file
    end: float
    text: str
    # Whisper returns a no-speech probability per segment; we surface it
    # so the merge step can filter cross-talk bleed from a peer file.
    # None when the engine doesn't report one (opensuperwhisper) — kept
    # None rather than fabricating a 0.0 confidence.
    no_speech_prob: float | None
    # avg_logprob is a quality proxy (closer to 0 = more confident).
    # None when the engine doesn't report one.
    avg_logprob: float | None


class Transcriber:
    """Thread-unsafe — designed for a single worker process. Use one
    instance per process and call .transcribe() serially."""

    # Recorded into transcript.json so downstream consumers (and the e2e
    # gate) can tell which engine produced a given transcript.
    engine_name = "faster-whisper"

    def __init__(
        self,
        model_size: str = "distil-large-v3",
        compute_type: str = "int8",
        cache_dir: str = "/models",
        beam_size: int = 5,
        language: str = "",
    ) -> None:
        self._model_size = model_size
        self._compute_type = compute_type
        self._cache_dir = cache_dir
        self._beam_size = beam_size
        self._language = language or None
        self._model: "WhisperModel | None" = None

    def _ensure_loaded(self) -> "WhisperModel":
        if self._model is None:
            from faster_whisper import WhisperModel  # type: ignore[import-untyped]
            self._model = WhisperModel(
                self._model_size,
                device="cpu",
                compute_type=self._compute_type,
                download_root=self._cache_dir,
                # CPU-thread count: faster-whisper auto-picks based on
                # the container's cgroup. Override via OMP_NUM_THREADS
                # if a future regression appears.
            )
        return self._model

    def transcribe(
        self,
        wav_path: str,
        # VAD pre-filter trims long silences so Whisper doesn't waste
        # cycles transcribing dead air on a sparse-speaker file.
        vad_filter: bool = True,
        # Skip segments where no_speech_prob > 0.85 to suppress
        # cross-talk bleed in per-peer files.
        suppress_low_confidence: bool = True,
    ) -> tuple[list[Segment], dict[str, Any]]:
        """Run inference on a single audio file. Returns (segments, meta).

        meta carries `language`, `language_probability`, `duration` —
        useful for the per-leg log line + DLQ debugging.
        """
        model = self._ensure_loaded()
        segments_iter, info = model.transcribe(
            wav_path,
            beam_size=self._beam_size,
            language=self._language,
            vad_filter=vad_filter,
            # word_timestamps=True would give us word-level alignment,
            # at ~30% extra inference cost. Skip for MVP — segment-level
            # is sufficient for meeting notes.
            word_timestamps=False,
        )
        out: list[Segment] = []
        for s in segments_iter:
            if suppress_low_confidence and float(s.no_speech_prob) > 0.85:
                continue
            out.append(
                Segment(
                    start=float(s.start),
                    end=float(s.end),
                    text=s.text.strip(),
                    no_speech_prob=float(s.no_speech_prob),
                    avg_logprob=float(s.avg_logprob),
                )
            )
        meta = {
            "language": info.language,
            "language_probability": float(info.language_probability),
            "duration": float(info.duration),
        }
        return out, meta
