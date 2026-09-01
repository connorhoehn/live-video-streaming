"""Push-to-talk dictation sessions — one utterance, one transcript, no windowing.

This is the SECOND consumer of the resident faster-whisper model. It exists
because live-caption windowing is actively wrong for dictation:

    live captions  -> speech is continuous, nobody marks the end, so the
                      accumulator guesses boundaries (3.0 s cut / 0.5 s pause).
    dictation      -> the human marks the end by RELEASING the key.

Guessing a boundary that the user already told us costs correctness. A real
measured example, same audio through the caption path:

    "Add a new section here with a stubbed-out table based on the documents."
    "content."

Two fragments, neither actionable. A dictation session concatenates every
chunk it is given and transcribes ONCE on end(), so the utterance stays whole.

Lifecycle (all keyed by a caller-supplied dictation id):

    open/append   POST /dictate/pcm     (X-Dictation-Id)  -> 200, no ASR
    finish        POST /dictate/end     (X-Dictation-Id)  -> 200 {text,...}
    abandon       POST /dictate/cancel  (X-Dictation-Id)  -> 200, buffer dropped

`end` runs inference SYNCHRONOUSLY on the calling HTTP thread and returns the
transcript in the response body. See SerializedTranscriber for why that is safe
alongside the caption worker.

PRIVACY / LEGAL: this module transcribes WORDS ONLY. It must never derive,
store or emit emotion, sentiment, mood, stress or tone from the voice signal
(EU AI Act Art. 5(1)(f)). Audio is held in memory for the duration of one
utterance and dropped on end/cancel/expiry — never written to disk.
"""

from __future__ import annotations

import threading
import time

# A dictation utterance is a held key, not a meeting. 120 s of 16 kHz s16le is
# ~3.8 MB — generous for a spoken command, bounded enough that a browser that
# starts streaming and never calls /end cannot exhaust the sidecar.
MAX_UTTERANCE_SECONDS = 120.0
# Sessions whose last chunk is older than this are reaped: the tab was closed,
# the network dropped, or the page was refreshed mid-hold.
SESSION_IDLE_TIMEOUT_SECONDS = 300.0


class SerializedTranscriber:
    """Serializes access to a LiveTranscriber shared by two callers.

    LiveTranscriber documents itself as "thread-unsafe by contract: exactly one
    worker thread calls transcribe_pcm() serially". The caption worker thread
    honoured that when it was the only caller. Dictation adds a second caller
    on an HTTP handler thread, so the contract now needs an actual lock rather
    than a convention — otherwise a dictation POST landing mid-call would run
    CT2 inference concurrently with the caption worker.

    Both paths receive the SAME instance of this wrapper, so there is still
    exactly one inference in flight process-wide.
    """

    def __init__(self, transcriber) -> None:
        self._transcriber = transcriber
        self._lock = threading.Lock()

    def transcribe_pcm(self, pcm: bytes, sample_rate: int) -> tuple[str, float]:
        with self._lock:
            return self._transcriber.transcribe_pcm(pcm, sample_rate)

    def load(self) -> None:
        self._transcriber.load()


class DictationSession:
    """Accumulates one utterance. No windowing, no RMS gating, no drops."""

    def __init__(self, dictation_id: str, sample_rate: int) -> None:
        self.dictation_id = dictation_id
        self.sample_rate = sample_rate
        self._chunks: list[bytes] = []
        self._bytes = 0
        self.truncated = False
        self.last_touch = time.monotonic()
        self.opened_at = time.monotonic()

    @property
    def max_bytes(self) -> int:
        return int(MAX_UTTERANCE_SECONDS * self.sample_rate) * 2

    @property
    def audio_seconds(self) -> float:
        return (self._bytes // 2) / float(self.sample_rate or 1)

    def append(self, chunk: bytes) -> None:
        self.last_touch = time.monotonic()
        if not chunk:
            return
        room = self.max_bytes - self._bytes
        if room <= 0:
            self.truncated = True
            return
        if len(chunk) > room:
            chunk = chunk[:room]
            self.truncated = True
        self._chunks.append(chunk)
        self._bytes += len(chunk)

    def take_pcm(self) -> bytes:
        pcm = b"".join(self._chunks)
        self._chunks = []
        return pcm


class DictationRegistry:
    """Thread-safe map of dictation id -> session.

    ThreadingHTTPServer runs every POST on its own thread, so get-or-create and
    append must be atomic per call, exactly as AccumulatorSet does it.
    """

    def __init__(self, transcriber) -> None:
        self._transcriber = transcriber
        self._sessions: dict[str, DictationSession] = {}
        self._lock = threading.Lock()

    def append(self, dictation_id: str, sample_rate: int, chunk: bytes) -> None:
        with self._lock:
            self._reap_locked()
            session = self._sessions.get(dictation_id)
            if session is None:
                session = DictationSession(dictation_id, sample_rate)
                self._sessions[dictation_id] = session
            session.append(chunk)

    def cancel(self, dictation_id: str) -> bool:
        """Drop a session without transcribing. Returns whether it existed."""
        with self._lock:
            return self._sessions.pop(dictation_id, None) is not None

    def end(self, dictation_id: str, trailing: bytes = b"") -> dict:
        """Pop the session and transcribe the whole utterance, synchronously.

        Returns the dictation payload. `text` is '' when whisper heard nothing
        (silence, a mis-fired hotkey, a muted mic) — an empty transcript is a
        normal outcome, not an error, and the caller distinguishes it from a
        missing session via `found`.
        """
        with self._lock:
            session = self._sessions.pop(dictation_id, None)
        if session is None:
            return {
                "id": dictation_id,
                "found": False,
                "text": "",
                "audioMs": 0,
                "asrMs": 0,
                "truncated": False,
            }
        if trailing:
            session.append(trailing)
        pcm = session.take_pcm()
        audio_ms = ((len(pcm) // 2) / float(session.sample_rate or 1)) * 1000.0
        if not pcm:
            return {
                "id": dictation_id,
                "found": True,
                "text": "",
                "audioMs": 0,
                "asrMs": 0,
                "truncated": session.truncated,
            }
        text, asr_ms = self._transcriber.transcribe_pcm(pcm, session.sample_rate)
        return {
            "id": dictation_id,
            "found": True,
            "text": (text or "").strip(),
            "audioMs": round(audio_ms),
            "asrMs": round(asr_ms),
            "truncated": session.truncated,
        }

    def _reap_locked(self) -> None:
        now = time.monotonic()
        stale = [
            key
            for key, sess in self._sessions.items()
            if now - sess.last_touch > SESSION_IDLE_TIMEOUT_SECONDS
        ]
        for key in stale:
            self._sessions.pop(key, None)

    # -- introspection (tests / healthz) ------------------------------------
    def active_count(self) -> int:
        with self._lock:
            return len(self._sessions)
