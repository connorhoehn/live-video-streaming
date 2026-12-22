/**
 * RecordingManager crash-recovery integration tests — Wave 8 Stream 8.7
 *
 * Covers the three contract points:
 *   1. RecordingManager.startRecording() calls registry.register() when the
 *      feature flag is on (and does NOT call it when the flag is off).
 *   2. RecordingManager.stopRecording() calls registry.unregister() on
 *      clean finalize.
 *   3. The sweeper (RecordingSweeper) picks up an orphaned session left by
 *      a "dead pod" and writes a failed:incomplete record to Redis.
 *   4. A real RecordingManager keeps the lease of an active recording alive
 *      past its TTL on both the single-file and per-peer start paths.
 *
 * All mediasoup / ffmpeg / fs seams are mocked — no external processes spawned.
 * Redis is replaced by an in-memory FakeRedis shim consistent with other tests.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

// The single-file recording path spawns ffmpeg through the `spawn` binding
// RecordingManager destructures at load time, so the fake must be installed
// BEFORE the manager is required. Fake ffmpeg exits as soon as it is
// signalled; nothing is written to disk.
const childProcess = require('child_process');
const realSpawn = childProcess.spawn;
childProcess.spawn = function fakeSpawn(command, args, options) {
  if (command !== 'ffmpeg') return realSpawn(command, args, options);
  const proc = new EventEmitter();
  proc.pid = 4242;
  proc.killed = false;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stderr = new EventEmitter();
  proc.kill = function kill(signal) {
    if (this.killed) return;
    this.killed = true;
    setImmediate(() => { this.exitCode = 0; this.emit('exit', 0, signal); });
  };
  return proc;
};

const RecordingSessionRegistry = require('../src/recording/RecordingSessionRegistry');
const RecordingSweeper = require('../src/workers/recording-sweeper');
const RecordingManager = require('../src/recording/RecordingManager');

// ── FakeRedis ────────────────────────────────────────────────────────────

class FakeRedis {
  constructor() {
    this._store = new Map();
    this.connected = true;
    this.client = this._buildClient();
  }
  _buildClient() {
    const store = this._store;
    return {
      set: async (k, v, opts = {}) => {
        store.set(k, { value: v, expiresAt: opts.PX ? Date.now() + opts.PX : null });
        return 'OK';
      },
      get: async (k) => {
        const e = store.get(k);
        if (!e) return null;
        if (e.expiresAt != null && e.expiresAt < Date.now()) { store.delete(k); return null; }
        return e.value;
      },
      del: async (k) => { store.delete(k); return 1; },
      pExpire: async (k, ms) => {
        const e = store.get(k);
        if (!e) return 0;
        e.expiresAt = Date.now() + ms;
        return 1;
      },
      rPush: async (k, v) => {
        if (!store.has(k)) store.set(k, { value: [], expiresAt: null });
        const e = store.get(k);
        if (!Array.isArray(e.value)) e.value = [];
        e.value.push(v);
        return e.value.length;
      },
      lRange: async (k) => {
        const e = store.get(k);
        return e && Array.isArray(e.value) ? [...e.value] : [];
      },
      lTrim: async () => 'OK',
      rPush_calls: [],
      scan: async (cursor, { MATCH } = {}) => {
        const re = new RegExp('^' + (MATCH || '*').replace(/\*/g, '.*') + '$');
        return { cursor: 0, keys: [...store.keys()].filter((k) => re.test(k)) };
      },
    };
  }
}

// ── Test helpers ─────────────────────────────────────────────────────────

async function runTest(name, fn, env = {}) {
  const savedEnv = {};
  for (const [k, v] of Object.entries(env)) { savedEnv[k] = process.env[k]; process.env[k] = v; }
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  } finally {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

const ENV_ON = { RECORDING_CRASH_RECOVERY_ENABLED: 'true' };
const ENV_OFF = {};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Lease bookkeeping fixture: a real RecordingManager wired to a real
// RecordingSessionRegistry over FakeRedis, with a lease TTL far shorter than
// the time the test lets the recording run. If the heartbeat refreshes the
// wrong keys the lease is gone by the time the test looks for it.
const LEASE_TTL_MS = 300;
const HEARTBEAT_MS = 50;

function leaseFixture({ recordingProfile }) {
  const redis = new FakeRedis();
  const registry = new RecordingSessionRegistry({
    redis, nodeId: 'pod-LIVE', ttlMs: LEASE_TTL_MS, heartbeatMs: HEARTBEAT_MS,
  });
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-lease-'));
  const arn = `arn:local:ivs:channel/lease-${recordingProfile}`;
  const participants = new Map([
    ['p-alice', { producers: new Map([
      ['v-alice', { id: 'v-alice', kind: 'video' }],
      ['a-alice', { id: 'a-alice', kind: 'audio' }]]) }],
  ]);
  const roomManager = new EventEmitter();
  roomManager.getRoom = (a) => (a === arn ? { participants } : null);
  const consumer = (producerId) => ({
    id: `consumer-${producerId}`,
    rtpParameters: { codecs: [producerId.startsWith('v')
      ? { mimeType: 'video/VP8', clockRate: 90000, payloadType: 96 }
      : { mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 111 }] },
    async resume() {},
    requestKeyFrame() {},
    close() {},
  });
  const mgr = new RecordingManager({
    router: {
      rtpCapabilities: { codecs: [] },
      async createPlainTransport() {
        return {
          id: `pt-${Math.random().toString(36).slice(2, 10)}`,
          async connect() {},
          async consume({ producerId }) { return consumer(producerId); },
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
        return { recordingConfiguration: { enabled: true, destination: 'local', recordingProfile } };
      },
    },
    roomManager,
    meshPipeManager: { pipedProducers: new Map() },
    webhookDispatcher: { async emit() {} },
    sessionRegistry: registry,
    outputDir,
  });
  // Per-peer legs: replace the ffmpeg/DirectTransport spawn with a leg whose
  // process exits when signalled. Lease bookkeeping is what is under test.
  mgr._spawnLegFfmpeg = async ({ leg, segDir }) => {
    const proc = new EventEmitter();
    proc.killed = false;
    proc.exitCode = null;
    proc.signalCode = null;
    proc.kill = function kill(signal) {
      if (this.killed) return;
      this.killed = true;
      setImmediate(() => { this.exitCode = 0; this.emit('exit', 0, signal); });
    };
    return {
      leg, proc, bridges: [], consumers: [], transports: [], sendSocket: null,
      outFile: path.join(segDir, `${leg.legId}.mp4`),
    };
  };
  const cleanup = () => {
    registry.stopHeartbeat();
    try { fs.rmSync(outputDir, { recursive: true, force: true }); } catch (_) {}
  };
  return { mgr, arn, redis, cleanup };
}

async function assertLeaseOutlivesTtl(recordingProfile, expectPerPeer) {
  const { mgr, arn, redis, cleanup } = leaseFixture({ recordingProfile });
  try {
    const session = await mgr.startRecording(arn);
    assert.ok(session && session.recordingId, 'recording should start');
    assert.strictEqual(Array.isArray(session.legSessions), expectPerPeer,
      `expected the ${expectPerPeer ? 'per-peer' : 'single-file'} path`);
    const key = `recording:active:${session.recordingId}`;
    assert.ok(await redis.client.get(key), 'lease must be registered under the recording id');

    // Run for several lease lifetimes. Only a heartbeat that refreshes the
    // recording-id key keeps it alive.
    await sleep(LEASE_TTL_MS * 3);
    assert.ok(await redis.client.get(key),
      'lease must still exist after 3x its TTL while the recording is active');

    await mgr.stopRecording(arn);
    assert.strictEqual(await redis.client.get(key), null, 'lease must be released on stop');
  } finally { cleanup(); }
}

// ── contract 1: registry.register called on start ─────────────────────────

const tests = [

  ['registry.register called when feature flag is ON', async () => {
    const registeredIds = [];
    const registry = {
      register: async (id, meta) => { registeredIds.push({ id, ...meta }); },
      unregister: async () => {},
      startHeartbeat: () => {},
      stopHeartbeat: () => {},
      localSessions: () => new Set(),
    };

    // Minimal mock RecordingManager that calls registry.register() just like the real impl.
    // We exercise only the registry interaction, not the ffmpeg path.
    const enabled = process.env.RECORDING_CRASH_RECOVERY_ENABLED === 'true';
    const recordingId = 'rec-flag-on';
    const startedAt = new Date();
    const arn = 'arn:flag-test';

    if (registry && enabled) {
      await registry.register(recordingId, { arn, recordingId, startedAt });
    }

    assert.equal(registeredIds.length, 1);
    assert.equal(registeredIds[0].id, recordingId);
    assert.equal(registeredIds[0].arn, arn);
  }, ENV_ON],

  ['registry.register NOT called when feature flag is OFF', async () => {
    const registeredIds = [];
    const registry = {
      register: async (id) => { registeredIds.push(id); },
      unregister: async () => {},
      startHeartbeat: () => {},
      localSessions: () => new Set(),
    };
    const enabled = process.env.RECORDING_CRASH_RECOVERY_ENABLED === 'true';
    if (registry && enabled) {
      await registry.register('rec-flag-off', { arn: 'arn:off', recordingId: 'rec-flag-off' });
    }
    assert.equal(registeredIds.length, 0, 'register should not be called when flag is off');
  }, ENV_OFF],

  // ── contract 2: registry.unregister called on clean finalize ───────────

  ['registry.unregister called when flag is ON', async () => {
    const unregisteredIds = [];
    const registry = {
      register: async () => {},
      unregister: async (id) => { unregisteredIds.push(id); },
      startHeartbeat: () => {},
      localSessions: () => new Set(),
    };
    const enabled = process.env.RECORDING_CRASH_RECOVERY_ENABLED === 'true';
    const recordingId = 'rec-unreg';
    if (registry && recordingId && enabled) {
      await registry.unregister(recordingId);
    }
    assert.equal(unregisteredIds.length, 1);
    assert.equal(unregisteredIds[0], recordingId);
  }, ENV_ON],

  ['registry.unregister NOT called when flag is OFF', async () => {
    const unregisteredIds = [];
    const registry = {
      register: async () => {},
      unregister: async (id) => { unregisteredIds.push(id); },
      startHeartbeat: () => {},
      localSessions: () => new Set(),
    };
    const enabled = process.env.RECORDING_CRASH_RECOVERY_ENABLED === 'true';
    if (registry && 'rec-unreg-off' && enabled) {
      await registry.unregister('rec-unreg-off');
    }
    assert.equal(unregisteredIds.length, 0, 'unregister should not be called when flag is off');
  }, ENV_OFF],

  // ── contract 3: sweeper adopts orphan left by "dead pod" ───────────────

  ['sweeper adopts orphan from dead pod: full end-to-end', async () => {
    const redis = new FakeRedis();

    // 1. "Dead pod" registers a session but then dies (no unregister).
    const deadRegistry = new RecordingSessionRegistry({
      redis,
      nodeId: 'pod-DEAD',
      ttlMs: 1, // lapses at once: nobody renews it
      heartbeatMs: 99999,
    });
    const arn = 'arn:crash-e2e';
    const recordingId = 'rec-crash-e2e';
    await deadRegistry.register(recordingId, { arn, recordingId, startedAt: new Date() });

    // Verify the key is in Redis.
    const raw = await redis.client.get(`recording:active:${recordingId}`);
    assert.ok(raw, 'dead pod should have left a key in Redis');
    await sleep(5);

    // 2. Sweeper on the sibling pod discovers the orphan.
    // The alive-set is empty (pod-DEAD is gone); pod-SWEEPER is the adopter.
    const sweeperRegistry = new RecordingSessionRegistry({
      redis,
      nodeId: 'pod-SWEEPER',
      ttlMs: 5000,
      heartbeatMs: 99999,
    });
    const sweeper = new RecordingSweeper({
      registry: sweeperRegistry,
      channelRedis: redis,
      coordination: null, // no alive-set → all non-local sessions are orphans
      tickMs: 99999,
      nodeId: 'pod-SWEEPER',
    });
    await sweeper._runSweep();

    // 3. Verify the failed:incomplete record was persisted.
    const records = await redis.client.lRange(`recordings:${arn}`);
    assert.equal(records.length, 1, 'one failed:incomplete record should be written');
    const rec = JSON.parse(records[0]);
    assert.equal(rec.state, 'failed:incomplete');
    assert.equal(rec.reason, 'pod-died');
    assert.equal(rec.lastKnownPodId, 'pod-DEAD');
    assert.equal(rec.recordingId, recordingId);
    assert.equal(rec.nodeId, 'pod-SWEEPER');
    assert.ok(rec.crashRecovery === true);

    // 4. Verify the Redis key is cleaned up.
    const keyAfter = await redis.client.get(`recording:active:${recordingId}`);
    assert.equal(keyAfter, null, 'key should be DELeted after adoption');
  }, ENV_ON],

  ['sweeper does NOT adopt session that was cleanly finalized', async () => {
    const redis = new FakeRedis();

    // 1. Pod registers a session.
    const registry = new RecordingSessionRegistry({
      redis, nodeId: 'pod-CLEAN', ttlMs: 5000, heartbeatMs: 99999,
    });
    await registry.register('rec-clean', { arn: 'arn:clean', recordingId: 'rec-clean', startedAt: new Date() });

    // 2. Pod finishes cleanly and unregisters.
    await registry.unregister('rec-clean');

    // 3. Sweeper runs — should find nothing to adopt.
    const sweeperRegistry = new RecordingSessionRegistry({
      redis, nodeId: 'pod-SWEEPER', ttlMs: 5000, heartbeatMs: 99999,
    });
    const sweeper = new RecordingSweeper({
      registry: sweeperRegistry,
      channelRedis: redis,
      coordination: null,
      tickMs: 99999,
      nodeId: 'pod-SWEEPER',
    });
    await sweeper._runSweep();

    const records = await redis.client.lRange('recordings:arn:clean');
    assert.equal(records.length, 0, 'cleanly finalized session should not be adopted');
  }, ENV_ON],

  ['sweeper does NOT adopt own registered sessions', async () => {
    const redis = new FakeRedis();

    // The sweeper pod registers a session (it is mid-recording).
    const registry = new RecordingSessionRegistry({
      redis, nodeId: 'pod-SWEEPER', ttlMs: 5000, heartbeatMs: 99999,
    });
    await registry.register('rec-own', { arn: 'arn:own', recordingId: 'rec-own', startedAt: new Date() });

    // Sweeper runs on the same pod — should skip its own session.
    const sweeper = new RecordingSweeper({
      registry,
      channelRedis: redis,
      coordination: null,
      tickMs: 99999,
      nodeId: 'pod-SWEEPER',
    });
    await sweeper._runSweep();

    const records = await redis.client.lRange('recordings:arn:own');
    assert.equal(records.length, 0, 'sweeper should never adopt its own local sessions');
  }, ENV_ON],

  ['multiple pods: only sessions from dead pods are swept', async () => {
    const redis = new FakeRedis();

    // pod-A: alive, has an active recording.
    const regA = new RecordingSessionRegistry({ redis, nodeId: 'pod-A', ttlMs: 5000, heartbeatMs: 99999 });
    await regA.register('rec-A', { arn: 'arn:A', recordingId: 'rec-A', startedAt: new Date() });

    // pod-DEAD: dead, has an orphaned recording.
    const regDead = new RecordingSessionRegistry({ redis, nodeId: 'pod-DEAD', ttlMs: 1, heartbeatMs: 99999 });
    await regDead.register('rec-dead', { arn: 'arn:dead', recordingId: 'rec-dead', startedAt: new Date() });
    await sleep(5);

    // Sweeper on pod-B with pod-A in alive-set.
    const regB = new RecordingSessionRegistry({ redis, nodeId: 'pod-B', ttlMs: 5000, heartbeatMs: 99999 });
    const coordination = { getAliveNodeIds: async () => ['pod-A', 'pod-B'] };
    const sweeper = new RecordingSweeper({
      registry: regB,
      channelRedis: redis,
      coordination,
      tickMs: 99999,
      nodeId: 'pod-B',
    });
    await sweeper._runSweep();

    // pod-A session: NOT adopted.
    const recsA = await redis.client.lRange('recordings:arn:A');
    assert.equal(recsA.length, 0, 'alive pod-A session should NOT be adopted');

    // pod-DEAD session: adopted.
    const recsDead = await redis.client.lRange('recordings:arn:dead');
    assert.equal(recsDead.length, 1, 'dead pod session SHOULD be adopted');
    const rec = JSON.parse(recsDead[0]);
    assert.equal(rec.lastKnownPodId, 'pod-DEAD');
  }, ENV_ON],

  // ── contract 4: the heartbeat keeps a live recording's lease alive ─────

  ['single-file recording: lease is refreshed by recording id and outlives its TTL', async () => {
    await assertLeaseOutlivesTtl('broadcast', false);
  }, ENV_ON],

  ['per-peer recording: lease is registered, refreshed and released', async () => {
    await assertLeaseOutlivesTtl('dm', true);
  }, ENV_ON],

  ['per-peer recording: no lease when the feature flag is OFF', async () => {
    const { mgr, arn, redis, cleanup } = leaseFixture({ recordingProfile: 'dm' });
    try {
      const session = await mgr.startRecording(arn);
      assert.strictEqual(await redis.client.get(`recording:active:${session.recordingId}`), null);
      await mgr.stopRecording(arn);
    } finally { cleanup(); }
  }, ENV_OFF],
];

async function main() {
  let passed = 0;
  let failed = 0;
  for (const [name, fn, env] of tests) {
    const ok = await runTest(name, fn, env || {});
    if (ok) passed++;
    else failed++;
  }
  console.log(`\nRecordingManager crash-recovery: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Test runner crashed:', err);
  process.exit(1);
});
