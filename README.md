# live-video-streaming

A self-hosted video backend built on mediasoup, for live broadcasts and multi-party
calls. It runs one or more SFU nodes behind an HTTP and WebSocket API shaped like AWS
IVS: channels, stream keys, WHIP and WHEP, HLS playback, recording, chat and timed
metadata. A viewer on one node can watch a publisher on another.

It is for teams that want calls or streaming inside their own app without a hosted
video provider. It is not a meeting product: you bring the user interface, and nothing
in the media path uses AWS.

## Paste this into Claude or Codex

```text
Set up https://github.com/connorhoehn/live-video-streaming on this machine.

1. Check that Node 20 or newer, npm, Docker, ffmpeg, Python 3 and a C++ compiler are
   installed, and that ports 3010 and 6377 are free. Tell me what is missing before
   you install anything.
2. git clone https://github.com/connorhoehn/live-video-streaming.git, then run
   "npm ci" in it. Everything it installs is public: no GitHub account, SSH key or
   token is needed. The first install takes a few minutes.
3. Start Redis: docker run -d --name lvs-redis -p 127.0.0.1:6377:6379 redis:7-alpine
4. Set ADMIN_TOKEN to the output of "openssl rand -hex 16", keep it out of git, and
   start one node in the background with "npm run dev:single".
5. Verify: http://localhost:3010/api/health returns "status":"ok", and
   POST http://localhost:3010/api/channels with "Authorization: Bearer $ADMIN_TOKEN"
   and {"name":"demo"} returns a channel with a streamKey. Health answers even when
   Redis is down, so the second check is the one that counts.
6. Run "npm test".

Report the channel's ingest and playback URLs, any failing test, and how to stop the
node and Redis. Don't deploy anything or create cloud resources.
```

## By hand

```bash
git clone https://github.com/connorhoehn/live-video-streaming.git
cd live-video-streaming
npm ci
docker run -d --name lvs-redis -p 127.0.0.1:6377:6379 redis:7-alpine
export ADMIN_TOKEN=$(openssl rand -hex 16)
npm run dev:single        # http://localhost:3010
```

Running several nodes, the Kubernetes setup and the tests are in
[docs/development.md](docs/development.md).

## Example

Create a channel, in a second terminal with the same `ADMIN_TOKEN`:

```bash
curl -s -X POST http://localhost:3010/api/channels \
  -H "Authorization: Bearer $ADMIN_TOKEN" -H 'Content-Type: application/json' \
  -d '{"name":"demo"}'
```

```json
{ "arn": "arn:local:ivs:channel/aef3184d-…", "name": "demo", "streamKey": "sk_…",
  "ingestEndpoint": "http://localhost:3010/api/channels/…/whip",
  "playbackUrl": "http://localhost:3010/api/channels/…/whep" }
```

Publish to `ingestEndpoint` with any WHIP client, using the stream key as the bearer
token, and play `playbackUrl` with any WHEP client. In a browser, use
[`lvs-client`](packages/lvs-client/README.md) or its React hooks,
[`lvs-react`](packages/lvs-react/README.md).

The server refuses to start with a guessable admin token. Before exposing it, read
[docs/adopting-lvs.md](docs/adopting-lvs.md); every setting is in
[docs/CONFIGURATION.md](docs/CONFIGURATION.md). It works with `realtime-examples` and
`agent-portal`.

## License

MIT, see [LICENSE](LICENSE).
