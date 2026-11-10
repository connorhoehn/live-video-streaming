'use strict';

/**
 * Producer/schema drift guard for src/event-declarations.js.
 *
 * The declarations are the SFU's public contract, but nothing used to hold
 * them against what the SFU actually emits — and they drifted badly (the
 * 2026-09-07 cross-repo audit found `sfu.recording.completed` rejecting its
 * own producer's payload under `additionalProperties: false`, and
 * `sfu.producer.added` declaring two fields that live on MeshPipeManager's
 * private EventEmitter and never reach streamEventsHub).
 *
 * This file pins one fixture per EMIT SITE — not per event — copied literally
 * from the producer code, and validates each against the declaration using
 * the same JSON-Schema validator the event-catalog server runs
 * (`Registry.validate`). Every fixture is round-tripped through JSON first,
 * because both transports serialize with JSON.stringify: a key whose value is
 * `undefined` at the emit site simply is not on the wire, and the schema must
 * not require it.
 *
 * Adding a field at an emit site without adding it here (or to the schema)
 * fails this test. That is the point.
 *
 * Fixture provenance is in each `site` string — keep them accurate.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { declarations } = require('../src/event-declarations');
const { Registry } = require('@connorhoehn/event-catalog');

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// Both transports JSON-serialize before the payload leaves the process
// (webhookDispatcher._deliver -> JSON.stringify; StreamEventsHub /
// chat-bus -> redis publish of a JSON string). Undefined-valued keys are
// therefore invisible to any consumer, and must not be `required`.
const onWire = (obj) => JSON.parse(JSON.stringify(obj));

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/abc123';

/**
 * One entry per emit site. `payload` is the LOGICAL payload the declaration
 * describes: the envelope's channelArn joined onto the per-event data object,
 * exactly as event-declarations.js documents.
 */
const FIXTURES = [
  // ── Webhook (durable) ────────────────────────────────────────────────
  {
    event: 'sfu.session.created',
    site: 'api/channels/index.js:412 — WHIP POST, participantId always defaulted to `whip-<ts>`',
    payload: { channelArn: ARN, sessionId: 'tr-1', participantId: 'whip-1757000000000' },
  },
  {
    event: 'sfu.session.ended',
    site: 'api/channels/index.js:434 — transport observer close',
    payload: { channelArn: ARN, sessionId: 'tr-1', participantId: 'member-1', durationMs: 42_000 },
  },
  {
    event: 'sfu.stream.started',
    site: 'api/channels/index.js:641 — WHIP path, participantId present',
    payload: { channelArn: ARN, participantId: 'member-1', kind: 'video', producerId: 'p-1' },
  },
  {
    event: 'sfu.stream.ended',
    site: 'api/channels/index.js:644 — producer observer close',
    payload: { channelArn: ARN, participantId: 'member-1', kind: 'video', producerId: 'p-1' },
  },
  {
    event: 'sfu.stream.health.degraded',
    site: 'services/streamHealthMonitor.js:99 — fps/keyframeGapSec null when not observable',
    payload: {
      channelArn: ARN,
      reasons: ['bitrate_drop_62pct', 'low_fps_9'],
      bitrateBps: 180_000,
      fps: 9.4,
      keyframeGapSec: 6.2,
    },
  },
  {
    event: 'sfu.stream.health.degraded',
    site: 'services/streamHealthMonitor.js:99 — audio-only channel, no fps/keyframe samples',
    payload: {
      channelArn: ARN,
      reasons: ['bitrate_drop_80pct'],
      bitrateBps: 0,
      fps: null,
      keyframeGapSec: null,
    },
  },
  {
    event: 'sfu.stream.health.recovered',
    site: 'services/streamHealthMonitor.js:111',
    payload: { channelArn: ARN, bitrateBps: 1_400_000, fps: 29.9 },
  },
  {
    event: 'sfu.stream.health.recovered',
    site: 'services/streamHealthMonitor.js:111 — minFps still Infinity -> null',
    payload: { channelArn: ARN, bitrateBps: 1_400_000, fps: null },
  },
  {
    event: 'sfu.stream.thumbnail.updated',
    site: 'thumbnails/ThumbnailManager.js:266',
    payload: { channelArn: ARN, path: '/var/lib/sfu/thumbs/abc123/latest.jpg', sizeBytes: 28_113 },
  },
  {
    event: 'sfu.recording.started',
    site: 'recording/RecordingManager.js:943 — single-file path, no legCount',
    payload: {
      channelArn: ARN,
      recordingId: 'rec-1',
      startedAt: '2026-09-07T12:00:00.000Z',
      destination: 'local',
    },
  },
  {
    event: 'sfu.recording.started',
    site: 'recording/RecordingManager.js:2426 — per-peer path, carries legCount',
    payload: {
      channelArn: ARN,
      recordingId: 'rec-2',
      startedAt: '2026-09-07T12:00:00.000Z',
      destination: 's3',
      legCount: 3,
    },
  },
  {
    event: 'sfu.recording.completed',
    site: 'recording/RecordingManager.js:1756 — single-file finalize, thumbnail generated, no tracks',
    payload: {
      channelArn: ARN,
      recordingId: 'rec-1',
      segments: [
        { key: 'abc123/rec-1/recording_00000.mp4', url: 'https://s3/abc123/rec-1/recording_00000.mp4', size: 5_242_880 },
      ],
      totalSize: 5_242_880,
      durationMs: 61_000,
      // record.thumbnailUrl — set only when the post-finalize ffmpeg
      // thumbnail actually produced a file (:1349-1377).
      thumbnailUrl: '/api/channels/abc123/recordings/rec-1/thumbnail.jpg',
      // record.tracks is only populated in multi-leg mode.
      tracks: undefined,
      destination: 'local',
      recordingProfile: 'broadcast',
      profileVersion: 1,
      composePerPeer: false,
      transcribe: false,
    },
  },
  {
    event: 'sfu.recording.completed',
    site: 'recording/RecordingManager.js:1756 — multi-leg finalize, tracks[] populated, segments[] deliberately empty',
    payload: {
      channelArn: ARN,
      recordingId: 'rec-2',
      segments: [],
      totalSize: 0,
      durationMs: 184_500,
      thumbnailUrl: undefined,
      // Shape built at :1523 — trackEntries.
      tracks: [
        {
          legId: 'leg-a',
          participantId: 'member-1',
          videoProducerId: 'p-1',
          audioProducerId: 'p-2',
          file: '/var/lib/sfu/rec/abc123/rec-2/peer_leg-a.mp4',
          key: 'abc123/rec-2/peer_leg-a.mp4',
          url: 'https://s3/abc123/rec-2/peer_leg-a.mp4',
          size: 9_100_000,
          startedAtMs: 0,
          endedAtMs: 184_500,
          endReason: 'recording-stopped',
          durationMs: 184_500,
          kind: 'av',
          repair: undefined,
        },
        {
          // Leg that never produced an uploadable file: key/url stay null.
          legId: 'leg-b',
          participantId: 'member-2',
          videoProducerId: null,
          audioProducerId: 'p-3',
          file: null,
          key: null,
          url: null,
          size: 0,
          startedAtMs: 12_000,
          endedAtMs: 184_500,
          endReason: 'producer-removed',
          durationMs: 172_500,
          kind: 'audio',
        },
      ],
      destination: 's3',
      recordingProfile: 'hangout',
      profileVersion: 1,
      composePerPeer: true,
      transcribe: true,
    },
  },
  {
    event: 'sfu.channel.created',
    site: 'api/channels/index.js:1375 — name defaults to the ARN tail, type to STANDARD',
    payload: { channelArn: ARN, name: 'abc123', type: 'STANDARD' },
  },
  {
    event: 'sfu.channel.updated',
    site: 'api/channels/index.js:1877 — recordingConfiguration',
    payload: { channelArn: ARN, field: 'recordingConfiguration' },
  },
  {
    event: 'sfu.channel.updated',
    site: 'api/channels/index.js:1907 — webhookUrl',
    payload: { channelArn: ARN, field: 'webhookUrl' },
  },
  {
    event: 'sfu.channel.deleted',
    site: 'api/channels/index.js:2014 — emits an empty data object',
    payload: { channelArn: ARN },
  },

  // ── Control-plane (signal) ───────────────────────────────────────────
  {
    event: 'sfu.producer.added',
    site: 'api/channels/index.js:617 — WHIP path, full identity + state envelope',
    payload: {
      channelArn: ARN,
      producerId: 'p-1',
      kind: 'video',
      participantId: 'member-1',
      displayName: 'Carol',
      userId: 'dev-carol',
      isPiped: false,
      state: { muted: false },
    },
  },
  {
    event: 'sfu.producer.added',
    site: 'api/channels/index.js:617 — anonymous stream-key publish: no displayName/userId claims',
    payload: {
      channelArn: ARN,
      producerId: 'p-1',
      kind: 'video',
      participantId: 'member-1',
      displayName: undefined,
      userId: undefined,
      isPiped: false,
      state: { muted: false },
    },
  },
  {
    event: 'sfu.producer.added',
    site: 'api/channels/index.js WHIP path — participant token with a user, its seat and attributes',
    payload: {
      channelArn: ARN,
      producerId: 'p-2',
      kind: 'audio',
      participantId: 'member-2',
      displayName: 'Dana',
      userId: 'dev-dana',
      isPiped: false,
      tokenParticipantId: 'dev-dana-l2x',
      attributes: { seat: 'guest', avatarUrl: 'https://example.com/a.png' },
      state: { muted: false },
    },
  },
  {
    event: 'sfu.participant.publish-revoked',
    site: 'api/channels/participants.js setPublish — webhook and stage frame, reason given',
    payload: { channelArn: ARN, participantId: 'dev-dana-l2x', userId: 'dev-dana', reason: 'off topic' },
  },
  {
    event: 'sfu.participant.publish-revoked',
    site: 'api/channels/participants.js setPublish — stream-key publisher: no user, no reason',
    payload: { channelArn: ARN, participantId: 'whip-publisher', userId: undefined, reason: undefined },
  },
  {
    event: 'sfu.participant.publish-granted',
    site: 'api/channels/participants.js setPublish — promotion of a session participant',
    payload: { channelArn: ARN, participantId: 'dev-dana-l2x', userId: 'dev-dana' },
  },
  {
    event: 'sfu.producer.removed',
    site: 'api/channels/index.js:624',
    payload: { channelArn: ARN, producerId: 'p-1', kind: 'video', participantId: 'member-1' },
  },
  {
    event: 'sfu.recording.state.changed',
    site: 'recording/RecordingManager.js:948 — single-file start',
    payload: {
      channelArn: ARN,
      isRecording: true,
      recordingId: 'rec-1',
      startedAt: '2026-09-07T12:00:00.000Z',
    },
  },
  {
    event: 'sfu.recording.state.changed',
    site: 'recording/RecordingManager.js:2433 — per-peer start',
    payload: {
      channelArn: ARN,
      isRecording: true,
      recordingId: 'rec-2',
      startedAt: '2026-09-07T12:00:00.000Z',
    },
  },
  {
    event: 'sfu.recording.state.changed',
    site: 'recording/RecordingManager.js:1837 — finalize',
    payload: {
      channelArn: ARN,
      isRecording: false,
      recordingId: 'rec-1',
      startedAt: '2026-09-07T12:00:00.000Z',
    },
  },
  {
    event: 'sfu.recording.state.changed',
    site: 'recording/RecordingManager.js:1644 — zero-track prune, carries pruned + reason',
    payload: {
      channelArn: ARN,
      isRecording: false,
      recordingId: 'rec-3',
      startedAt: '2026-09-07T12:00:00.000Z',
      pruned: true,
      reason: 'no-tracks',
    },
  },
  {
    event: 'sfu.timed.metadata',
    site: 'api/channels/timedMetadata.js post — hub.emit after the entry is accepted (JSON payload, stored as its string)',
    payload: {
      channelArn: ARN,
      id: '9f2c4e1a7b3d5f60',
      payload: '{"question":"Who wins?","options":["A","B"]}',
      startDate: '2026-11-09T12:00:00.000Z',
    },
  },
  {
    event: 'sfu.active-speaker.changed',
    site: 'managers/ActiveSpeakerManager.js _recomputeDominant — new dominant speaker, token carried a user id',
    payload: { channelArn: ARN, participantId: 'member-1', producerId: 'p-a1', userId: 'user-1' },
  },
  {
    event: 'sfu.active-speaker.changed',
    site: 'managers/ActiveSpeakerManager.js _recomputeDominant / _dropRoom — nobody dominant',
    payload: { channelArn: ARN, participantId: null, producerId: null },
  },
  {
    event: 'sfu.audio.level',
    site: 'managers/ActiveSpeakerManager.js _emitLevels — two speakers above threshold, loudest first',
    payload: {
      channelArn: ARN,
      levels: [
        { participantId: 'member-1', producerId: 'p-a1', volume: -18, level: 0.126 },
        { participantId: 'member-2', producerId: 'p-a2', volume: -41, level: 0.009 },
      ],
    },
  },
  {
    event: 'sfu.audio.level',
    site: 'managers/ActiveSpeakerManager.js _emitLevels / _dropRoom — nobody speaking transition',
    payload: { channelArn: ARN, levels: [] },
  },
  {
    event: 'sfu.viewer-count.changed',
    site: 'ws/stageWsServer.js viewerCountFrame — the frame data pushed from services/viewerCounts.js tick (exact count)',
    payload: { channelArn: ARN, viewerCount: 42, approximate: false },
  },
  {
    event: 'sfu.viewer-count.changed',
    site: 'ws/stageWsServer.js viewerCountFrame — large audience, rounded to three significant figures',
    payload: { channelArn: ARN, viewerCount: 123000, approximate: true },
  },

  // ── Chat bus (signal) ────────────────────────────────────────────────
  {
    event: 'sfu.chat.message',
    site: 'chat/ChatHub.js:207 — sendMessage, client supplied a RequestId',
    payload: {
      Type: 'MESSAGE',
      Id: 'a1b2c3d4e5f60718293a4b5c',
      RequestId: 'req-9',
      Sender: { UserId: 'dev-carol', Attributes: { role: 'host' } },
      Content: 'hello',
      Attributes: {},
      SendTime: '2026-09-07T12:00:00.000Z',
    },
  },
  {
    event: 'sfu.chat.message',
    site: 'chat/ChatHub.js:207 — no RequestId, unauthenticated sender falls back to "server"',
    payload: {
      Type: 'MESSAGE',
      Id: 'a1b2c3d4e5f60718293a4b5c',
      RequestId: undefined,
      Sender: { UserId: 'server', Attributes: {} },
      Content: 'hello',
      Attributes: {},
      SendTime: '2026-09-07T12:00:00.000Z',
    },
  },
  {
    event: 'sfu.chat.message_deleted',
    site: 'chat/ChatHub.js:227 — Reason coerced to "" when the moderator gave none',
    payload: {
      Type: 'MESSAGE_DELETED',
      Id: 'a1b2c3d4e5f60718293a4b5c',
      Reason: '',
      DeleteTime: '2026-09-07T12:00:00.000Z',
    },
  },
  {
    event: 'sfu.chat.user_disconnected',
    site: 'chat/ChatHub.js:237',
    payload: {
      Type: 'USER_DISCONNECTED',
      UserId: 'dev-carol',
      Reason: 'spam',
      DisconnectTime: '2026-09-07T12:00:00.000Z',
    },
  },
  {
    event: 'sfu.chat.event',
    site: 'chat/ChatHub.js pinnedEventFrame — chat:pinned, attributes are strings',
    payload: {
      Type: 'EVENT',
      Id: '0f1e2d3c4b5a69788796a5b4',
      EventName: 'chat:pinned',
      Attributes: {
        MessageId: 'a1b2c3d4e5f60718293a4b5c',
        Content: 'welcome!',
        SenderUserId: 'dev-alice',
        SenderAttributes: '{}',
        MessageAttributes: '{}',
        MessageSendTime: '2026-09-07T12:00:00.000Z',
        PinTime: '2026-09-07T12:01:00.000Z',
      },
      SendTime: '2026-09-07T12:01:00.000Z',
    },
  },
  {
    event: 'sfu.chat.event',
    site: 'chat/ChatHub.js unpinMessage — chat:unpinned',
    payload: {
      Type: 'EVENT',
      Id: '1f1e2d3c4b5a69788796a5b4',
      EventName: 'chat:unpinned',
      Attributes: { MessageId: 'a1b2c3d4e5f60718293a4b5c', Reason: 'UNPINNED' },
      SendTime: '2026-09-07T12:02:00.000Z',
    },
  },
  {
    event: 'sfu.chat.user.banned',
    site: 'api/channels/chatBans.js:44 — timed ban',
    payload: { type: 'user.banned', userId: 'dev-carol', reason: 'spam', durationSeconds: 600 },
  },
  {
    event: 'sfu.chat.user.banned',
    site: 'api/channels/chatBans.js:44 — permanent ban, no reason given',
    payload: { type: 'user.banned', userId: 'dev-carol', reason: '', durationSeconds: null },
  },
  {
    event: 'sfu.chat.user.unbanned',
    site: 'api/channels/chatBans.js:90',
    payload: { type: 'user.unbanned', userId: 'dev-carol' },
  },
];

function buildRegistry() {
  const registry = new Registry();
  for (const d of declarations) registry.declare(d);
  return registry;
}

function describeErrors(result) {
  if (!result || !Array.isArray(result.errors)) return 'no error detail';
  return result.errors.map((e) => `${e.path || '(root)'}: ${e.message}`).join('; ');
}

async function main() {
  const results = [];
  const registry = buildRegistry();

  // ── Every emit-site fixture validates against its own declaration ────

  for (const fx of FIXTURES) {
    results.push(await runTest(`${fx.event} <- ${fx.site}`, async () => {
      const wire = onWire(fx.payload);
      const result = registry.validate(fx.event, wire);
      assert.ok(result.valid,
        `declaration rejects a payload its own producer emits — ${describeErrors(result)}`);
    }));
  }

  // ── Coverage: no declaration goes unexercised ─────────────────────────

  results.push(await runTest('every declaration has at least one emit-site fixture', async () => {
    const covered = new Set(FIXTURES.map((f) => f.event));
    const missing = declarations.map((d) => d.name).filter((n) => !covered.has(n));
    assert.deepStrictEqual(missing, [],
      `declarations with no fixture (add one from the emit site): ${missing.join(', ')}`);
  }));

  results.push(await runTest('every fixture names a declared event', async () => {
    const declared = new Set(declarations.map((d) => d.name));
    const unknown = [...new Set(FIXTURES.map((f) => f.event))].filter((n) => !declared.has(n));
    assert.deepStrictEqual(unknown, [], `fixtures for undeclared events: ${unknown.join(', ')}`);
  }));

  // ── Regression pins for the 2026-09-07 audit findings ────────────────
  //
  // These assert the SPECIFIC drift that was found, so a future edit that
  // re-narrows the schema fails with a message that says what broke.

  results.push(await runTest('sfu.recording.completed declares all six producer-side extras', async () => {
    const d = declarations.find((x) => x.name === 'sfu.recording.completed');
    for (const f of ['thumbnailUrl', 'tracks', 'recordingProfile',
      'profileVersion', 'composePerPeer', 'transcribe']) {
      assert.ok(Object.prototype.hasOwnProperty.call(d.schema.properties, f),
        `${f} is emitted at RecordingManager.js:1756 but not declared — additionalProperties:false would reject it`);
    }
  }));

  // ── composedUrl: the field that could never be populated ─────────────
  //
  // `record.composedUrl` was read by the webhook emit site but assigned
  // nowhere in RecordingManager — compose is a background job that runs
  // AFTER the webhook and writes `composedSegment`. Both the emit site and
  // the declaration were corrected on 2026-09-07; these two pins keep them
  // from growing back independently of each other.

  results.push(await runTest('RecordingManager never assigns record.composedUrl', async () => {
    // Whole-line comments are excluded: the emit site now carries a long
    // note explaining why the field is gone, and that note names it.
    const code = fs.readFileSync(
      path.join(__dirname, '..', 'src', 'recording', 'RecordingManager.js'), 'utf8')
      .split('\n')
      .filter((line) => !line.trim().startsWith('//'))
      .join('\n');
    assert.ok(!/record\.composedUrl/.test(code),
      'record.composedUrl is referenced again in RecordingManager — nothing assigns it, so any read is undefined. '
      + 'The composed URL is reported by recording.compose.completed (:4093) and by '
      + 'GET /api/channels/:arn/recordings/:id/composed-url-current, not by the recording.completed webhook.');
  }));

  results.push(await runTest('sfu.recording.completed does not declare composedUrl', async () => {
    const d = declarations.find((x) => x.name === 'sfu.recording.completed');
    assert.ok(!Object.prototype.hasOwnProperty.call(d.schema.properties, 'composedUrl'),
      'composedUrl is back in the declaration — no emit site can populate it. '
      + 'If LVS ever does publish a composed URL on this webhook, add the assignment first.');
  }));

  // ── Chat discriminators must be enforceable ──────────────────────────
  //
  // `const` is a JSON Schema draft-6 keyword that distributed-core's
  // JsonSchemaValidator — the validator the event-catalog server grades
  // ingest with — does not implement (it handles `enum`, JsonSchemaValidator.js:164).
  // A discriminator written as `const` therefore documents a constraint it
  // does not enforce, and fingerprints differently from event-catalog's own
  // `enum` spelling of the same event.

  results.push(await runTest('no declaration uses the unsupported `const` keyword', async () => {
    const withConst = [];
    const walk = (node, name) => {
      if (!node || typeof node !== 'object') return;
      if (!Array.isArray(node) && Object.prototype.hasOwnProperty.call(node, 'const')) withConst.push(name);
      for (const v of Object.values(node)) walk(v, name);
    };
    for (const d of declarations) walk(d.schema, d.name);
    assert.deepStrictEqual(withConst, [],
      `these declarations pin a value with \`const\`, which the validator ignores — use enum: [value]: ${withConst.join(', ')}`);
  }));

  results.push(await runTest('chat discriminators are actually enforced', async () => {
    const cases = [
      ['sfu.chat.message', 'Type', 'MESSAGE'],
      ['sfu.chat.message_deleted', 'Type', 'MESSAGE_DELETED'],
      ['sfu.chat.user_disconnected', 'Type', 'USER_DISCONNECTED'],
      ['sfu.chat.user.banned', 'type', 'user.banned'],
      ['sfu.chat.user.unbanned', 'type', 'user.unbanned'],
    ];
    for (const [event, key, value] of cases) {
      const fx = FIXTURES.find((f) => f.event === event);
      assert.ok(fx, `no fixture for ${event}`);
      const good = onWire(fx.payload);
      assert.strictEqual(good[key], value, `${event} fixture must carry ${key}=${value}`);
      assert.ok(registry.validate(event, good).valid, `${event} rejects its own emit-site payload`);

      const bad = { ...good, [key]: 'SOMETHING_ELSE' };
      assert.strictEqual(registry.validate(event, bad).valid, false,
        `${event} accepted ${key}='SOMETHING_ELSE' — the discriminator is documented but not enforced`);
    }
  }));

  results.push(await runTest('sfu.producer.added does not declare mesh-only fields', async () => {
    const d = declarations.find((x) => x.name === 'sfu.producer.added');
    for (const f of ['sourceNode', 'originalProducerId']) {
      assert.ok(!Object.prototype.hasOwnProperty.call(d.schema.properties, f),
        `${f} lives on MeshPipeManager's private EventEmitter (producerPiped), not streamEventsHub — no emit site puts it on this event`);
    }
    for (const f of ['displayName', 'userId', 'state']) {
      assert.ok(Object.prototype.hasOwnProperty.call(d.schema.properties, f),
        `${f} is emitted at api/channels/index.js:617 but not declared`);
    }
  }));

  results.push(await runTest('sfu.producer.removed declares only the four fields its emit sites send', async () => {
    const d = declarations.find((x) => x.name === 'sfu.producer.removed');
    assert.deepStrictEqual(
      Object.keys(d.schema.properties).sort(),
      ['channelArn', 'kind', 'participantId', 'producerId'],
      'producer.removed carries exactly { producerId, kind, participantId } plus the envelope channelArn');
  }));

  // ── Negative guard: the validator really is enforcing the schema ─────
  //
  // Without this, a validator that silently no-ops would make every
  // assertion above vacuous.

  results.push(await runTest('validator rejects an undeclared property (guard is not vacuous)', async () => {
    const result = registry.validate('sfu.recording.completed', {
      ...onWire(FIXTURES.find((f) => f.event === 'sfu.recording.completed').payload),
      totallyMadeUpField: 'nope',
    });
    assert.strictEqual(result.valid, false, 'additionalProperties:false must reject unknown keys');
  }));

  results.push(await runTest('validator rejects a missing required property', async () => {
    const payload = onWire(FIXTURES.find((f) => f.event === 'sfu.recording.completed').payload);
    delete payload.recordingProfile;
    const result = registry.validate('sfu.recording.completed', payload);
    assert.strictEqual(result.valid, false, 'recordingProfile is set unconditionally and must be required');
  }));

  // ── Summary ─────────────────────────────────────────────────────────

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${results.length} tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Unexpected error:', err);
  process.exit(1);
});
