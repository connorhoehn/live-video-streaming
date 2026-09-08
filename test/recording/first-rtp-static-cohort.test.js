'use strict';

/**
 * v3.2 — the STARTUP cohort's first-RTP reaper.
 *
 * THE BUG THIS PINS. Mediasoup producers outlive their publisher's socket
 * by the ~20s ICE grace. A recording that starts inside that window admits
 * producers belonging to someone who has ALREADY disconnected:
 * `findAllProducersForChannel` sees them, the NO_PRODUCERS guard passes,
 * and `_spawnLegFfmpeg` hands ffmpeg an SDP that nothing will ever send to.
 *
 * What lands on disk is a 796-byte header-only mp4 —
 *   Could not find codec parameters for stream 0 (Video: vp8): unspecified size
 *   Error during demuxing: Operation timed out
 *   Output file is empty, nothing was encoded
 * — and what lands in the record is a phantom `tracks[]` entry carrying a
 * plausible wall-clock durationMs. That plausible duration is exactly why
 * the finalize prune (`hasZeroTracks && hasZeroSegments`) never fired for
 * these: the leg IS in tracks[], so the recording persisted as a card whose
 * compose could only ever fail with NoViableInputs.
 *
 * Observed 2026-09-08: 3 of 7 local recordings, a perfectly binary split —
 * 796 bytes → composeStatus 'failed' (3/3); 536 KB–8.3 MB → 'ok' (4/4).
 *
 * Compose was never the bug. It correctly refuses empty input.
 *
 * The DYNAMIC (mid-call) cohort has gated ffmpeg-spawn on first-RTP since
 * v3.1. The static startup cohort could not use the same gate — those legs
 * must exist before the session object the gate closes over does — so it
 * reaps after the fact instead. This file pins both the reap and the
 * finalize-time backstop for a recording stopped before the deadline.
 */

// MUST precede the require: FIRST_RTP_TIMEOUT_MS is resolved at module load.
process.env.RECORDING_FIRST_RTP_TIMEOUT_MS = '1200';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const RecordingManager = require('../../src/recording/RecordingManager');

const FIRST_RTP_MS = 1200;

/**
 * A consumer on a DirectTransport. `flowing: false` is the dead publisher —
 * consume() succeeds against the surviving producer but no RTP ever arrives.
 * `flowing: true` pumps synthetic RTP so the bridge's packet counter moves.
 */
function makeConsumer(producerId, kind, { flowing, pumps }) {
  const c = new EventEmitter();
  c.id = `consumer-${producerId}`;
  c.kind = kind;
  c.closed = false;
  c.rtpParameters = kind === 'video'
    ? { codecs: [{ mimeType: 'video/VP8', clockRate: 90000, payloadType: 96 }] }
    : { codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 111 }] };
  c.pause = async () => {};
  c.resume = async () => {};
  c.requestKeyFrame = () => {};
  c.close = () => { c.closed = true; };
  if (flowing) {
    let seq = 0;
    const t = setInterval(() => {
      if (c.closed) return;
      const pkt = Buffer.alloc(60);
      pkt[0] = 0x80;
      pkt[1] = kind === 'video' ? 96 : 111;
      pkt.writeUInt16BE((seq++) & 0xffff, 2);
      pkt.writeUInt32BE(seq * 960, 4);
      pkt.writeUInt32BE(0x11223344, 8);
      c.emit('rtp', pkt);
    }, 20);
    if (typeof t.unref === 'function') t.unref();
    pumps.push(t);
  }
  return c;
}

function makeFixture({ flowing }) {
  const pumps = [];
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-first-rtp-'));
  const arn = 'arn:local:ivs:channel/first-rtp-static';

  const participants = new Map([
    ['p-alice', { producers: new Map([
      ['v-alice', { id: 'v-alice', kind: 'video' }],
      ['a-alice', { id: 'a-alice', kind: 'audio' }]]) }],
    ['p-bob', { producers: new Map([
      ['v-bob', { id: 'v-bob', kind: 'video' }],
      ['a-bob', { id: 'a-bob', kind: 'audio' }]]) }],
  ]);
  const roomManager = new EventEmitter();
  roomManager.getRoom = (a) => (a === arn ? { participants } : null);

  const mgr = new RecordingManager({
    router: {
      rtpCapabilities: { codecs: [
        { mimeType: 'video/VP8', clockRate: 90000, payloadType: 96 },
        { mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 111 }] },
      async createDirectTransport() {
        return {
          id: `dt-${Math.random().toString(36).slice(2, 10)}`,
          async connect() {},
          async consume({ producerId }) {
            return makeConsumer(producerId,
              producerId.startsWith('v') ? 'video' : 'audio', { flowing, pumps });
          },
          close() {},
        };
      },
    },
    transportManager: {
      transports: new Map(),
      getProducer(id) { return { id, closed: false }; },
      getTransportForProducer() { return null; },
    },
    channelStore: {
      redis: { connected: false },
      async get() {
        return { recordingConfiguration: {
          enabled: true, destination: 'local', recordingProfile: 'dm' } };
      },
    },
    roomManager,
    meshPipeManager: { pipedProducers: new Map() },
    webhookDispatcher: { async emit() {} },
    outputDir,
  });

  const cleanup = () => {
    for (const t of pumps) { try { clearInterval(t); } catch (_) {} }
    try { fs.rmSync(outputDir, { recursive: true, force: true }); } catch (_) {}
  };
  return { mgr, arn, outputDir, cleanup };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('recording — first-RTP reaper for the static startup cohort', () => {
  it('reaps a startup leg whose publisher had already disconnected', async () => {
    const { mgr, arn, cleanup } = makeFixture({ flowing: false });
    try {
      const session = await mgr.startRecording(arn);
      assert.strictEqual(session.legSessions.length, 2,
        'both dead producers are admitted — this is the mediasoup ICE-grace window');

      await sleep(FIRST_RTP_MS + 900);

      assert.strictEqual(session.legSessions.length, 0,
        'a startup leg that received zero RTP must be reaped, not left writing a header-only mp4');
      assert.strictEqual(session.perPeerOutputs.length, 0,
        'the reaped leg must not remain a compose input');
      assert.strictEqual(session.participantEvents.length, 0,
        'a publisher who never sent a packet was never present in the timeline');

      const record = await mgr.stopRecording(arn);
      assert.strictEqual(record, null,
        'with nothing playable the recording is pruned — no permanently-failed card');
    } finally { cleanup(); }
  });

  it('does NOT reap a leg that is actually receiving RTP', async () => {
    const { mgr, arn, cleanup } = makeFixture({ flowing: true });
    try {
      const session = await mgr.startRecording(arn);
      await sleep(FIRST_RTP_MS + 900);

      assert.strictEqual(session.legSessions.length, 2,
        'healthy publishers must survive the reaper');

      const record = await mgr.stopRecording(arn);
      assert.ok(record, 'a recording with live publishers must persist');
      assert.strictEqual(record.tracks.length, 2, 'both live legs belong in tracks[]');
      for (const t of record.tracks) {
        assert.ok(t.size > 4096,
          `leg ${t.legId} should hold real frames, got ${t.size} bytes`);
      }
    } finally { cleanup(); }
  });

  it('excludes a never-flowed leg at finalize when the recording stopped before the reaper deadline', async () => {
    // A short call hangs up before FIRST_RTP_TIMEOUT_MS, so the reaper never
    // fires. Without the finalize backstop the phantom leg still reaches
    // tracks[] with a plausible durationMs — the exact shape that survived
    // the hasZeroTracks prune and produced the failed cards on disk.
    const { mgr, arn, cleanup } = makeFixture({ flowing: false });
    try {
      const session = await mgr.startRecording(arn);
      assert.strictEqual(session.legSessions.length, 2);

      await sleep(200);                       // well inside the 1200ms window
      assert.strictEqual(session.legSessions.length, 2, 'reaper must not have run yet');

      const record = await mgr.stopRecording(arn);
      assert.strictEqual(record, null,
        'finalize must drop legs with zero RTP and no frames, leaving nothing to persist');
    } finally { cleanup(); }
  });
});
