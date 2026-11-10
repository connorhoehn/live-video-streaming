"""The host CLI boundary, without downloading a model or consuming MQ jobs."""
from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

CLI = Path(__file__).resolve().parents[1] / "scripts" / "speech-cli.py"
spec = importlib.util.spec_from_file_location("native_speech_cli", CLI)
cli = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cli)


class SpeechCliContract(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.media = self.root / "input.mp4"
        self.media.write_bytes(b"unchanged input bytes")
        self.model = self.root / "local-model"
        self.model.mkdir()
        for name in ("model.bin", "config.json", "tokenizer.json"):
            (self.model / name).write_bytes(b"test-only local model marker")
        self.env = {"WHISPER_MODEL": str(self.model), "TMPDIR": str(self.root)}

    def invoke(self, argv=None, env=None, modules=None):
        stdout, stderr = io.StringIO(), io.StringIO()
        with patch.dict(os.environ, {**self.env, **(env or {})}, clear=True), \
                patch.dict(sys.modules, modules or {}), \
                contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            result = cli.main(argv or ["transcribe", str(self.media), "--json"])
            self.assertEqual(os.environ["TMPDIR"], str(self.root))
        return result, stdout.getvalue(), stderr.getvalue()

    def test_invalid_configuration_fails_before_importing_engine(self):
        cases = [
            ({"WHISPER_MODEL": ""}, "absolute existing local model"),
            ({"WHISPER_MODEL": "relative"}, "absolute existing local model"),
            ({"WHISPER_MODEL": str(self.root)}, "lacks model.bin"),
            ({"WHISPER_COMPUTE_TYPE": "float16"}, "CPU compute type"),
            ({"WHISPER_BEAM_SIZE": "0"}, "must be positive"),
            ({"WHISPER_BEAM_SIZE": "bad"}, "invalid literal"),
            ({"WHISPER_VAD_FILTER": "maybe"}, "must be true/false"),
            ({"WHISPER_SUPPRESS_LOW_CONFIDENCE": "maybe"}, "must be true/false"),
        ]
        for env, message in cases:
            with self.subTest(env=env):
                code, stdout, stderr = self.invoke(env=env)
                self.assertEqual(code, 2)
                self.assertEqual(stdout, "")
                self.assertIn(message, stderr)

    def test_empty_and_missing_input_fail_without_a_result(self):
        empty = self.root / "empty.mp4"
        empty.touch()
        for media in (empty, self.root / "missing.mp4", self.root):
            with self.subTest(media=media):
                code, stdout, stderr = self.invoke(["transcribe", str(media), "--json"])
                self.assertEqual(code, 2)
                self.assertEqual(stdout, "")
                self.assertTrue(stderr)

    def test_native_engine_output_is_pipeable_and_cleanup_restores_tmpdir(self):
        calls = {}
        def extract(path, **kwargs):
            # The CLI hands ffmpeg the file itself, never its bytes, and
            # always bounds the run.
            self.assertEqual(Path(path), self.media.resolve())
            self.assertGreater(kwargs["timeout_s"], 0)
            self.assertEqual(kwargs["out_dir"], os.environ["TMPDIR"])
            calls["temp"] = Path(os.environ["TMPDIR"])
            self.assertTrue(calls["temp"].is_dir())
            wav = calls["temp"] / "native.wav"
            wav.write_bytes(b"native extraction")
            print("native library log")
            return str(wav)
        class Engine:
            def __init__(self, **kwargs):
                calls["options"] = kwargs
            def transcribe(self, path, **kwargs):
                calls["transcribe"] = kwargs
                return [SimpleNamespace(start=1.25, end=2.34, text="Raw recognized words."),
                        SimpleNamespace(start=7.125, end=8.875, text="Second line.")], {}
        code, stdout, stderr = self.invoke(modules={
            "src.audio": SimpleNamespace(extract_wav=extract), "src.transcribe": SimpleNamespace(Transcriber=Engine),
        })
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout), {
            "file": str(self.media.resolve()), "text": "Raw recognized words.\nSecond line.",
            "timestampGranularity": "segment", "segments": [
                {"startMs": 1250, "endMs": 2340, "text": "Raw recognized words."},
                {"startMs": 7125, "endMs": 8875, "text": "Second line."},
            ],
        })
        self.assertIn("native library log", stderr)
        self.assertEqual(calls["options"]["model_size"], str(self.model))
        self.assertEqual(calls["transcribe"], {"vad_filter": False, "suppress_low_confidence": False})
        self.assertFalse(calls["temp"].exists())

    def test_empty_native_segments_are_explicit_and_plain_text_stays_compatible(self):
        class Engine:
            def __init__(self, **kwargs):
                pass
            def transcribe(self, path, **kwargs):
                return [], {}
        modules = {"src.audio": SimpleNamespace(extract_wav=lambda path, **kwargs: "native.wav"),
                   "src.transcribe": SimpleNamespace(Transcriber=Engine)}
        code, stdout, _stderr = self.invoke(modules=modules)
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout)["segments"], [])
        self.assertEqual(json.loads(stdout)["timestampGranularity"], "segment")
        code, stdout, _stderr = self.invoke(["transcribe", str(self.media)], modules=modules)
        self.assertEqual(code, 0)
        self.assertEqual(stdout, "\n")

    def test_plain_text_preserves_recognized_words_without_json_metadata(self):
        class Engine:
            def __init__(self, **kwargs):
                pass
            def transcribe(self, path, **kwargs):
                return [SimpleNamespace(start=2.5, end=5.5, text="Unmodified recognized words.")], {}
        code, stdout, _stderr = self.invoke(["transcribe", str(self.media)], modules={
            "src.audio": SimpleNamespace(extract_wav=lambda path, **kwargs: "native.wav"),
            "src.transcribe": SimpleNamespace(Transcriber=Engine),
        })
        self.assertEqual(code, 0)
        self.assertEqual(stdout, "Unmodified recognized words.\n")

    def test_invalid_engine_timing_fails_without_success_json(self):
        for start, end in [(float("nan"), 3), (0, float("inf")), (-1, 3), (3, 2)]:
            with self.subTest(start=start, end=end):
                class Engine:
                    def __init__(self, **kwargs):
                        pass
                    def transcribe(self, path, **kwargs):
                        return [SimpleNamespace(start=start, end=end, text="Raw words.")], {}
                code, stdout, stderr = self.invoke(modules={
                    "src.audio": SimpleNamespace(extract_wav=lambda path, **kwargs: "native.wav"),
                    "src.transcribe": SimpleNamespace(Transcriber=Engine),
                })
                self.assertEqual(code, 1)
                self.assertEqual(stdout, "")
                self.assertIn("invalid segment timestamps", stderr)

    def test_engine_failure_cleans_up_without_success_json(self):
        calls = {}
        def extract(path, **kwargs):
            calls["temp"] = Path(os.environ["TMPDIR"])
            raise RuntimeError("corrupt media")
        class Engine:
            def __init__(self, **kwargs):
                pass
        code, stdout, stderr = self.invoke(modules={
            "src.audio": SimpleNamespace(extract_wav=extract), "src.transcribe": SimpleNamespace(Transcriber=Engine),
        })
        self.assertEqual(code, 1)
        self.assertEqual(stdout, "")
        self.assertIn("engine failed: corrupt media", stderr)
        self.assertFalse(calls["temp"].exists())

    def test_script_hint_flags_are_rejected(self):
        with self.assertRaises(SystemExit) as error, contextlib.redirect_stderr(io.StringIO()):
            cli.main(["transcribe", str(self.media), "--initial-prompt", "repair hint"])
        self.assertEqual(error.exception.code, 2)


if __name__ == "__main__":
    unittest.main()
