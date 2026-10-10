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
        def extract(data):
            self.assertEqual(data, self.media.read_bytes())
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
                return [SimpleNamespace(text="Raw recognized words."), SimpleNamespace(text="Second line.")], {}
        code, stdout, stderr = self.invoke(modules={
            "src.audio": SimpleNamespace(extract_wav=extract), "src.transcribe": SimpleNamespace(Transcriber=Engine),
        })
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(stdout), {"file": str(self.media.resolve()), "text": "Raw recognized words.\nSecond line."})
        self.assertIn("native library log", stderr)
        self.assertEqual(calls["options"]["model_size"], str(self.model))
        self.assertEqual(calls["transcribe"], {"vad_filter": False, "suppress_low_confidence": False})
        self.assertFalse(calls["temp"].exists())

    def test_engine_failure_cleans_up_without_success_json(self):
        calls = {}
        def extract(data):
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
