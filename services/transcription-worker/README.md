# transcription-worker

Python service that processes hangout-recording transcription jobs. Consumes
`transcription-jobs` from the in-cluster message-queue, fetches per-peer
mp4s from LVS, runs faster-whisper per leg, merges segments by speaker,
writes `transcript.json` to blob storage, and publishes
`transcription:transcript.ready` downstream to its configured consumers.
Platform-api's current `call-transcription` pipeline reuses the audio and
recognition modules through the native CLI described below. That pipeline
stores and summarizes its own transcript; it does not need this MQ consumer.

## Data flow

```
MQ transcription-jobs                          MQ transcription-summaries
        │                                                  ▲
        │ {recordingId,callId,channelArn,tracks[]}         │ {recordingId,transcriptKey,...}
        ▼                                                  │
   worker.py main loop ──► for each audio-bearing track:   │
                              fetch mp4 (storage.fetch)    │
                              audio.extract_wav (ffmpeg)   │
                              transcribe.transcribe        │
                                  (faster-whisper)         │
                           merge.merge ──► TranscriptDoc   │
                           storage.put transcript.json ────┘
```

## Speaker attribution

The SFU's per-peer recording mode produces one mp4 per participant. The
worker transcribes each separately, then anchors all segment timestamps to
the earliest leg's `startedAtMs` (clock-skew correction across legs). Each
segment is tagged with `userId` (durable) or `participantId` (per-call) so
the merge output is already diarized — no pyannote/ML diarization needed.

These speaker labels and measured per-leg times apply to `worker.py`'s
separate-track input. The composed-file CLI does not add speaker attribution;
platform-api retains its mixed **Call** label. The CLI preserves the engine's
measured segment times; platform-api's text-only engine fallback remains an
explicit estimate rather than per-person timing.

## Environment

| Var | Default | Notes |
|---|---|---|
| `MQ_URL` | `http://mq-message-queue:3000` | In-cluster MQ service URL |
| `MQ_JOBS_QUEUE` | `transcription-jobs` | Inbound queue |
| `MQ_SUMMARIES_QUEUE` | `transcription-summaries` | Outbound queue |
| `MQ_VISIBILITY_TIMEOUT` | `3600` | Seconds — generous so a long recording can finish before redelivery |
| `RECORDING_DESTINATION` | `local` | `local` or `s3` |
| `RECORDING_DIR` | `/recordings` | Hostpath mount when `local` |
| `S3_BUCKET`, `S3_ENDPOINT`, `S3_REGION`, `S3_PREFIX` | — | When `s3` |
| `LVS_BASE_URL` | `http://host.docker.internal:3901` | For fetching mp4s by HTTP URL |
| `LVS_ADMIN_TOKEN` | empty | Bearer for LVS segments endpoint (when set) |
| `LVS_TOKEN_ORIGINS` | origin of `LVS_BASE_URL` | Comma-separated `scheme://host:port` list. `LVS_ADMIN_TOKEN` is sent only to these origins (exact scheme+host+port match); any other http(s) track URL is fetched with no Authorization header. Token-bearing requests follow redirects only to origins in this list. Set it when LVS track URLs use a host other than `LVS_BASE_URL` (e.g. per-pod DNS names). |
| `S3_ALLOWED_BUCKETS` | `S3_BUCKET` | Comma-separated buckets an `s3://` track URL may name; anything else is refused |
| `WHISPER_MODEL` | `distil-large-v3` | tiny/base/small/medium/large-v3/distil-large-v3 |
| `WHISPER_COMPUTE_TYPE` | `int8` | int8 for CPU, fp16/fp32 for GPU paths |
| `WHISPER_BEAM_SIZE` | `5` | Lower = faster, slightly less accurate |
| `WHISPER_LANGUAGE` | empty | Empty = auto-detect |
| `HF_HOME` | `/models` | Where the model cache lives (pre-baked in image) |
| `MAX_MESSAGES_BEFORE_EXIT` | `0` | 0 = run forever; useful for graceful pod recycle |
| `LOG_LEVEL` | `INFO` | DEBUG / INFO / WARN / ERROR |

### What a queued job can make the worker read

Track URLs and ids come off the queue, so the worker treats them as untrusted:

- `file://` URLs and bare keys must resolve (symlinks included) inside
  `RECORDING_DIR`. Host-absolute LVS paths are still remapped onto
  `RECORDING_DIR` by their last three components, under the same check.
- `transcript.json` is only ever written inside `RECORDING_DIR` (local) or
  `S3_BUCKET` (s3).
- `recordingId` must match `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`, and
  `channelArn` must not sanitise to `''`, `.` or `..`. A job that fails
  either check is logged as `malformed_message` and deleted.

## Failure handling

- **Recoverable** (`StorageError`, `AudioError`, network timeouts): message
  NOT deleted — MQ redelivers after visibility timeout. After 3 receives
  the MQ redrive policy moves it to the DLQ.
- **Malformed payload** (missing `recordingId` or `tracks`, or an unsafe
  `recordingId` / `channelArn`): message
  deleted immediately to avoid an infinite loop. Look for
  `malformed_message` log lines.
- **Unexpected exceptions**: caught at the loop level. Logged with stack;
  message stays in flight (will redeliver) unless the issue is a code bug
  in which case operator should pause the worker and inspect.

## Local dev

### Native engine for platform-api's composed-recording pipeline

Platform-api's native `call-transcription` pipeline can call this worker's
existing `extract_wav` and `Transcriber` modules without running a second MQ
consumer. Its supported `SPEECH_CLI` entrypoint is `scripts/speech-cli.py`:

```bash
cd ~/Projects/live-video-streaming/services/transcription-worker
WHISPER_MODEL=/absolute/path/to/already-cached/CTranslate2-model \
WHISPER_LANGUAGE=en \
./scripts/speech-cli.py transcribe /absolute/path/to/composed.mp4 --json
```

Use a provisioned Python environment containing the worker dependencies and
ffmpeg. The CLI requires a local model directory with `model.bin`, `config.json`
and `tokenizer.json`; it never downloads a model, supplies script hints, repairs
words, consumes jobs or writes transcript records. It emits the standard
`{"file":"…","text":"…","timestampGranularity":"segment","segments":[{"startMs":1250,"endMs":2340,"text":"…"}]}`
result. Times are engine offsets into the composed media, rounded to whole
milliseconds; recognized text and quiet gaps are preserved. `--json` retains
the existing `file`/`text` fields, while plain-text output stays unchanged.
`WHISPER_COMPUTE_TYPE` defaults to CPU `int8`
and `WHISPER_BEAM_SIZE` to `5`. For composed speech, `WHISPER_VAD_FILTER` and
`WHISPER_SUPPRESS_LOW_CONFIDENCE` default to `false`; these flags do not change
the per-leg worker defaults.

When platform-api runs in a container, its existing `scripts/speech-server.mjs`
can run on the host with `SPEECH_CLI` pointing to this executable and
`SPEECH_URL` pointing to that server. Platform-api remains the sole transcript
writer. This composed-file route keeps platform-api's current mixed **Call**
attribution and preserves measured segment timing; it does not add diarization.
The HTTP bridge carries the CLI JSON through unchanged. Older text-only engines
remain supported: platform-api labels their estimated line timing as
`timestampSource: "text-only"` with `timestampGranularity: "text"` on the stored
transcript. Malformed timed output is an engine failure, never an estimated
replacement.

Run the dependency-free CLI contract checks with:

```bash
python3 -m unittest discover -s tests -p test_speech_cli.py
```

### Standalone per-leg MQ worker

For an integration that still publishes separate-track jobs, neither this
worker nor its message queue starts with a plain `node src/server.js`. Start
them explicitly or under Tilt. Platform-api's current composed-recording
pipeline uses the CLI/HTTP engine above; it does not publish these MQ jobs.
Keep one transcript writer per recording.

```bash
cd services/transcription-worker
./scripts/run-local.sh --with-mq
```

That starts the message-queue on port 3004 if nothing is answering there,
waits for it, and then runs the worker as a host process. Drop `--with-mq`
if you already have a message-queue up. Add `--once` to drain a single job
and exit. `--help` lists the environment overrides.

**The port is load-bearing.** The separate-track publisher and worker must
use the same message queue. A worker pointed elsewhere cannot consume that
publisher's jobs, even when both processes report healthy.

Doing it by hand:

```bash
# 1. message-queue, on the port your separate-track publisher uses.
#    The default store is in-memory, so no DynamoDB is needed. `npm run dev`
#    (tsx) rather than `npm start`: the committed dist/ goes stale on
#    src-only commits.
cd ~/Projects/message-queue && PORT=3004 SCHEMA_VALIDATION_ENABLED=false npm run dev

# 2. the ASR worker. OpenSuperWhisper is the macOS host engine; faster-whisper
#    is the in-container one and wants a multi-GB model cache.
cd ~/Projects/live-video-streaming/services/transcription-worker
MQ_URL=http://127.0.0.1:3004 \
TRANSCRIPTION_ENGINE=opensuperwhisper \
RECORDING_DESTINATION=local \
RECORDING_DIR=/tmp/recordings \
LVS_BASE_URL=http://127.0.0.1:3901 \
./.venv/bin/python -m src.worker

# Your integration must publish jobs and consume the result. Platform-api's
# current recording pipeline owns its own transcript and summary instead.
```

Ordering does not matter: the worker creates both queues at startup, and
re-creates them on any 404 (the in-memory store loses them on an MQ
restart).

#### Historical MQ integration

Before platform-api adopted the in-process recording pipelines, this chain
was verified on a laptop in about 1.5s for a 40-second single-leg recording:

```
LVS recording.completed
  → platform-api /hooks/lvs/recording   (row → transcriptStatus=pending)
  → MQ transcription-job-queued
  → this worker (OpenSuperWhisper)      (writes transcript.json beside the mp4s)
  → MQ transcription-transcript-ready
  → platform-api transcription-summary-consumer
  → GET /api/recordings/:id/transcript  → 200 with the transcript
```

That summary consumer has been retired. The current native pipeline tracks
transcription and summarization on separate status axes. Missing model
credentials can prevent a summary while the successfully recognized
transcript remains readable; a summary failure must not mark it failed.

### Under Tilt

Tiltfile mounts this directory as the docker_build context. The image
pre-caches the Whisper model at build time so cold-start is ~5s rather
than ~30s. Rebuild on requirements.txt or Dockerfile change; src/*.py
edits hot-reload via Tilt's live_update if configured.

## Testing strategy

The worker is intentionally split into small functional modules
(`audio`, `transcribe`, `merge`, `storage`, `mq_client`) so each can be
unit-tested in isolation:

- `merge` — pure-function, easy to test with synthetic Segment lists.
- `audio` — covered by a small ffmpeg smoke test against a fixture mp4.
- `transcribe` — gated behind model download; integration test only.
- `storage` — Local + S3 backends both have a contract test.

`worker.py` itself is thin glue and tested via end-to-end run against a
local mq-message-queue + LVS fixture.
