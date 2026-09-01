"""Dictation session tests — no faster-whisper, no redis, no sockets."""

from __future__ import annotations

import threading

import pytest

from src.dictation import (
    MAX_UTTERANCE_SECONDS,
    DictationRegistry,
    DictationSession,
    SerializedTranscriber,
)

RATE = 16000


def pcm(seconds: float, value: int = 1000) -> bytes:
    n = int(RATE * seconds)
    return (value.to_bytes(2, "little", signed=True)) * n


class FakeTranscriber:
    """Records every call so tests can assert what reached the model."""

    def __init__(self, text: str = "hello world") -> None:
        self.text = text
        self.calls: list[tuple[int, int]] = []  # (byte length, sample rate)

    def transcribe_pcm(self, data: bytes, sample_rate: int) -> tuple[str, float]:
        self.calls.append((len(data), sample_rate))
        return self.text, 12.5


# -- the property the whole module exists for -------------------------------


def test_whole_utterance_reaches_asr_in_one_call():
    """No windowing: 10 s of audio is ONE inference, not four.

    This is the difference from the caption path, where a 3.0 s cut would split
    a spoken command mid-sentence and produce fragments nothing can act on.
    """
    fake = FakeTranscriber("add a new section here with a stubbed out table")
    reg = DictationRegistry(fake)
    for _ in range(50):
        reg.append("dictation-abc", RATE, pcm(0.2))

    result = reg.end("dictation-abc")

    assert len(fake.calls) == 1
    assert fake.calls[0] == (int(RATE * 10) * 2, RATE)
    assert result["text"] == "add a new section here with a stubbed out table"
    assert result["found"] is True
    assert result["audioMs"] == 10000
    assert result["truncated"] is False


def test_silence_is_not_dropped_before_asr():
    """The caption path drops pure-silence windows. Dictation must not: a held
    key with a quiet talker is still an utterance the user expects an answer to,
    and 'we heard nothing' has to come from the model, not from an RMS gate."""
    fake = FakeTranscriber("")
    reg = DictationRegistry(fake)
    reg.append("dictation-quiet", RATE, pcm(1.0, value=0))

    result = reg.end("dictation-quiet")

    assert len(fake.calls) == 1  # ASR ran
    assert result["found"] is True
    assert result["text"] == ""  # empty transcript is a normal outcome


# -- session lifecycle ------------------------------------------------------


def test_end_is_single_shot():
    fake = FakeTranscriber()
    reg = DictationRegistry(fake)
    reg.append("dictation-once", RATE, pcm(0.5))

    assert reg.end("dictation-once")["found"] is True
    # A retried/duplicated release must not re-run inference on a dead session.
    second = reg.end("dictation-once")
    assert second["found"] is False
    assert second["text"] == ""
    assert len(fake.calls) == 1


def test_cancel_discards_without_transcribing():
    fake = FakeTranscriber()
    reg = DictationRegistry(fake)
    reg.append("dictation-esc", RATE, pcm(2.0))

    assert reg.cancel("dictation-esc") is True
    assert fake.calls == []  # audio never reached the model
    assert reg.end("dictation-esc")["found"] is False
    assert reg.active_count() == 0


def test_end_accepts_a_trailing_chunk():
    """The browser can hand the last worklet chunk to /end rather than racing a
    final /pcm against it."""
    fake = FakeTranscriber()
    reg = DictationRegistry(fake)
    reg.append("dictation-tail", RATE, pcm(1.0))

    reg.end("dictation-tail", trailing=pcm(0.5))

    assert fake.calls[0][0] == int(RATE * 1.5) * 2


def test_sessions_are_isolated():
    """Two concurrent dictations must not bleed into each other — a remark
    attached to the wrong target is the one failure this feature cannot have."""
    fake = FakeTranscriber()
    reg = DictationRegistry(fake)
    reg.append("dictation-aaa", RATE, pcm(1.0))
    reg.append("dictation-bbb", RATE, pcm(3.0))

    assert reg.active_count() == 2
    assert reg.end("dictation-aaa")["audioMs"] == 1000
    assert reg.end("dictation-bbb")["audioMs"] == 3000


def test_empty_session_reports_no_audio():
    fake = FakeTranscriber()
    reg = DictationRegistry(fake)
    reg.append("dictation-nil", RATE, b"")

    result = reg.end("dictation-nil")

    assert result["found"] is True
    assert result["text"] == ""
    assert result["audioMs"] == 0
    assert fake.calls == []  # nothing to transcribe


# -- bounds -----------------------------------------------------------------


def test_utterance_is_capped_and_says_so():
    """A browser that streams and never calls /end cannot exhaust the sidecar."""
    session = DictationSession("dictation-long", RATE)
    session.append(pcm(MAX_UTTERANCE_SECONDS + 30))

    assert session.truncated is True
    assert session.audio_seconds == pytest.approx(MAX_UTTERANCE_SECONDS)


def test_truncation_is_surfaced_on_end():
    fake = FakeTranscriber()
    reg = DictationRegistry(fake)
    reg.append("dictation-cap", RATE, pcm(MAX_UTTERANCE_SECONDS + 5))

    assert reg.end("dictation-cap")["truncated"] is True


# -- shared-model safety ----------------------------------------------------


def test_serialized_transcriber_never_runs_two_inferences_at_once():
    """LiveTranscriber is thread-unsafe by contract. With the caption worker and
    an HTTP dictation thread both calling it, that contract needs a real lock."""
    overlaps = []
    inflight = 0
    guard = threading.Lock()

    class Racy:
        def transcribe_pcm(self, data, sample_rate):
            nonlocal inflight
            with guard:
                inflight += 1
                overlaps.append(inflight)
            # Long enough that unsynchronized callers would certainly overlap.
            threading.Event().wait(0.02)
            with guard:
                inflight -= 1
            return "ok", 1.0

    shared = SerializedTranscriber(Racy())
    threads = [
        threading.Thread(target=lambda: shared.transcribe_pcm(pcm(0.1), RATE))
        for _ in range(8)
    ]
    for t in threads:
        t.start()
    for t in threads:
        t.join()

    assert max(overlaps) == 1
