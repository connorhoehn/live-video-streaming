# transcription-worker — Python service that consumes the
# `transcription-jobs` MQ queue, fetches per-peer mp4s from LVS, runs
# faster-whisper per-leg, merges segments by participantId, writes the
# transcript.json to blob storage, and publishes
# `transcription:transcript.ready` for the summary consumer.
#
# CPU-only (distil-large-v3 with INT8 quantization fits ~1.5GB RAM and runs
# 3-5x real-time on 4-8 vCPU on Apple Silicon via colima). GPU path is a
# straight env+image swap when it eventually lands.

FROM python:3.11-slim AS builder

# Build-stage deps: gcc/make for any wheel-builds that don't have musllinux,
# git for pip-from-git fallbacks.
RUN apt-get update && apt-get install -y --no-install-recommends \
    gcc \
    g++ \
    make \
    git \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /build
COPY requirements.txt .

# Install Python deps into a separate prefix so the runtime stage can
# COPY them in without dragging gcc/make along. --no-cache-dir keeps
# the layer small.
RUN pip install --no-cache-dir --prefix=/install -r requirements.txt

# ---------------------------------------------------------------------------
FROM python:3.11-slim

# Runtime deps:
#   - ffmpeg: demux audio from per-peer mp4s before handing to faster-whisper.
#     Bundled rather than fetched at runtime so cold-start doesn't depend on
#     an apt mirror.
#   - libgomp1: OpenMP runtime that CTranslate2 (faster-whisper's backend)
#     dlopen()s at first inference. Without it, the model loads but
#     transcribe() throws ImportError on the first call.
#   - tini: PID 1 init so SIGTERM during pod drain reaches the worker loop
#     cleanly (otherwise our long-poll fetch never sees the signal).
RUN apt-get update && apt-get install -y --no-install-recommends \
    ffmpeg \
    libgomp1 \
    tini \
    && rm -rf /var/lib/apt/lists/*

# Bring in the pre-built Python deps from the builder stage.
COPY --from=builder /install /usr/local

WORKDIR /app
COPY src/ ./src/

# Pre-download the model at build time so pods don't cold-fetch on first
# message. Model lives in HF cache at $HF_HOME (default ~/.cache/huggingface).
# Setting HF_HOME to /models keeps the cache outside the Python prefix —
# easier to mount as a persistent volume in prod.
ENV HF_HOME=/models \
    WHISPER_MODEL=distil-large-v3 \
    WHISPER_COMPUTE_TYPE=int8 \
    PYTHONUNBUFFERED=1

# Pre-cache the model. CTranslate2 model files are downloaded by
# faster-whisper on first .load(); doing it here costs ~2GB image growth
# but eliminates the cold-start fetch (and the dev-loop frustration of
# 'why is it stuck for 90 seconds on the first message').
RUN mkdir -p /models && \
    python -c "from faster_whisper import WhisperModel; WhisperModel('${WHISPER_MODEL}', device='cpu', compute_type='${WHISPER_COMPUTE_TYPE}', download_root='/models')"

# Non-root for least-privilege.
RUN useradd -u 1000 -m worker && chown -R worker:worker /app /models
USER worker

ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["python", "-m", "src.worker"]
