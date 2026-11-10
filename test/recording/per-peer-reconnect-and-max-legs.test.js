/**
 * Per-peer recordings: reconnects, the profile's maxLegs, and leg ids.
 *
 * - A participant who republishes under the same participantId (WHIP keys
 *   token publishers by the token's memberId, so a reconnect lands on the
 *   same participant) used to be skipped as a "duplicate participantId+kind",
 *   so after an encoder or network blip they were missing from the rest of
 *   the recording. They now get a new leg in the same recording.
 * - The recording profile's maxLegs (dm 2, hangout 12, ...) caps how many
 *   participants are recorded; it was ignored. A refused participant is
 *   listed on the record (participantsNotRecorded). Reconnect legs and a
 *   participant's `:screen` share use that participant's seat.
 * - Leg ids were derived from legSessions.length, which shrinks when a
 *   startup leg is reaped, so a new leg could get a live leg's id (and was
 *   then dropped by the collision guard). Ids now come from a sequence.
 *
 * Run: node --test test/recording/per-peer-reconnect-and-max-legs.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const RecordingManager = require('../../src/recording/RecordingManager');

const ARN = 'arn:local:ivs:channel/reconnect';

function fakeProc() {
  const p = new EventEmitter();
  p.killed = false;
  p.exitCode = null;
  p.signalCode = null;
  p.kill = () => { p.killed = true; setImmediate(() => { p.exitCode = 0; p.emit('exit', 0, null); }); return true; };
  return p;
}

function setup({ maxLegs = null, legs = [] } = {}) {
  const roomManager = new EventEmitter();
  const mgr = new RecordingManager({
    router: null,
    transportManager: { transports: new Map() },
    channelStore: null,
    roomManager,
    meshPipeManager: null,
    webhookDispatcher: null,
    coordination: null,
    uploadRetry: null,
    recordingRepair: null,
    streamEventsHub: null,
    outputDir: os.tmpdir(),
  });
  const bridge = () => ({ start() {}, stats: () => ({ pushed: 1 }), stop: async () => {} });
  mgr._admitLegConsumers = async () => {
    const videoBridge = bridge();
    const audioBridge = bridge();
    return { videoBridge, audioBridge, bridges: [videoBridge, audioBridge], consumers: [], transports: [], portReservations: [] };
  };
  mgr._releaseLegAdmission = () => {};
  mgr._startLegFfmpeg = ({ leg }) => ({
    leg, proc: fakeProc(), outFile: `/rec/peer_${leg.legId}.mp4`,
    consumers: [], transports: [], bridges: [], startedAt: Date.now(),
  });
  const legSessions = legs.map((leg) => ({
    leg, proc: fakeProc(), outFile: `/rec/peer_${leg.legId}.mp4`, consumers: [], transports: [], bridges: [], startedAt: Date.now(),
  }));
  const session = {
    arn: ARN,
    recordingId: 'rec-1',
    segDir: '/rec',
    startedAt: new Date(Date.now() - 1000),
    config: {},
    legSessions,
    perPeerOutputs: legSessions.map((ls) => ls.outFile),
    participantEvents: [],
    maxLegs,
    _stopping: false,
  };
  mgr._wireProducerLifecycle(session);
  return { mgr, roomManager, session };
}

const added = (participantId, producerId, kind) => ({ roomId: ARN, participantId, producerId, kind, userId: `u-${participantId}` });
const settle = (ms = 250) => new Promise((r) => setTimeout(r, ms));

describe('a participant who republishes under the same participantId', () => {
  it('gets a new leg in the same recording (new producer registered before the old one is retired)', async () => {
    const { roomManager, session } = setup({
      legs: [{ legId: 'leg-001', participantId: 'alice', videoProducerId: 'v1', audioProducerId: 'a1' }],
    });
    // WHIP order: new producers first, then supersede closes the old ones.
    roomManager.emit('producerAdded', added('alice', 'v2', 'video'));
    roomManager.emit('producerAdded', added('alice', 'a2', 'audio'));
    roomManager.emit('producerRemoved', { roomId: ARN, participantId: 'alice', producerId: 'v1', kind: 'video' });
    roomManager.emit('producerRemoved', { roomId: ARN, participantId: 'alice', producerId: 'a1', kind: 'audio' });
    await settle();
    assert.deepStrictEqual(session.legSessions.map((ls) => [ls.leg.legId, ls.leg.videoProducerId, ls.leg.audioProducerId]), [
      ['leg-001', 'v1', 'a1'],
      ['leg-002', 'v2', 'a2'],
    ]);
    assert.ok(session.legSessions[0].finalized, 'the old leg was finalized by its producer closing');
    assert.ok(!session.legSessions[1].finalized);
    assert.deepStrictEqual(session.participantEvents.map((e) => [e.type, e.legId]),
      [['left', 'leg-001'], ['joined', 'leg-002']]);
    session._unwireProducerLifecycle();
  });

  it('gets a new leg after a gap (old producer gone first)', async () => {
    const { roomManager, session } = setup({
      legs: [{ legId: 'leg-001', participantId: 'alice', videoProducerId: 'v1', audioProducerId: 'a1' }],
    });
    roomManager.emit('producerRemoved', { roomId: ARN, participantId: 'alice', producerId: 'v1', kind: 'video' });
    roomManager.emit('producerAdded', added('alice', 'v2', 'video'));
    roomManager.emit('producerAdded', added('alice', 'a2', 'audio'));
    await settle();
    assert.strictEqual(session.legSessions.length, 2);
    assert.strictEqual(session.legSessions[1].leg.participantId, 'alice');
    session._unwireProducerLifecycle();
  });

  it('a second republish inside the pair window holds the newer producer', async () => {
    const { roomManager, session } = setup();
    roomManager.emit('producerAdded', added('bob', 'v1', 'video'));
    roomManager.emit('producerAdded', added('bob', 'v2', 'video'));
    roomManager.emit('producerRemoved', { roomId: ARN, participantId: 'bob', producerId: 'v1', kind: 'video' });
    roomManager.emit('producerAdded', added('bob', 'a2', 'audio'));
    await settle();
    assert.deepStrictEqual(session.legSessions.map((ls) => [ls.leg.videoProducerId, ls.leg.audioProducerId]), [['v2', 'a2']]);
    session._unwireProducerLifecycle();
  });
});

describe('leg ids', () => {
  it('are never reused after a startup leg is reaped', async () => {
    // leg-001 was reaped (removed from legSessions); leg-002 is live.
    const { roomManager, session } = setup({
      legs: [{ legId: 'leg-002', participantId: 'bob', videoProducerId: 'vb', audioProducerId: 'ab' }],
    });
    roomManager.emit('producerAdded', added('carol:screen', 'vs', 'video'));
    await settle();
    assert.deepStrictEqual(session.legSessions.map((ls) => ls.leg.legId), ['leg-002', 'leg-003']);
    session._unwireProducerLifecycle();
  });
});

describe('profile maxLegs', () => {
  it('refuses a participant beyond the cap and records it; seats are per participant', async () => {
    const { roomManager, session } = setup({
      maxLegs: 2,
      legs: [
        { legId: 'leg-001', participantId: 'alice', videoProducerId: 'v1', audioProducerId: 'a1' },
        { legId: 'leg-002', participantId: 'bob', videoProducerId: 'v2', audioProducerId: 'a2' },
      ],
    });
    roomManager.emit('producerAdded', added('carol', 'vc', 'video'));
    roomManager.emit('producerAdded', added('carol', 'ac', 'audio'));
    roomManager.emit('producerAdded', added('alice:screen', 'vs', 'video'));
    roomManager.emit('producerAdded', added('bob', 'v3', 'video'));
    roomManager.emit('producerAdded', added('bob', 'a3', 'audio'));
    await settle();
    assert.deepStrictEqual(session.legSessions.map((ls) => ls.leg.participantId).sort(),
      ['alice', 'alice:screen', 'bob', 'bob']);
    assert.strictEqual(session.participantsNotRecorded.length, 1);
    assert.strictEqual(session.participantsNotRecorded[0].participantId, 'carol');
    assert.strictEqual(session.participantsNotRecorded[0].reason, 'max-legs');
    assert.strictEqual(session.participantsNotRecorded[0].maxLegs, 2);
    session._unwireProducerLifecycle();
  });

  it('applies to the startup cohort too', async () => {
    const roomManager = new EventEmitter();
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'max-legs-'));
    try {
      const producers = (pid) => new Map([
        [`v-${pid}`, { id: `v-${pid}`, kind: 'video', paused: false, closed: false }],
        [`a-${pid}`, { id: `a-${pid}`, kind: 'audio', paused: false, closed: false }],
      ]);
      roomManager.getRoom = () => ({
        participants: new Map(['p1', 'p2', 'p3'].map((pid) => [pid, { id: pid, producers: producers(pid) }])),
      });
      const mgr = new RecordingManager({
        router: null,
        transportManager: { transports: new Map(), getProducer: () => ({ closed: false }), getTransportForProducer: () => null },
        channelStore: null, roomManager,
        meshPipeManager: null, webhookDispatcher: null, coordination: null, uploadRetry: null,
        recordingRepair: null, streamEventsHub: null, outputDir,
      });
      const spawned = [];
      mgr._spawnLegFfmpeg = async ({ leg }) => {
        spawned.push(leg.participantId);
        return { leg, proc: fakeProc(), outFile: path.join(outputDir, `peer_${leg.legId}.mp4`), consumers: [], transports: [], bridges: [], startedAt: Date.now() };
      };
      mgr._armStaticCohortFirstRtpReaper = (s) => { s._cancelStaticFirstRtpReaper = () => {}; };
      const session = await mgr._startPerPeerRecording(ARN, { arn: ARN }, { enabled: true, recordingProfile: 'dm' });
      assert.deepStrictEqual(spawned, ['p1', 'p2']);
      assert.strictEqual(session.maxLegs, 2);
      assert.deepStrictEqual(session.participantsNotRecorded.map((e) => e.participantId), ['p3']);
      session._unwireProducerLifecycle();
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it('profile none (maxLegs 0) and a missing profile mean no cap', async () => {
    const { roomManager, session } = setup({ maxLegs: null });
    for (const p of ['a', 'b', 'c']) roomManager.emit('producerAdded', added(`${p}:screen`, `v-${p}`, 'video'));
    await settle();
    assert.strictEqual(session.legSessions.length, 3);
    session._unwireProducerLifecycle();
  });
});
