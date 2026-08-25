"""PCM helpers — s16le mono math with no heavy deps on the hot path.

RMS is pure python (array module) so the HTTP handler never touches numpy;
the s16le→float32 conversion (needed only at ASR time) lazily imports numpy.
"""

from __future__ import annotations

import array
import math
import sys


def rms(pcm: bytes) -> float:
    """Root-mean-square amplitude of raw s16le mono PCM.

    A trailing odd byte (torn sample from a partial chunk) is ignored.
    Returns 0.0 for empty input.
    """
    usable = len(pcm) - (len(pcm) % 2)
    if usable == 0:
        return 0.0
    samples = array.array("h", pcm[:usable])
    if sys.byteorder == "big":  # pragma: no cover — s16LE on the wire
        samples.byteswap()
    acc = 0
    for s in samples:
        acc += s * s
    return math.sqrt(acc / len(samples))


def s16le_to_float32(pcm: bytes):
    """Convert raw s16le mono PCM to a normalized float32 numpy array in
    [-1.0, 1.0) — the shape faster-whisper accepts directly at 16 kHz, so no
    temp WAV files are ever written.

    numpy is imported lazily: the unit suite exercises this with numpy
    installed, but importing this module costs nothing without it.
    """
    import numpy as np

    usable = len(pcm) - (len(pcm) % 2)
    samples = np.frombuffer(pcm[:usable], dtype="<i2")
    return samples.astype(np.float32) / 32768.0
