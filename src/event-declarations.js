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
//
// `required` discipline (audited 2026-09-07 against every emit site):
// a field is `required` ONLY when EVERY emit site sets it
// unconditionally. Anything a site can leave `undefined` is optional,
// because both transports serialize with JSON.stringify and undefined
// keys vanish off the wire. `test/event-declaration-payloads.test.js`
// pins representative payloads from each emit site against these
// schemas so producer/schema drift fails loudly.

/** @type {Array<Record<string, unknown>>} */
const declarations = [
  {
    namespace: 'sfu',
    name: 'sfu.session.created',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A WebRTC transport session has been established for a participant on a channel. Emitted once per participant per session join. Source: src/api/channels/index.js:412 (WHIP POST handler).',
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
    description: 'A WebRTC transport session has closed (transport observer "close" fired). Carries the total session duration in ms. Source: src/api/channels/index.js:434.',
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
    description: 'A producer (audio or video track) was added on a channel — the first track of a live stream going online. Emitted from the WHIP path in src/api/channels/index.js. `participantId` is left OPTIONAL defensively: the WHIP path always sets it (defaulting to `whip-<ts>` when the request names none), so a normal emit carries it.',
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
      // participantId is optional defensively, not because a normal
      // emit omits it (see the description).
      required: ['channelArn', 'kind', 'producerId'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.stream.ended',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A producer track was removed (transport observer "close" fired on the live transport). Source: the WHIP path in src/api/channels/index.js. Same `participantId` note as sfu.stream.started.',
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
      // See sfu.stream.started — participantId can be absent.
      required: ['channelArn', 'kind', 'producerId'],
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
      // fps / keyframeGapSec are always written by the emitter — `null`
      // is the "not observable" value, not an omission.
      required: ['channelArn', 'reasons', 'bitrateBps', 'fps', 'keyframeGapSec'],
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
      required: ['channelArn', 'bitrateBps', 'fps'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.stream.thumbnail.updated',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A new thumbnail snapshot was written to disk. Path is the storage-relative key; sizeBytes is the encoded JPEG/PNG size. Source: src/thumbnails/ThumbnailManager.js:266.',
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
    description: 'A recording session opened on a live stream. destination is the configured backend (local | s3 | etc.). Emitted from BOTH the single-file path (src/recording/RecordingManager.js:943) and the per-peer/multi-leg path (:2426); only the latter carries legCount.',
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
        // Per-peer path only (:2426) — the number of ffmpeg legs the
        // session opened. Absent on the single-file path (:943).
        legCount: { type: 'integer', minimum: 0 },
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
    description: 'A recording session finalized. Carries the segment manifest, the per-participant track manifest, total encoded size, total duration and the recording profile the run began under. Drained by platform-api routes/lvsWebhooks.ts into video-call-recordings. Source: src/recording/RecordingManager.js:1756.',
    tags: ['sfu', 'webhook', 'recording', 'lifecycle'],
    queue: 'sfu-recording-events',
    retention: 90 * 86400,
    dlqRetention: 365 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        recordingId: { type: 'string' },
        // The recording's own clock, ISO-8601. Added 2026-09-08. Declared
        // but NOT required: events already sitting on the durable queue
        // predate it, and failing their validation on drain would be a
        // worse bug than the one this fixes.
        //
        // Consumers previously had to synthesize these from `durationMs`
        // and their own wall clock, which made a redelivered event write a
        // DIFFERENT timestamp each time — and platform-api's recording
        // fan-out sort key is `${startedAt}#${recordingId}`, so one
        // recording ended up with two list rows 30ms apart. Sending the
        // real values makes the consumer's write idempotent in its payload.
        startedAt: { type: 'string' },
        endedAt: { type: 'string' },
        // Built at :1305 as `{ key, url, size }` — exactly three fields.
        // Always an array; EMPTY in multi-leg mode (see the segments[]
        // note at RecordingManager.js:1528) — tracks[] is the manifest
        // there.
        segments: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              key: { type: 'string' },
              url: { type: 'string' },
              size: { type: 'integer', minimum: 0 },
            },
            required: ['key', 'url', 'size'],
            additionalProperties: false,
          },
        },
        totalSize: { type: 'integer', minimum: 0 },
        durationMs: { type: 'integer', minimum: 0 },
        destination: { type: 'string' },
        // W8 — only set when the post-finalize ffmpeg thumbnail actually
        // produced a file (RecordingManager.js:1349-1377). Absent otherwise.
        thumbnailUrl: { type: 'string' },
        // NO composedUrl. The emit site used to send `record.composedUrl`,
        // a property nothing ever assigns, so the key never reached the
        // wire; it was removed from RecordingManager.js:1756 on
        // 2026-09-07 rather than left as an advertised field that could
        // not be populated. Compose finishes after this webhook and
        // reports itself on `sfu.recording.compose.completed`
        // (streamEventsHub) or via
        // GET /api/channels/:arn/recordings/:id/composed-url-current.
        // NOTE for the catalog side: event-catalog's own
        // sfu.recording.completed still lists composedUrl as an OPTIONAL
        // property, so dropping it here stays compatible — but that
        // declaration and platform-api's lvsWebhooks.ts read of it are
        // both describing a field that has never existed on the wire.
        // R3 — per-leg track manifest. Only present when the session ran
        // in multi-leg mode (:1523); absent for single-file recordings.
        // `key` / `url` are null when the leg produced no uploadable file.
        tracks: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              legId: { type: 'string' },
              participantId: { type: ['string', 'null'] },
              videoProducerId: { type: ['string', 'null'] },
              audioProducerId: { type: ['string', 'null'] },
              file: { type: ['string', 'null'] },
              key: { type: ['string', 'null'] },
              url: { type: ['string', 'null'] },
              size: { type: 'integer', minimum: 0 },
              startedAtMs: { type: 'integer', minimum: 0 },
              endedAtMs: { type: 'integer', minimum: 0 },
              endReason: { type: 'string' },
              durationMs: { type: 'integer', minimum: 0 },
              kind: { type: 'string', enum: ['av', 'video', 'audio'] },
            },
            required: ['kind'],
            additionalProperties: true,
          },
        },
        // Wave 3 / ADR-002 — canonical recording-shape identifier plus the
        // registry version snapshotted at recording-start. Both are
        // resolved unconditionally at :1755 (resolveRecordingProfile
        // always returns a concrete profile).
        recordingProfile: { type: 'string' },
        profileVersion: { type: 'integer', minimum: 0 },
        // Denormalized legacy flags — kept for one release window so older
        // lvsWebhooks consumers keep working. Coerced with `=== true`, so
        // always a boolean.
        composePerPeer: { type: 'boolean' },
        transcribe: { type: 'boolean' },
      },
      required: [
        'channelArn', 'recordingId', 'segments', 'totalSize', 'durationMs', 'destination',
        'recordingProfile', 'profileVersion', 'composePerPeer', 'transcribe',
      ],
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

  {
    namespace: 'sfu',
    name: 'sfu.participant.publish-revoked',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A participant may no longer publish on the channel (POST /api/channels/:arn/participants/:participantId/revoke-publish, src/api/channels/participants.js). Its publisher transports are closed on every pod and a later WHIP with any token naming it is refused with 403; its viewer transports and stage socket stay up. Emitted once, by the pod that handled the request, only when the permission changed: as a webhook (`participant.publish-revoked`, EventBridge detail-type "IVS Stage Update") and as a stage-socket frame of the same type and payload.',
    tags: ['sfu', 'webhook', 'participant', 'moderation'],
    queue: 'sfu-participant-events',
    retention: 7 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        participantId: { type: 'string' },
        // The participant's app user id, when its token or session record
        // names one.
        userId: { type: 'string' },
        // The caller's reason, when given.
        reason: { type: 'string' },
      },
      required: ['channelArn', 'participantId'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.participant.publish-granted',
    transport: 'durable',
    producer: SFU_PRODUCER,
    description: 'A participant may publish on the channel again, or is promoted to publisher (POST /api/channels/:arn/participants/:participantId/grant-publish, src/api/channels/participants.js). Replaces a revocation; a /api/sessions participant\'s token refresh then mints a publisher token. Emitted once, by the pod that handled the request, only when the permission changed: as a webhook (`participant.publish-granted`, EventBridge detail-type "IVS Stage Update") and as a stage-socket frame of the same type and payload.',
    tags: ['sfu', 'webhook', 'participant', 'moderation'],
    queue: 'sfu-participant-events',
    retention: 7 * 86400,
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        participantId: { type: 'string' },
        userId: { type: 'string' },
        reason: { type: 'string' },
      },
      required: ['channelArn', 'participantId'],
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
    description: 'A mediasoup Producer was created on the cluster. Emitted from the WHIP path (src/api/channels/index.js), which also stamps displayName / userId / initial producer state, and sets isPiped:false — cross-pod pipes are NOT published on this bus: MeshPipeManager emits `producerPiped` / `producerUnpiped` on its own in-process EventEmitter (src/mesh/MeshPipeManager.js:829, :846) with `sourceNodeId` + `originalProducerId`, and those never reach streamEventsHub.',
    tags: ['sfu', 'control-plane', 'producer'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        producerId: { type: 'string' },
        kind: { type: 'string', enum: ['audio', 'video'] },
        // Optional defensively — see sfu.stream.started. The WHIP path
        // resolves it (from the query, or `whip-<ts>`).
        participantId: { type: 'string' },
        // JWT `displayName` claim — undefined when the publisher token
        // carries no name.
        displayName: { type: 'string' },
        // JWT `sub` (app user id) — WHIP path only, and only when the
        // token carries it.
        userId: { type: 'string' },
        // The publishing token's own `participantId` claim, when the token
        // also names a user (`sub`): the seat recording binds legs to.
        tokenParticipantId: { type: 'string' },
        // The token's participant attributes (string map, at most 1 KB,
        // bounded at mint) — only when the token carries some.
        attributes: { type: 'object', additionalProperties: { type: 'string' } },
        // Always false today; the WHIP path hardcodes it.
        isPiped: { type: 'boolean' },
        // Producer-state envelope replayed alongside the add so
        // late-joiners see current mute without waiting for a PATCH.
        // WHIP path only (index.js:620, defaults to { muted: false }).
        state: {
          type: 'object',
          properties: { muted: { type: 'boolean' } },
          required: ['muted'],
          additionalProperties: true,
        },
      },
      required: ['channelArn', 'producerId', 'kind', 'isPiped'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.producer.removed',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'A mediasoup Producer was closed — the underlying producer observer fired "close". Emitted from the WHIP path in src/api/channels/index.js. Carries exactly { producerId, kind, participantId }: no isPiped and no sourceNode. Cross-pod pipe teardown is the in-process `producerUnpiped` EventEmitter signal (MeshPipeManager.js:846), not this event.',
    tags: ['sfu', 'control-plane', 'producer'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        producerId: { type: 'string' },
        kind: { type: 'string', enum: ['audio', 'video'] },
        // Optional defensively — see sfu.producer.added.
        participantId: { type: 'string' },
      },
      required: ['channelArn', 'producerId', 'kind'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.recording.state.changed',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'Recording started or stopped for a channel. Pushed onto the per-channel stream-events bus so stage-WS subscribers (gateway HangoutOverlay) can drop their GET /:arn/recording poll. All four emit sites go through _emitStateChange (src/recording/RecordingManager.js:501): single-file start (:948), per-peer start (:2433), finalize (:1837) and the zero-track prune (:1644). Only the prune carries pruned + reason.',
    tags: ['sfu', 'control-plane', 'recording'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        isRecording: { type: 'boolean' },
        recordingId: { type: 'string' },
        startedAt: { type: 'string', format: 'date-time' },
        // Prune path only (:1644): the recording captured nothing
        // playable, was deleted, and no completion webhook will follow.
        pruned: { type: 'boolean' },
        reason: { type: 'string' },
      },
      // recordingId + startedAt are set by all four emit sites.
      required: ['channelArn', 'isRecording', 'recordingId', 'startedAt'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.timed.metadata',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'Timed metadata for WebRTC viewers (AWS IVS PutMetadata): one frame per accepted POST /api/channels/:arn/timed-metadata, emitted by src/api/channels/timedMetadata.js on the stream-events bus, so stage-WS subscribers on every pod receive it whether or not the channel has HLS output. `payload` is the raw string (HLS viewers get the same entry as a percent-encoded EXT-X-DATERANGE); `startDate` is the moment it applies to (the call time, or the request\'s `when`), which can be up to the retention window ahead of now. `id` matches the DATERANGE ID.',
    tags: ['sfu', 'control-plane', 'timed-metadata'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        id: { type: 'string' },
        payload: { type: 'string' },
        startDate: { type: 'string', format: 'date-time' },
      },
      required: ['channelArn', 'id', 'payload', 'startDate'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.active-speaker.changed',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'The dominant speaker of a stage changed, as chosen by the mediasoup ActiveSpeakerObserver for the room. Emitted only on change, from ActiveSpeakerManager._recomputeDominant and _dropRoom (src/managers/ActiveSpeakerManager.js), on the pod where the audio producers were published. participantId / producerId are both null when nobody is dominant (the dominant producer closed or was muted, or the room stopped being observed). Screen-share audio (`<pid>:screen`) is never a candidate. Live-only on the stage WS: never gap-replayed; stageWsServer briefs a newly subscribed socket with the current speaker instead.',
    tags: ['sfu', 'control-plane', 'audio', 'active-speaker'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        participantId: { type: ['string', 'null'] },
        producerId: { type: ['string', 'null'] },
        // Present only when the publisher's token carried a user id
        // (WHIP appData.userId).
        userId: { type: 'string' },
      },
      required: ['channelArn', 'participantId', 'producerId'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.audio.level',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'Per-participant audio levels for a stage, from the room\'s mediasoup AudioLevelObserver. At most one frame per observer interval (LVS_AUDIO_LEVEL_INTERVAL_MS, default 500, floor 350), only producers above LVS_AUDIO_LEVEL_THRESHOLD_DBOV (default -60), loudest first, capped at LVS_AUDIO_LEVEL_MAX_ENTRIES (default 10); paused (muted) producers and screen-share audio are excluded. An empty `levels` array is the "nobody speaking" transition, sent once. `volume` is averaged dBov (-127..0); `level` is the same value as linear amplitude 0..1, the scale of RTCInboundRtpStreamStats.audioLevel. Emitted from ActiveSpeakerManager._emitLevels and _dropRoom (src/managers/ActiveSpeakerManager.js). Live-only on the stage WS: never gap-replayed.',
    tags: ['sfu', 'control-plane', 'audio', 'active-speaker'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        levels: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              // Null only for a producer created without any participant
              // identity, which no current publish path does.
              participantId: { type: ['string', 'null'] },
              producerId: { type: 'string' },
              volume: { type: 'integer', minimum: -127, maximum: 0 },
              level: { type: 'number', minimum: 0, maximum: 1 },
            },
            required: ['participantId', 'producerId', 'volume', 'level'],
            additionalProperties: false,
          },
        },
      },
      required: ['channelArn', 'levels'],
      additionalProperties: false,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.viewer-count.changed',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'The cluster-wide viewer count of a channel changed: committed WHEP viewer transports (one per viewer key) plus HLS viewers estimated as distinct manifest pollers within a sliding window, summed over every pod\'s entry in Redis (src/services/viewerCounts.js). At most one frame per channel per tick (LVS_VIEWER_COUNT_INTERVAL_MS, default 2000), only when the value moved by at least one display step; from 1000 up the value is rounded to three significant figures and `approximate` is true. Each pod pushes it straight to its own stage sockets (frame type `viewer-count.changed`; a newly subscribed socket is briefed with the current value) and chat sockets (EVENT `viewer-count:changed`, Attributes { ViewerCount, Approximate } as strings); it does not travel through StreamEventsHub and is never gap-replayed.',
    tags: ['sfu', 'control-plane', 'viewers'],
    channel: 'stream-events',
    schema: {
      type: 'object',
      properties: {
        channelArn: { type: 'string' },
        viewerCount: { type: 'integer', minimum: 0 },
        approximate: { type: 'boolean' },
      },
      required: ['channelArn', 'viewerCount', 'approximate'],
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
  //
  // DISCRIMINATORS USE `enum`, NOT `const` (fixed 2026-09-07). Every
  // frame below is pinned to one literal `Type` / `type`. That was
  // written as `const: 'MESSAGE'`, which reads correctly but enforces
  // nothing: the validator these declarations are graded by —
  // distributed-core's JsonSchemaValidator, the one the event-catalog
  // server runs on ingest — implements `enum` and has no `const`
  // keyword at all (JsonSchemaValidator.js:164). A frame with
  // `Type: 'ANYTHING'` validated clean. event-catalog's own copy of
  // these events declares `enum: ['MESSAGE']`, so the two sides also
  // fingerprinted differently for the same wire shape.



  {
    namespace: 'sfu',
    name: 'sfu.chat.message',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'A chat message was sent by a participant. IVS Chat wire-protocol shape (PascalCase keys). Persisted by ChatHub before fanout. Source: src/chat/ChatHub.js:207-217.',
    tags: ['sfu', 'chat', 'ivs-parity'],
    schema: {
      type: 'object',
      properties: {
        Type: { type: 'string', enum: ['MESSAGE'] },
        Id: { type: 'string' },
        RequestId: { type: 'string' },
        Sender: {
          type: 'object',
          properties: {
            UserId: { type: 'string' },
            Attributes: { type: 'object', additionalProperties: true },
          },
          required: ['UserId', 'Attributes'],
          // Loose like the parent object — this is the IVS Chat wire
          // shape and is republished verbatim from peer pods.
          additionalProperties: true,
        },
        Content: { type: 'string' },
        Attributes: { type: 'object', additionalProperties: true },
        SendTime: { type: 'string', format: 'date-time' },
      },
      // Attributes / Sender.Attributes are always written (`|| {}` at
      // ChatHub.js:212-216). RequestId is the only optional key — it is
      // undefined unless the client supplied one.
      required: ['Type', 'Id', 'Sender', 'Content', 'Attributes', 'SendTime'],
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
        Type: { type: 'string', enum: ['MESSAGE_DELETED'] },
        Id: { type: 'string' },
        Reason: { type: 'string' },
        DeleteTime: { type: 'string', format: 'date-time' },
      },
      // Reason is always present — the emitter coerces with `reason || ''`.
      required: ['Type', 'Id', 'Reason', 'DeleteTime'],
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
        Type: { type: 'string', enum: ['USER_DISCONNECTED'] },
        UserId: { type: 'string' },
        Reason: { type: 'string' },
        DisconnectTime: { type: 'string', format: 'date-time' },
      },
      // Reason is always present — coerced with `reason || ''`.
      required: ['Type', 'UserId', 'Reason', 'DisconnectTime'],
      additionalProperties: true,
    },
  },
  {
    namespace: 'sfu',
    name: 'sfu.chat.event',
    transport: 'signal',
    producer: SFU_PRODUCER,
    description: 'IVS SendEvent-shaped frame on the chat bus; today chat:pinned / chat:unpinned from ChatHub.pinMessage/unpinMessage.',
    tags: ['sfu', 'chat', 'ivs-parity'],
    schema: {
      type: 'object',
      properties: {
        Type: { type: 'string', enum: ['EVENT'] },
        Id: { type: 'string' },
        EventName: { type: 'string' },
        // IVS event attributes are a string-to-string map; ChatHub sends
        // nested values (the pinned message's attributes) as JSON strings.
        Attributes: { type: 'object', additionalProperties: { type: 'string' } },
        SendTime: { type: 'string', format: 'date-time' },
        RequestId: { type: 'string' },
      },
      required: ['Type', 'Id', 'EventName', 'Attributes', 'SendTime'],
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
        type: { type: 'string', enum: ['user.banned'] },
        userId: { type: 'string' },
        reason: { type: 'string' },
        durationSeconds: { type: ['integer', 'null'], minimum: 0 },
      },
      // Both are always written by chatBans.js:44 — `reason || ''` and
      // `durationSeconds || null`.
      required: ['type', 'userId', 'reason', 'durationSeconds'],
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
        type: { type: 'string', enum: ['user.unbanned'] },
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
