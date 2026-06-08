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
