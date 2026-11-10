/**
 * Recording reconnect window.
 *
 * When the last producer of a recording went away, the next tick (1 s)
 * finalized it, so a publisher reconnect of a couple of seconds ended the
 * recording and started a new one. With RECORDING_RECONNECT_WINDOW_SECONDS
 * set, a per-peer recording is held open that long: a publisher that
 * returns continues the same recording (startRecording hands back the held
 * session instead of finalizing it as dead), and the recording is finalized
 * when the window lapses, ending where its last producer left. Default 0
 * keeps the old behaviour. Drain does not wait the window out (activeCount
 * skips held recordings) and shutdown finalizes them at once.
 *
 * Also checked on the finalized record: retentionDays, maxLegs and
 * participantsNotRecorded from the recording profile.
 *
 * Run: node --test test/recording/reconnect-window.test.js
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const RecordingManager = require('../../src/recording/RecordingManager');

const ARN = 'arn:local:ivs:channel/reconnect-window';

function exitedProc() {
  const p = new EventEmitter();
  p.killed = true;
  p.exitCode = 0;
  p.signalCode = null;
  p.kill = () => true;
  return p;
}

let outputDir;
let producers;
const channelGets = [];

function manager() {
  const roomManager = new EventEmitter();
  roomManager.getRoom = () => ({
    participants: new Map(producers > 0 ? [['alice', { producers: new Map([['v', {}]]) }]] : []),
  });
  const mgr = new RecordingManager({
    router: null,
    transportManager: { transports: new Map() },
    channelStore: { get: async (arn) => { channelGets.push(arn); return { arn, recordingConfiguration: { enabled: true } }; } },
    roomManager,
    meshPipeManager: null,
    webhookDispatcher: null,
    coordination: null,
    uploadRetry: null,
    recordingRepair: null,
    streamEventsHub: null,
    outputDir,
  });
  mgr.enqueueComposeJob = async () => ({ composeJobId: 'j', status: 'queued' });
  return mgr;
}

// A per-peer session with one finished leg on disk.
function perPeerSession(mgr, { config = { recordingProfile: 'dm' }, extra = {} } = {}) {
  const recordingId = '2026-11-09T10-00-00-000Z-0a1b2c3d';
  const segDir = mgr.recordingDir(ARN, recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  const outFile = path.join(segDir, 'peer_leg-001.mp4');
  fs.writeFileSync(outFile, Buffer.alloc(8192, 1));
  const startedAt = new Date(Date.now() - 10000);
  const session = {
    arn: ARN, recordingId, segDir, sdpPath: null, startedAt, config,
    backend: { async putFile(key, p) { return { url: `file://${p}`, size: 8192 }; } },
    legSessions: [{
      leg: { legId: 'leg-001', participantId: 'alice', videoProducerId: 'v1', audioProducerId: 'a1' },
      proc: exitedProc(), outFile, consumers: [], transports: [], bridges: [],
      startedAt: startedAt.getTime(), endedAt: Date.now() - 2000, endReason: 'producer-closed',
    }],
    perPeerOutputs: [outFile],
    participantEvents: [],
    segments: [], uploadInFlight: new Map(), consumers: [], transports: [],
    ffmpegProc: null, _stopping: false,
    _unwireProducerLifecycle() {},
    ...extra,
  };
  mgr.activeRecordings.set(ARN, session);
  return session;
}

beforeEach(() => {
  outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'reconnect-window-'));
  producers = 0;
  channelGets.length = 0;
  delete process.env.RECORDING_RECONNECT_WINDOW_SECONDS;
});
afterEach(() => {
  delete process.env.RECORDING_RECONNECT_WINDOW_SECONDS;
  fs.rmSync(outputDir, { recursive: true, force: true });
});

describe('without a reconnect window (default)', () => {
  it('a recording with no producers is finalized on the next tick', async () => {
    const mgr = manager();
    perPeerSession(mgr);
    const stops = [];
    mgr.stopRecording = async (arn) => { stops.push(arn); mgr.activeRecordings.delete(arn); };
    await mgr.tick();
    assert.deepStrictEqual(stops, [ARN]);
  });
});

describe('with RECORDING_RECONNECT_WINDOW_SECONDS', () => {
  it('holds the recording, resumes it when a publisher returns, finalizes when the window lapses', async () => {
    process.env.RECORDING_RECONNECT_WINDOW_SECONDS = '0.3';
    const mgr = manager();
    const session = perPeerSession(mgr);
    const stops = [];
    mgr.stopRecording = async (arn) => { stops.push(arn); mgr.activeRecordings.delete(arn); };

    await mgr.tick();
    assert.deepStrictEqual(stops, [], 'held, not finalized');
    assert.ok(session._reconnectHoldSince != null);
    assert.strictEqual(mgr.activeCount(), 0, 'drain does not wait for a held recording');

    // The publisher republishes: WHIP calls startRecording. It must hand back
    // the held recording — not finalize it as dead and start a new one.
    producers = 2;
    const resumed = await mgr.startRecording(ARN);
    assert.strictEqual(resumed, session);
    assert.deepStrictEqual(channelGets, [], 'no new recording was started');
    await mgr.tick();
    assert.strictEqual(session._reconnectHoldSince, null, 'hold cleared once producers are back');
    assert.strictEqual(mgr.activeCount(), 1);

    // Gone again, and this time does not come back.
    producers = 0;
    await mgr.tick();
    assert.deepStrictEqual(stops, []);
    await new Promise((r) => setTimeout(r, 350));
    await mgr.tick();
    assert.deepStrictEqual(stops, [ARN]);
  });

  it('a single-file recording is not held (its ffmpeg ends with its producer)', async () => {
    process.env.RECORDING_RECONNECT_WINDOW_SECONDS = '30';
    const mgr = manager();
    mgr.activeRecordings.set(ARN, { recordingId: 'r', startedAt: new Date(), segments: [], _stopping: false });
    const stops = [];
    mgr.stopRecording = async (arn) => { stops.push(arn); mgr.activeRecordings.delete(arn); };
    await mgr.tick();
    assert.deepStrictEqual(stops, [ARN]);
  });

  it('shutdown finalizes a held recording at once; it ends where its last producer left', async () => {
    process.env.RECORDING_RECONNECT_WINDOW_SECONDS = '600';
    const mgr = manager();
    const persisted = [];
    mgr._persistRecord = async (arn, rec) => { persisted.push(rec); };
    const session = perPeerSession(mgr, {
      extra: {
        maxLegs: 2,
        participantsNotRecorded: [{ participantId: 'carol', userId: 'u-carol', atMs: 4000, reason: 'max-legs', maxLegs: 2 }],
      },
    });
    await mgr.tick();
    const heldAt = session._reconnectHoldSince;
    assert.ok(heldAt != null);
    await new Promise((r) => setTimeout(r, 30));
    const started = Date.now();
    const results = await mgr.stopAll();
    assert.ok(Date.now() - started < 5000, 'did not wait for the window');
    assert.deepStrictEqual(results.map((r) => r.ok), [true]);
    assert.strictEqual(persisted.length, 1);
    const rec = persisted[0];
    assert.strictEqual(rec.endedAt, new Date(heldAt).toISOString(), 'ends at the hold, not at shutdown');
    // Profile fields frozen on the record.
    assert.strictEqual(rec.retentionDays, 7);
    assert.strictEqual(rec.maxLegs, 2);
    assert.deepStrictEqual(rec.participantsNotRecorded.map((e) => e.participantId), ['carol']);
  });
});
