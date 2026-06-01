// SFU cross-service event declarations.
//
// Registers the SFU's webhook + control-plane + chat-bus events with
// event-catalog at boot. This is the LVS-side counterpart to
// event-catalog's Phase E2.3 — declaring what the SFU emits so other
// services can discover the contract, and so future schema evolution
// is compat-gated.
//
// Today these events do NOT flow through `catalog.publish()`. They
// continue to ship through `webhookDispatcher` (HTTP POST),
// `StreamEventsHub` (WS + cluster pubsub), and the `chat-bus:*` Redis
// channels respectively. Registration here is for discovery, topology,
// and forward-compatible schema gating. When the SFU later adopts the
// catalog publish path, the schemas already match.
//
// Registration is best-effort: a missing or unreachable EVENT_CATALOG_URL
// must not block boot. The SFU is operational without the catalog;
// catalog registration is observability.

const SFU_PRODUCER = 'sfu-cluster';

// ── Webhook (durable) events ───────────────────────────────────────────
//
// Emitted via `webhookDispatcher.emit(channelArn, type, data)` and
// delivered as HTTP POST in the native envelope
// `{ id, type, channelArn, occurredAt, data }`. Schemas describe the
// LOGICAL payload that a `catalog.publish()` caller would supply if
// migration happens — `channelArn` joins the per-event `data` fields.

/** @type {Array<Record<string, unknown>>} */
const declarations = [
  {
    namespace: 'sfu',
    name: 'sfu.session.created',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A WebRTC transport session has been established for a participant on a channel. Emitted once per participant per session join. Source: src/api/channels/index.js:94.',
    tags: ['sfu', 'webhook', 'session', 'lifecycle'],
    queue: 'sfu-session-events',
    retention: 7 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        sessionId: { type: 'string' },
        participantId: { type: 'string' },
      },
      required: ['channelArn', 'sessionId', 'participantId'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.session.ended',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A WebRTC transport session has closed (transport observer "close" fired). Carries the total session duration in ms. Source: src/api/channels/index.js:99.',
    tags: ['sfu', 'webhook', 'session', 'lifecycle'],
    queue: 'sfu-session-events',
    retention: 7 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        sessionId: { type: 'string' },
        participantId: { type: 'string' },
        durationMs: { type: 'integer', minimum: 0 },
      },
      required: ['channelArn', 'sessionId', 'participantId', 'durationMs'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.stream.started',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A producer (audio or video track) was added on a channel — the first track of a live stream going online. Emitted from src/api/channels/transports.js:122 and src/api/channels/index.js:149.',
    tags: ['sfu', 'webhook', 'stream', 'lifecycle'],
    queue: 'sfu-stream-events',
    retention: 30 * 86400,
    dlqRetention: 90 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        participantId: { type: 'string' },
        kind: { type: 'string', enum: ['audio', 'video'] },
        producerId: { type: 'string' },
      },
      required: ['channelArn', 'participantId', 'kind', 'producerId'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.stream.ended',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A producer track was removed (transport observer "close" fired on the live transport). Source: src/api/channels/transports.js:127 and src/api/channels/index.js:152.',
    tags: ['sfu', 'webhook', 'stream', 'lifecycle'],
    queue: 'sfu-stream-events',
    retention: 30 * 86400,
    dlqRetention: 90 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        participantId: { type: 'string' },
        kind: { type: 'string', enum: ['audio', 'video'] },
        producerId: { type: 'string' },
      },
      required: ['channelArn', 'participantId', 'kind', 'producerId'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.stream.health.degraded',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'Stream health metrics fell below thresholds (bitrate / fps / keyframe gap). Reasons enumerates the specific predicates that tripped. Source: src/services/streamHealthMonitor.js:99.',
    tags: ['sfu', 'webhook', 'stream', 'health'],
    queue: 'sfu-stream-events',
    retention: 30 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        reasons: { type: 'array', items: { type: 'string' }, minItems: 1 },
        bitrateBps: { type: 'integer', minimum: 0 },
        fps: { type: ['number', 'null'] },
        keyframeGapSec: { type: ['number', 'null'] },
      },
      required: ['channelArn', 'reasons', 'bitrateBps'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.stream.health.recovered',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'Stream health returned to nominal after a previous degraded state. Source: src/services/streamHealthMonitor.js:111.',
    tags: ['sfu', 'webhook', 'stream', 'health'],
    queue: 'sfu-stream-events',
    retention: 30 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        bitrateBps: { type: 'integer', minimum: 0 },
        fps: { type: ['number', 'null'] },
      },
      required: ['channelArn', 'bitrateBps'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.stream.thumbnail.updated',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A new thumbnail snapshot was written to disk. Path is the storage-relative key; sizeBytes is the encoded JPEG/PNG size. Source: src/thumbnails/ThumbnailManager.js:254.',
    tags: ['sfu', 'webhook', 'stream', 'thumbnail'],
    queue: 'sfu-stream-events',
    retention: 7 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        path: { type: 'string' },
        sizeBytes: { type: 'integer', minimum: 0 },
      },
      required: ['channelArn', 'path', 'sizeBytes'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.recording.started',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A recording session opened on a live stream. destination is the configured backend (local | s3 | etc.). Source: src/recording/RecordingManager.js:445.',
    tags: ['sfu', 'webhook', 'recording', 'lifecycle'],
    queue: 'sfu-recording-events',
    retention: 90 * 86400,
    dlqRetention: 365 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        recordingId: { type: 'string' },
        startedAt: { type: 'string', format: 'date-time' },
        destination: { type: 'string' },
      },
      required: ['channelArn', 'recordingId', 'startedAt', 'destination'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.recording.completed',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A recording session finalized. Carries the segment manifest, total encoded size, and total duration. Source: src/recording/RecordingManager.js:633.',
    tags: ['sfu', 'webhook', 'recording', 'lifecycle'],
    queue: 'sfu-recording-events',
    retention: 90 * 86400,
    dlqRetention: 365 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        recordingId: { type: 'string' },
        segments: {
          type: 'array',
          items: { type: 'object', additionalProperties: true },
        },
        totalSize: { type: 'integer', minimum: 0 },
        durationMs: { type: 'integer', minimum: 0 },
        destination: { type: 'string' },
      },
      required: ['channelArn', 'recordingId', 'segments', 'totalSize', 'durationMs', 'destination'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.channel.created',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A new IVS-style channel was created via POST /api/channels. type is one of STANDARD | BASIC | ADVANCED_HD | ADVANCED_SD. Source: src/api/channels/index.js:493.',
    tags: ['sfu', 'webhook', 'channel', 'lifecycle'],
    queue: 'sfu-channel-events',
    retention: 365 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        name: { type: 'string' },
        type: { type: 'string' },
      },
      required: ['channelArn', 'name', 'type'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.channel.updated',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A field on an existing channel was mutated. The "field" string names which configuration changed (e.g. recordingConfiguration, webhookUrl). Source: src/api/channels/index.js:589, 616.',
    tags: ['sfu', 'webhook', 'channel', 'lifecycle'],
    queue: 'sfu-channel-events',
    retention: 365 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        field: { type: 'string' },
      },
      required: ['channelArn', 'field'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.channel.deleted',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A channel was hard-deleted via DELETE /api/channels/:arn. Empty data field; channelArn identifies the removed channel. Source: src/api/channels/index.js:660.',
    tags: ['sfu', 'webhook', 'channel', 'lifecycle'],
    queue: 'sfu-channel-events',
    retention: 365 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
      },
      required: ['channelArn'],
      additionalProperties: false,
    },
  },

  // ── SFU control-plane (signal) events ────────────────────────────────
  //
  // Emitted via `streamEventsHub.emit(channelArn, type, data)` and
  // fanned out cluster-wide on the Redis pubsub topic `stream-events`.
  // The hub wraps payloads in
  // `{ type, channelArn, occurredAt, sourceNodeId, data }`; the schema
  // below represents the LOGICAL payload (`channelArn` + per-event data
  // fields) — the wire envelope is the hub's concern.
  //
  // `participant.joined` / `participant.left` are NOT included: those
  // are Socket.IO room-scoped events delivered to per-client sockets,
  // not service-to-service. They don't belong on the signal bus.

  {
    namespace: 'sfu',
    name: 'sfu.producer.added',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'A mediasoup Producer was created on the cluster — either locally (isPiped=false) or by accepting a pipe from another pod (isPiped=true). Emitted from src/api/channels/index.js + src/api/channels/transports.js; cross-pod pipes are accepted via MeshPipeManager.handleRemoteProduce (PeerMessaging dispatcher).',
    tags: ['sfu', 'control-plane', 'producer'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        producerId: { type: 'string' },
        kind: { type: 'string', enum: ['audio', 'video'] },
        participantId: { type: 'string' },
        isPiped: { type: 'boolean' },
        sourceNode: { type: 'string' },
        originalProducerId: { type: 'string' },
      },
      required: ['channelArn', 'producerId', 'kind', 'participantId'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.producer.removed',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'A mediasoup Producer was closed. Emitted when the underlying transport observer fires "close". Source: src/api/channels/index.js + src/api/channels/transports.js + MeshPipeManager.handleRemoteProduce for cross-pod pipes.',
    tags: ['sfu', 'control-plane', 'producer'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        producerId: { type: 'string' },
        kind: { type: 'string', enum: ['audio', 'video'] },
        participantId: { type: 'string' },
        isPiped: { type: 'boolean' },
        sourceNode: { type: 'string' },
      },
      required: ['channelArn', 'producerId', 'kind', 'participantId'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.recording.state.changed',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'Recording started or stopped for a channel. Pushed onto the per-channel stream-events bus so stage-WS subscribers (gateway HangoutOverlay) can drop their GET /:arn/recording poll. Source: src/recording/RecordingManager.js startRecording (isRecording=true) + stopRecording (isRecording=false).',
    tags: ['sfu', 'control-plane', 'recording'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        isRecording: { type: 'boolean' },
        recordingId: { type: 'string' },
        startedAt: { type: 'string', format: 'date-time' },
      },
      required: ['channelArn', 'isRecording'],
      additionalProperties: false,
    },
  },

  // ── Chat-bus (signal) events ─────────────────────────────────────────
  //
  // Emitted on Redis channel `chat-bus:{channelArn}` for cross-pod
  // propagation of chat / moderation state. Two wire conventions coexist
  // here BY DESIGN, not by drift:
  //
  //   * ChatHub.js (message / message_deleted / user_disconnected) uses
  //     IVS Chat wire-protocol PascalCase (Type, Id, Sender, Content,
  //     SendTime, etc.) — these payloads are ALSO broadcast directly to
  //     IVS-style WebSocket clients via /api/channels/:arn/chat, so
  //     reshaping them breaks IVS parity. See LVS CLAUDE.md "IVS parity
  //     surface" — this repo is the IVS replacement target.
  //
  //   * chatBans.js (user.banned / user.unbanned) uses lowercase `type`,
  //     internal cross-pod sync only — not part of the IVS Chat
  //     surface, no client visible.
  //
  // Schemas reflect the actual wire shape per emitter. See
  // docs/handoffs/<date>-chat-bus-architecture.md (in event-catalog) for
  // the open architectural question on whether ban events should move
  // to a separate internal channel rather than sharing chat-bus:*.

  {
    namespace: 'sfu',
    name: 'sfu.chat.message',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'A chat message was sent by a participant. IVS Chat wire-protocol shape (PascalCase keys). Persisted by ChatHub before fanout. Source: src/chat/ChatHub.js:208.',
    tags: ['sfu', 'chat', 'ivs-parity'],
    schema: {
      type: 'object',
      properties: {
        Type: { type: 'string', const: 'MESSAGE' },
        Id: { type: 'string' },
        RequestId: { type: 'string' },
        Sender: {
          type: 'object',
          properties: {
            UserId: { type: 'string' },
            Attributes: { type: 'object', additionalProperties: true },
          },
          required: ['UserId'],
        },
        Content: { type: 'string' },
        Attributes: { type: 'object', additionalProperties: true },
        SendTime: { type: 'string', format: 'date-time' },
      },
      required: ['Type', 'Id', 'Sender', 'Content', 'SendTime'],
      additionalProperties: true,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.chat.message_deleted',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'A previously sent chat message was deleted by a moderator. IVS Chat wire-protocol shape. Source: src/chat/ChatHub.js:228.',
    tags: ['sfu', 'chat', 'ivs-parity'],
    schema: {
      type: 'object',
      properties: {
        Type: { type: 'string', const: 'MESSAGE_DELETED' },
        Id: { type: 'string' },
        Reason: { type: 'string' },
        DeleteTime: { type: 'string', format: 'date-time' },
      },
      required: ['Type', 'Id', 'DeleteTime'],
      additionalProperties: true,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.chat.user_disconnected',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'A user was forcibly disconnected from a chat channel by a moderator. IVS Chat wire-protocol shape. Subscribers on other pods close any local sockets for the named user. Source: src/chat/ChatHub.js:240; consumer at src/chat/ChatHub.js:137.',
    tags: ['sfu', 'chat', 'moderation', 'ivs-parity'],
    schema: {
      type: 'object',
      properties: {
        Type: { type: 'string', const: 'USER_DISCONNECTED' },
        UserId: { type: 'string' },
        Reason: { type: 'string' },
        DisconnectTime: { type: 'string', format: 'date-time' },
      },
      required: ['Type', 'UserId', 'DisconnectTime'],
      additionalProperties: true,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.chat.user.banned',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'A user was banned from chat on a channel — internal cross-pod propagation, NOT part of the IVS Chat wire-protocol. Lowercase `type` (matches platform default). Source: src/api/channels/chatBans.js:44.',
    tags: ['sfu', 'chat', 'moderation', 'internal'],
    schema: {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'user.banned' },
        userId: { type: 'string' },
        reason: { type: 'string' },
        durationSeconds: { type: ['integer', 'null'], minimum: 0 },
      },
      required: ['type', 'userId'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.chat.user.unbanned',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'A previously banned user was unbanned — internal cross-pod propagation. Lowercase `type`. Source: src/api/channels/chatBans.js:90.',
    tags: ['sfu', 'chat', 'moderation', 'internal'],
    schema: {
      type: 'object',
      properties: {
        type: { type: 'string', const: 'user.unbanned' },
        userId: { type: 'string' },
      },
      required: ['type', 'userId'],
      additionalProperties: false,
    },
  },
];

/**
 * Register the SFU declarations with a remote event-catalog server.
 *
 * Best-effort: returns silently on any failure so missing or unreachable
 * catalog never blocks SFU boot. Re-callable safely — POST /api/events/bulk
 * is idempotent on (eventName, schema).
 *
 * @param {string|undefined} catalogUrl  EVENT_CATALOG_URL (e.g. http://event-catalog:3010)
 * @param {import('pino').Logger} logger  Pino logger child.
 * @returns {Promise<void>}
 */
async function registerWithCatalog(catalogUrl, logger) {
  if (!catalogUrl) {
    logger.info('EVENT_CATALOG_URL not set, skipping event-catalog registration');
    return;
  }
  const url = `${catalogUrl.replace(/\/$/, '')}/api/events/bulk`;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ serviceName: SFU_PRODUCER, events: declarations }),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      logger.warn({ status: res.status, body: text.slice(0, 200), url }, 'event-catalog registration failed (non-2xx)');
      return;
    }
    const body = await res.json().catch(() => ({}));
    logger.info({ count: body.count ?? declarations.length, url }, 'event-catalog registration complete');
  } catch (err) {
    logger.warn({ err: err.message, url }, 'event-catalog registration error (continuing boot)');
  }
}

module.exports = { declarations, registerWithCatalog, SFU_PRODUCER };
