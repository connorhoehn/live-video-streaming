# transcription-worker

Python service that processes hangout-recording transcription jobs. Consumes
`transcription-jobs` from the in-cluster message-queue, fetches per-peer
mp4s from LVS, runs faster-whisper per leg, merges segments by speaker,
writes `transcript.json` to blob storage, and publishes
`transcription:transcript.ready` downstream so the platform-api summary
worker can generate a markdown summary.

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

If a future recording uses mixed-audio compose, this worker won't be able
to attribute. Either:
- Add a separate code path that runs WhisperX over the composed file, or
- Keep the per-peer compose path as the only supported transcription input.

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
| `WHISPER_MODEL` | `distil-large-v3` | tiny/base/small/medium/large-v3/distil-large-v3 |
| `WHISPER_COMPUTE_TYPE` | `int8` | int8 for CPU, fp16/fp32 for GPU paths |
| `WHISPER_BEAM_SIZE` | `5` | Lower = faster, slightly less accurate |
| `WHISPER_LANGUAGE` | empty | Empty = auto-detect |
| `HF_HOME` | `/models` | Where the model cache lives (pre-baked in image) |
| `MAX_MESSAGES_BEFORE_EXIT` | `0` | 0 = run forever; useful for graceful pod recycle |
| `LOG_LEVEL` | `INFO` | DEBUG / INFO / WARN / ERROR |

## Failure handling

- **Recoverable** (`StorageError`, `AudioError`, network timeouts): message
  NOT deleted — MQ redelivers after visibility timeout. After 3 receives
  the MQ redrive policy moves it to the DLQ.
- **Malformed payload** (missing `recordingId` or `tracks`): message
  deleted immediately to avoid an infinite loop. Look for
  `malformed_message` log lines.
- **Unexpected exceptions**: caught at the loop level. Logged with stack;
  message stays in flight (will redeliver) unless the issue is a code bug
  in which case operator should pause the worker and inspect.

## Local dev

### Running without Tilt (the usual laptop case)

Neither this worker nor the message-queue it consumes from starts with a
plain `node src/server.js` — both are Tilt resources. That is why a local
recording that opts into transcription sits on "Generating summary": the
job is published to a queue nothing is listening on, and the recording
stays there until the transcript endpoint's stall timer gives up roughly
twenty minutes later. Every other part of the chain already works.

```bash
cd services/transcription-worker
./scripts/run-local.sh --with-mq
```

That starts the message-queue on port 3004 if nothing is answering there,
waits for it, and then runs the worker as a host process. Drop `--with-mq`
if you already have a message-queue up. Add `--once` to drain a single job
and exit. `--help` lists the environment overrides.

**The port is load-bearing.** platform-api publishes to
`MESSAGE_QUEUE_URL`, which defaults to `http://localhost:3004`. A worker
pointed anywhere else is a worker on a different queue, and the recording
still stalls — with no error on either side, because both processes are
individually healthy.

Doing it by hand is three commands:

```bash
# 1. message-queue, on the port platform-api already publishes to.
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

# 3. nothing. platform-api's lvs-webhook is already the producer, and its
#    transcription-summary-consumer is already subscribed to the result.
```

Ordering does not matter: the worker creates both queues at startup, and
re-creates them on any 404 (the in-memory store loses them on an MQ
restart).

#### Verified chain, and where it stops

End-to-end on a laptop, from `recording.completed` to a served transcript,
takes about 1.5s for a 40-second single-leg recording:

```
LVS recording.completed
  → platform-api /hooks/lvs/recording   (row → transcriptStatus=pending)
  → MQ transcription-job-queued
  → this worker (OpenSuperWhisper)      (writes transcript.json beside the mp4s)
  → MQ transcription-transcript-ready
  → platform-api transcription-summary-consumer
  → GET /api/recordings/:id/transcript  → 200 with the transcript
```

The last step is where it stops on a machine with no Anthropic
credentials: the summary consumer calls an LLM to write the markdown
summary, and when that throws it marks the row `failed` — even though the
transcript itself was produced and is servable. The UI then reports the
LLM error for both panels. If you see
`Could not resolve authentication method`, the transcript is fine and only
the summary is missing.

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
