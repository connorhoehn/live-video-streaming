# transcription-worker

Python service that processes hangout-recording transcription jobs. Consumes
`transcription-job-queued` from the in-cluster message-queue, fetches per-peer
mp4s from LVS, runs faster-whisper per leg, merges segments by speaker,
writes `transcript.json` to blob storage, and publishes
`transcription:transcript.ready` downstream to its configured consumers.
Platform-api's current `call-transcription` pipeline reuses the audio and
recognition modules through the native CLI described below. That pipeline
stores and summarizes its own transcript; it does not need this MQ consumer.

## Data flow

```
MQ transcription-job-queued                    MQ transcription-transcript-ready
        │                                                  ▲
        │ {recordingId,callId,channelArn,tracks[]}         │ {recordingId,transcriptKey,...}
        ▼                                                  │
   worker.py main loop ──► job record says done? → delete  │
                           for each audio-bearing track:   │
                              stream mp4 to temp file      │
                                (storage.fetch, size cap)  │
                              ffprobe (audio? duration?)   │
                              audio.extract_wav (ffmpeg,   │
                                duration-scaled timeout)   │
                              transcribe (faster-whisper)  │
                           merge.merge ──► TranscriptDoc   │
                           storage.put transcript.json     │
                           storage.put transcript.job.json │
                           publish transcript.ready ───────┘
                           (lease heartbeat runs throughout)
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
| `MQ_ADMIN_TOKEN` | empty | The message-queue service's operator token, sent as a bearer only when the worker creates its queues at start-up. Required once that service has auth on (queue creation is operator-only there) |
| `MQ_JOBS_QUEUE` | `transcription-job-queued` | Inbound queue |
| `MQ_JOBS_DLQ` | `<MQ_JOBS_QUEUE>-dlq` | Where failed jobs go. The default is the name event-catalog derives, so the worker's dead-lettering and the service's own redrive land in one queue |
| `MQ_SUMMARIES_QUEUE` | `transcription-transcript-ready` | Outbound queue |
| `MQ_WAIT_SECONDS` | `20` | Long-poll wait per receive (service maximum 20) |
| `MQ_VISIBILITY_TIMEOUT` | `600` | Lease length requested on every receive and on every heartbeat renewal. Short on purpose: a crashed worker's job returns within this many seconds |
| `MQ_HEARTBEAT_SECONDS` | `120` | How often a running job renews its lease. Must be shorter than `MQ_VISIBILITY_TIMEOUT` |
| `TRANSCRIPTION_MAX_ATTEMPTS` | `3` | Receives after which a transiently failing job is dead-lettered. Also sent as the jobs queue's redrive `max_receive_count`; keep it equal to platform-api's `dlqAfterAttempts` (3) or the startup ensure logs a `queue_config_conflict` |
| `TRANSCRIPTION_RETRY_BASE_SECONDS` | `30` | Backoff before retry n is `base × 2^(n-1)`… |
| `TRANSCRIPTION_RETRY_MAX_SECONDS` | `600` | …capped here |
| `TRANSCRIPTION_MAX_LEGS` | `64` | Tracks a job may list |
| `TRANSCRIPTION_MAX_AUDIO_SECONDS` | `43200` | Measured audio summed across a job's legs (12 h). A job's declared `durationMs` is checked against it before any download |
| `TRANSCRIPTION_MAX_LEG_BYTES` | `4294967296` | Download cap per leg (4 GiB) |
| `TRANSCRIPTION_FFMPEG_TIMEOUT_PER_MEDIA_SECOND` | `0.25` | ffmpeg timeout = leg duration × this… |
| `TRANSCRIPTION_FFMPEG_TIMEOUT_MIN_SECONDS` | `60` | …at least this… |
| `TRANSCRIPTION_FFMPEG_TIMEOUT_MAX_SECONDS` | `3600` | …at most this; a leg of unknown duration gets the maximum. `scripts/speech-cli.py` uses this as its ffmpeg timeout |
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
| `TMPDIR` | system default | Legs and WAVs are written to a per-job directory here and removed when the job ends; size it for the largest leg plus its WAV |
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
  either check is dead-lettered with reason `invalid_job_ids`.

## Failure handling

Every failure is classified, logged once as `transcription_failed` (with
`message_id`, `recording_id`, `call_id`, `channel_arn`, `receive_count`,
`reason`, `permanent`) and then acted on:

| Class | Reasons | What happens |
|---|---|---|
| Permanent | `malformed_job`, `invalid_job_ids`, `too_many_legs`, `media_too_long`, `media_too_large`, `source_missing` (404/410, NoSuchKey, missing file), `source_refused` (outside the trust rules above), `source_rejected` (other 4xx), `unsupported_media` (ffmpeg cannot decode a leg, or no audio leg can be read) | Dead-lettered on the first attempt |
| Transient | `storage_unavailable` (network, timeouts, 5xx, 401/403/408/429, S3 throttling), `ffmpeg_timeout`, `ffmpeg_unavailable`, `engine_error`, `queue_unavailable`, `unexpected_error` | Message made visible again after `TRANSCRIPTION_RETRY_BASE_SECONDS × 2^(attempt-1)` (capped at `TRANSCRIPTION_RETRY_MAX_SECONDS`): 30 s, then 60 s. On the `TRANSCRIPTION_MAX_ATTEMPTS`-th receive it is dead-lettered instead |

Dead-lettering sends the original message body, unchanged, to `MQ_JOBS_DLQ`
with message attributes `FailureReason`, `FailureDetail`, `FailurePermanent`,
`ReceiveCount`, `SourceQueue`, `OriginalMessageId`, `FailedAt`, `FailedBy`,
then deletes the original. Because the body is untouched, the service's
`POST /api/v1/queues/<dlq>/redrive` replays it as a normal job. If the DLQ
send fails the original is left alone and comes back when its lease expires.

The jobs queue also carries a service-side redrive policy (same DLQ,
`max_receive_count` = `TRANSCRIPTION_MAX_ATTEMPTS`), which catches a job the
worker never got to fail — for example a pod OOM-killed mid-job. The
service dead-letters on the receive *after* the limit, so the worker's own
dead-lettering normally gets there first and attaches the reason.

A single unreadable leg (ffprobe cannot parse it) is skipped with
`leg_unreadable_skipped` so the other speakers still get a transcript.

Log lines and DLQ attributes never carry the LVS token, and every URL in
them is reduced to scheme, host, port and path — presigned query strings
and userinfo are stripped. Unexpected errors log a scrubbed traceback.

### Leases

Each receive asks for `MQ_VISIBILITY_TIMEOUT` seconds. While the job runs,
a heartbeat thread renews the lease every `MQ_HEARTBEAT_SECONDS`, following
the receipt handle the service returns (it rotates on each renewal). The
heartbeat is stopped before the job touches the message again (delete,
backoff, dead-letter, release). If the service reports the handle gone
(`lease_lost`), the worker leaves the message alone at the end of the job.

### Idempotency

Next to `transcript.json` the worker writes `transcript.job.json`:
`{jobFingerprint, state, transcriptKey, transcriptUrl, durationMs,
speakerCount, languages, updatedAt}`. The fingerprint covers the job's set
of legs (legId, participantId, kind, file name — not host or query string).
`state` is `written` once the transcript is stored and `published` once
`transcript.ready` went out. On a redelivery with the same fingerprint:

- `published` → `transcription_already_complete`, message deleted, no work;
- `written` → `transcript.ready` is published from the record without
  re-transcribing (`transcription_ready_republished`).

A different set of legs is transcribed afresh. To force a re-run of the
same job, delete `transcript.job.json`. A crash between the publish and
the `published` mark republishes once; consumers must tolerate a duplicate
`transcript.ready`.

### Shutdown

SIGTERM/SIGINT stops new receives (the in-flight long-poll returns within
`MQ_WAIT_SECONDS`). A message that arrives after the signal is handed back
untouched. A running job stops at the next leg boundary, its temp files are
removed, and its message is made visible again immediately (visibility 0)
so another worker picks it up; that costs one receive count. A job past its
last leg finishes. The leg being transcribed when the signal lands runs to
completion, so the pod's termination grace period should cover one leg's
transcription; if the pod is killed first, the lease simply expires within
`MQ_VISIBILITY_TIMEOUT` and the job is redelivered.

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

Ordering does not matter: the worker ensures its queues and their
dead-letter queues at startup (`PUT /api/v1/queues/<name>`), and again when
a receive answers `QueueDoesNotExist` (the in-memory store loses them on an
MQ restart).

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

`worker.py` is tested with in-memory fakes for the queue, storage, engine
and ffmpeg (`tests/fakes.py`): failure policy, idempotency, limits,
leases and shutdown each have their own `tests/test_worker_*.py`.
