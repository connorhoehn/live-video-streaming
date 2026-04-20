# @local-ivs/sdk-shim

AWS-IVS-shaped client that targets a local IVS-compatible cluster (this repo).
ESM, zero deps, Node 18+ (uses global `fetch`).

## Install

Local-only for now:

```bash
npm i ../sdk-shim
```

## Migration from `@aws-sdk/client-ivs`

```js
// Before (AWS SDK v3)
import { IvsClient, CreateChannelCommand } from '@aws-sdk/client-ivs';
const c = new IvsClient({ region: 'us-east-1' });
const r = await c.send(new CreateChannelCommand({ name: 'foo' }));

// After (local shim)
import { IvsClient } from '@local-ivs/sdk-shim';
const c = new IvsClient({ endpoint: 'http://localhost:3001' });
const r = await c.createChannel({ name: 'foo' });
// r => { channel: { arn, name, ingestEndpoint, playbackUrl, ... },
//        streamKey: { value, channelArn, arn, tags } }
```

The migration is **not** a 1:1 drop-in:

- No `Command` pattern, no `client.send(cmd)`. Methods are direct
  (`createChannel`, `getChannel`, `listChannels`, `deleteChannel`,
  `getStreamKey`).
- No `region`, no IAM credentials. Pass `endpoint` (default
  `http://localhost:3001`) and optionally `adminBearer`.
- Returned shapes match the AWS field names used in practice
  (`channel.arn`, `channel.ingestEndpoint`, `channel.playbackUrl`,
  `streamKey.value`), but auxiliary fields like `recordingConfigurationArn`
  and `tags` are stubbed.

## Stages (real-time)

```js
import { IvsRealTimeClient } from '@local-ivs/sdk-shim';

const rt = new IvsRealTimeClient({ endpoint: 'http://localhost:3001' });
const { stage, streamKey } = await rt.createStage({ name: 'room-1' });

const { participantToken } = await rt.createParticipantToken({
  stageArn: stage.arn,
  capabilities: ['PUBLISH', 'SUBSCRIBE'],
  duration: 60,                    // minutes (AWS-compat)
  streamKey: streamKey.value       // local-only: server requires Bearer streamKey
});
// participantToken => { token, expiresAt, capabilities, attributes, ... }
```

The `streamKey` argument on `createParticipantToken` is the one
local-only addition — the AWS API authorizes via IAM, this cluster
authorizes via the channel's stream key.

## API surface

### `IvsClient`
- `createChannel({ name })` → `{ channel, streamKey }`
- `getChannel({ arn })` → `{ channel }`
- `listChannels()` → `{ channels }`
- `deleteChannel({ arn })` → `{}`
- `getStreamKey({ arn })` → `{ streamKey }`

### `IvsRealTimeClient`
- `createStage({ name })` → `{ stage, streamKey }`
- `createParticipantToken({ stageArn, capabilities?, duration?, attributes?, streamKey? })`
  → `{ participantToken }`
