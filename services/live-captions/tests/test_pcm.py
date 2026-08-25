"""Tests for src/pcm.py — RMS + s16le→float32 conversion."""

from __future__ import annotations

import math
import struct
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from src.pcm import rms, s16le_to_float32  # noqa: E402


def s16le(*samples: int) -> bytes:
    return struct.pack(f"<{len(samples)}h", *samples)


def test_rms_empty_is_zero():
    assert rms(b"") == 0.0


def test_rms_silence_is_zero():
    assert rms(s16le(0, 0, 0, 0)) == 0.0


def test_rms_constant_amplitude():
    assert rms(s16le(1000, -1000, 1000, -1000)) == 1000.0


def test_rms_known_mixed_values():
    # sqrt((3^2 + 4^2) / 2) = sqrt(12.5)
    assert math.isclose(rms(s16le(3, 4)), math.sqrt(12.5))


def test_rms_ignores_trailing_odd_byte():
    assert rms(s16le(500, -500) + b"\x7f") == 500.0


def test_s16le_to_float32_dtype_and_scale():
    out = s16le_to_float32(s16le(0, 16384, -16384, 32767, -32768))
    assert out.dtype == np.float32
    assert out.shape == (5,)
    assert out[0] == 0.0
    assert math.isclose(out[1], 0.5)
    assert math.isclose(out[2], -0.5)
    assert math.isclose(out[3], 32767 / 32768.0)
    assert out[4] == -1.0


def test_s16le_to_float32_range_bounds():
    # Full-scale input stays inside [-1.0, 1.0)... plus the -1.0 endpoint.
    data = s16le(*range(-32768, 32768, 1024))
    out = s16le_to_float32(data)
    assert float(out.min()) >= -1.0
    assert float(out.max()) < 1.0


def test_s16le_to_float32_truncates_odd_byte():
    out = s16le_to_float32(s16le(100, 200) + b"\x01")
    assert out.shape == (2,)
