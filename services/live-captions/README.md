# live-captions

Live per-speaker transcription sidecar. Terminates the PCM webhook POSTs from
an LVS **per-participant `webhook-pcm` tap** and publishes caption events to
Redis in near-real-time.

```
running call (mediasoup)
  └─ TapManager per-participant webhook-pcm tap
       one PlainTransport → ffmpeg → 16k mono s16le pipeline PER SPEAKER
         POST /pcm  (200 ms chunks, X-Participant-Id / X-Producer-Id headers)
           └─ live-captions
                per-(channel, participant) utterance windowing (RMS silence detect)
                  → single resident faster-whisper worker (serialized, no temp files)
                    → Redis PUBLISH captions:<channelArn>
```

## Feeding it: create the tap

With a call live on `<arn>` (Bearer = stream key or admin token):

```
POST /api/channels/<arn>/taps
{
  "destination": {
    "type": "webhook-pcm",
    "url": "http://host.docker.internal:3915/pcm",
    "perParticipant": true,
    "chunkMs": 200
  }
}
```

`perParticipant: true` makes the tap run one decode pipeline per non-screen
audio producer (children converge automatically as speakers join/leave, driven
by the tap churn poller). Each chunk POST carries:

| Header             | Meaning                                  |
|--------------------|------------------------------------------|
| `X-Tap-Id`         | tap record id                            |
| `X-Channel-Arn`    | channel ARN (caption routing key)        |
| `X-Participant-Id` | speaker (producer's participantId)       |
| `X-Producer-Id`    | mediasoup producer id                    |
| `X-Sample-Rate`    | PCM sample rate (16000)                  |
| `X-Encoding`       | `pcm_s16le`                              |
| `X-Channels`       | `1`                                      |

`DELETE /api/channels/<arn>/taps/<tapId>` tears down every per-speaker
pipeline.

## What it emits

On each transcribed utterance window with non-empty text, one JSON message is
PUBLISHed to Redis channel `captions:<channelArn>`:

```json
{
  "channelArn": "arn:...:channel/abc",
  "participantId": "alice",
  "id": "alice-7",
  "seq": 7,
  "text": "so the router keeps the hash ring",
  "interim": false,
  "at": "2026-08-25T12:34:56.789Z"
}
```

`seq` is monotonic per (channel, participant); `id` is `<participantId>-<seq>`.
`interim` is always `false` today (windows are final; the field reserves room
for streaming partials later).

### Windowing

An utterance window is cut when **either**:

- ≥ `LIVE_WINDOW_SECONDS` (3.0 s) of audio is buffered for that speaker, or
- ≥ 0.5 s of trailing silence (RMS < `LIVE_SILENCE_RMS`) with ≥ 0.6 s of
  speech buffered — a natural pause flushes early.

Pure-silence windows are dropped before ASR (dead air costs nothing).

### Backpressure

One resident faster-whisper model, one worker thread, serialized inference.
If the window queue exceeds `LIVE_MAX_QUEUE_WINDOWS` (8), the **oldest**
window is dropped with a warning — live captions must stay live.

## Env vars

| Var                        | Default                    | Meaning                                   |
|----------------------------|----------------------------|-------------------------------------------|
| `LIVE_CAPTIONS_PORT`       | `3915`                     | HTTP port for `POST /pcm` (+ `/healthz`)   |
| `LIVE_WINDOW_SECONDS`      | `3.0`                      | max buffered audio before a forced cut     |
| `LIVE_SILENCE_RMS`         | `300`                      | RMS below this = silence (s16 amplitude)   |
| `LIVE_MIN_TRAILING_SILENCE`| `0.5`                      | trailing silence that flushes a window     |
| `LIVE_MIN_SPEECH`          | `0.6`                      | min buffered speech for a silence flush    |
| `LIVE_ASR_MODEL`           | `base`                     | faster-whisper model size                  |
| `LIVE_ASR_COMPUTE`         | `int8`                     | CT2 compute type                           |
| `LIVE_ASR_LANGUAGE`        | `en`                       | language hint (empty = auto-detect)        |
| `REDIS_URL`                | `redis://localhost:16379`  | Redis for caption PUBLISH                  |
| `LIVE_MAX_QUEUE_WINDOWS`   | `8`                        | ASR queue bound (drop-oldest beyond)       |

## Run it (host-mode)

```bash
cd services/live-captions
python3.11 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m src.server
```

First boot downloads the whisper model; the model is loaded once and stays
resident. Then create the tap (above) against a live call and subscribe:

```bash
redis-cli -u redis://localhost:16379 psubscribe 'captions:*'
```

## Tests

The unit suite stubs the ASR engine and the Redis publisher — neither
faster-whisper nor redis needs to be installed (both are lazy imports):

```bash
.venv/bin/pip install -r requirements-dev.txt
.venv/bin/python -m pytest tests/ -q
```

## Layout

- `src/config.py` — env-driven config (frozen dataclass, mirrors
  transcription-worker)
- `src/pcm.py` — RMS (pure python, hot path) + s16le→float32 (numpy, ASR path)
- `src/accumulator.py` — per-speaker utterance windowing
- `src/queueing.py` — drop-oldest bounded queue
- `src/asr.py` — resident faster-whisper wrapper (lazy import, no temp files)
- `src/captions.py` — caption contract + Redis publish
- `src/server.py` — stdlib ThreadingHTTPServer glue + ASR worker thread
