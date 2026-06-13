/**
 * RecordingSweeper unit tests — Wave 8 Stream 8.7
 *
 * Covers:
 *   - orphan detection: adopts sessions from dead pods, writes failed:incomplete record
 *   - alive-set filter: does NOT sweep sessions from live pods
 *   - idempotent re-runs: sweeperClaims Set prevents double-adoption
 *   - Redis persist failure: retries on next tick (no claim)
 *   - feature gate: no-ops when RECORDING_CRASH_RECOVERY_ENABLED != 'true'
 *   - missing arn: skips persist but still claims and DELetes the lease key
 *   - start/stop lifecycle
 */

'use strict';

const assert = require('assert');
const RecordingSweeper = require('../src/workers/recording-sweeper');
const RecordingSessionRegistry = require('../src/recording/RecordingSessionRegistry');

// ── helpers ──────────────────────────────────────────────────────────────

class FakeRedis {
  constructor() {
    this._store = new Map();
    this.connected = true;
    this.client = this._buildClient();
  }

  _buildClient() {
    const store = this._store;
    return {
      set: async (key, value, opts = {}) => {
        const expiresAt = opts.PX ? Date.now() + opts.PX : null;
        store.set(key, { value, expiresAt });
        return 'OK';
      },
      get: async (key) => {
        const entry = store.get(key);
        if (!entry) return null;
        if (entry.expiresAt != null && entry.expiresAt < Date.now()) {
          store.delete(key); return null;
        }
        return entry.value;
      },
      del: async (key) => { store.delete(key); return 1; },
      pExpire: async () => 1,
      rPush: async (key, value) => {
        if (!store.has(key)) store.set(key, { value: [], expiresAt: null });
        const entry = store.get(key);
        if (!Array.isArray(entry.value)) entry.value = [];
        entry.value.push(value);
        return entry.value.length;
      },
      lRange: async (key) => {
        const entry = store.get(key);
        return entry && Array.isArray(entry.value) ? [...entry.value] : [];
      },
      lTrim: async () => 'OK',
      scan: async (cursor, { MATCH } = {}) => {
        const pattern = MATCH ? MATCH.replace(/\*/g, '.*') : '.*';
        const re = new RegExp('^' + pattern + '$');
        const keys = [...store.keys()].filter((k) => re.test(k));
        return { cursor: 0, keys };
      },
    };
  }
}

function makeRegistry(nodeId = 'pod-sweeper', redis = new FakeRedis()) {
  return new RecordingSessionRegistry({ redis, nodeId, ttlMs: 5000, heartbeatMs: 9999999 });
}

function makeSweeper(opts = {}) {
  const redis = opts.redis || new FakeRedis();
  const registry = opts.registry || makeRegistry('pod-sweeper', redis);
  const coordination = opts.coordination || null;
  const sweeper = new RecordingSweeper({
    registry,
    channelRedis: redis,
    coordination,
    tickMs: 99999999, // never auto-fires in tests
    nodeId: 'pod-sweeper',
  });
  return { sweeper, registry, redis };
}

// Insert an orphan session directly into Redis (as if pod-DEAD wrote it).
async function seedOrphan(redis, { sessionId = 'orphan-1', nodeId = 'pod-DEAD', arn = 'arn:test', recordingId = 'rec-1' } = {}) {
  await redis.client.set(`recording:active:${sessionId}`, JSON.stringify({
    nodeId,
    arn,
    recordingId,
    startedAt: new Date().toISOString(),
    leaseUntil: Date.now() - 1,
  }));
}

async function runTest(name, fn, env = {}) {
  const savedEnv = {};
  for (const [k, v] of Object.entries(env)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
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
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ── tests ─────────────────────────────────────────────────────────────────

const ENV_ON = { RECORDING_CRASH_RECOVERY_ENABLED: 'true' };
const ENV_OFF = { RECORDING_CRASH_RECOVERY_ENABLED: 'false' };

const tests = [
  ['no-op when feature flag is off', async () => {
    const { sweeper, redis } = makeSweeper();
    await seedOrphan(redis);
    await sweeper._runSweep(); // flag not set
    const records = await redis.client.lRange('recordings:arn:test');
    assert.equal(records.length, 0, 'should not persist when flag is off');
  }, ENV_OFF],

  ['adopts orphaned session from dead pod', async () => {
    const { sweeper, redis } = makeSweeper();
    await seedOrphan(redis, { sessionId: 'sess-A', nodeId: 'pod-DEAD', arn: 'arn:dead-channel', recordingId: 'rec-A' });
    await sweeper._runSweep();
    const records = await redis.client.lRange('recordings:arn:dead-channel');
    assert.equal(records.length, 1, 'one failed:incomplete record should be persisted');
    const rec = JSON.parse(records[0]);
    assert.equal(rec.state, 'failed:incomplete');
    assert.equal(rec.reason, 'pod-died');
    assert.equal(rec.lastKnownPodId, 'pod-DEAD');
    assert.equal(rec.recordingId, 'rec-A');
    assert.ok(rec.crashRecovery === true);
  }, ENV_ON],

  ['alive-set filter: skips sessions from live pods', async () => {
    const coordination = {
      getAliveNodeIds: async () => ['pod-DEAD-is-actually-alive'],
    };
    const redis = new FakeRedis();
    const registry = makeRegistry('pod-sweeper', redis);
    const sweeper = new RecordingSweeper({ registry, channelRedis: redis, coordination, tickMs: 99999, nodeId: 'pod-sweeper' });
    await seedOrphan(redis, { sessionId: 'sess-alive', nodeId: 'pod-DEAD-is-actually-alive', arn: 'arn:live' });
    await sweeper._runSweep();
    const records = await redis.client.lRange('recordings:arn:live');
    assert.equal(records.length, 0, 'should not adopt session from a live pod');
  }, ENV_ON],

  ['idempotent: sweeperClaims prevents double-adoption', async () => {
    const { sweeper, redis } = makeSweeper();
    await seedOrphan(redis, { sessionId: 'sess-idem', arn: 'arn:idem', nodeId: 'pod-OLD' });
    await sweeper._runSweep();
    // Manually re-seed the key to simulate a second scan finding the same id.
    await redis.client.set('recording:active:sess-idem', JSON.stringify({
      nodeId: 'pod-OLD', arn: 'arn:idem', recordingId: 'r-idem', startedAt: new Date().toISOString(), leaseUntil: Date.now() - 1,
    }));
    await sweeper._runSweep();
    const records = await redis.client.lRange('recordings:arn:idem');
    assert.equal(records.length, 1, 'second sweep should not re-adopt (sweeperClaims guard)');
  }, ENV_ON],

  ['Redis persist failure: does not claim — retries next tick', async () => {
    const redis = new FakeRedis();
    let callCount = 0;
    redis.client.rPush = async () => { callCount++; throw new Error('Redis down'); };
    const registry = makeRegistry('pod-sweeper', redis);
    const sweeper = new RecordingSweeper({ registry, channelRedis: redis, coordination: null, tickMs: 99999, nodeId: 'pod-sweeper' });
    await seedOrphan(redis, { sessionId: 'sess-fail', arn: 'arn:fail', nodeId: 'pod-DEAD' });
    await sweeper._runSweep();
    // Session should NOT be in sweeperClaims (persist failed).
    assert.ok(!sweeper._sweeperClaims.has('sess-fail'), 'failed persist should not claim the session');
    assert.equal(callCount, 1, 'rPush should have been attempted once');
  }, ENV_ON],

  ['missing arn: skips persist but still claims and DELetes key', async () => {
    const { sweeper, redis } = makeSweeper();
    await redis.client.set('recording:active:sess-noarn', JSON.stringify({
      nodeId: 'pod-DEAD',
      arn: null, // no arn
      recordingId: 'r-noarn',
      startedAt: new Date().toISOString(),
      leaseUntil: Date.now() - 1,
    }));
    await sweeper._runSweep();
    assert.ok(sweeper._sweeperClaims.has('sess-noarn'), 'should still claim to avoid looping');
    const key = await redis.client.get('recording:active:sess-noarn');
    assert.equal(key, null, 'key should be DELeted even without arn');
  }, ENV_ON],

  ['multiple orphans: all get adopted in one sweep', async () => {
    const { sweeper, redis } = makeSweeper();
    for (let i = 0; i < 3; i++) {
      await seedOrphan(redis, { sessionId: `multi-${i}`, nodeId: 'pod-X', arn: `arn:multi-${i}`, recordingId: `r-${i}` });
    }
    await sweeper._runSweep();
    for (let i = 0; i < 3; i++) {
      const recs = await redis.client.lRange(`recordings:arn:multi-${i}`);
      assert.equal(recs.length, 1, `orphan multi-${i} should be adopted`);
    }
  }, ENV_ON],

  ['start/stop lifecycle: timer is set and cleared', async () => {
    const { sweeper } = makeSweeper();
    assert.equal(sweeper._tickTimer, null, 'no timer before start');
    sweeper.start();
    assert.ok(sweeper._tickTimer != null, 'timer should exist after start');
    sweeper.stop();
    assert.equal(sweeper._tickTimer, null, 'timer should be cleared after stop');
    assert.equal(sweeper._running, false);
  }],

  ['start is idempotent', async () => {
    const { sweeper } = makeSweeper();
    sweeper.start();
    const ref = sweeper._tickTimer;
    sweeper.start();
    assert.equal(sweeper._tickTimer, ref, 'second start should not replace timer');
    sweeper.stop();
  }],

  ['stop is idempotent', async () => {
    const { sweeper } = makeSweeper();
    await assert.doesNotReject(() => Promise.resolve(sweeper.stop()));
    await assert.doesNotReject(() => Promise.resolve(sweeper.stop()));
  }],

  ['getAliveNodeIds failure defaults to empty alive-set (all non-local adopted)', async () => {
    const coordination = {
      getAliveNodeIds: async () => { throw new Error('coordination unavailable'); },
    };
    const redis = new FakeRedis();
    const registry = makeRegistry('pod-sweeper', redis);
    const sweeper = new RecordingSweeper({ registry, channelRedis: redis, coordination, tickMs: 99999, nodeId: 'pod-sweeper' });
    await seedOrphan(redis, { sessionId: 'sess-coord-fail', nodeId: 'pod-OTHER', arn: 'arn:coord-fail' });
    await sweeper._runSweep();
    const recs = await redis.client.lRange('recordings:arn:coord-fail');
    assert.equal(recs.length, 1, 'should adopt when coordination fails (no alive-set filter)');
  }, ENV_ON],

  ['no-op when registry is missing', async () => {
    const redis = new FakeRedis();
    const sweeper = new RecordingSweeper({ registry: null, channelRedis: redis, nodeId: 'pod-sweeper' });
    await assert.doesNotReject(() => sweeper._runSweep());
  }, ENV_ON],

  ['DELetes the Redis key after adoption', async () => {
    const { sweeper, redis } = makeSweeper();
    await seedOrphan(redis, { sessionId: 'sess-del', nodeId: 'pod-DEAD', arn: 'arn:del-chan' });
    await sweeper._runSweep();
    const key = await redis.client.get('recording:active:sess-del');
    assert.equal(key, null, 'Redis key should be DELeted after adoption');
  }, ENV_ON],

  ['adopted record has nodeId of the adopting pod', async () => {
    const { sweeper, redis } = makeSweeper();
    await seedOrphan(redis, { sessionId: 'sess-adopter', nodeId: 'pod-DEAD', arn: 'arn:adopter' });
    await sweeper._runSweep();
    const recs = await redis.client.lRange('recordings:arn:adopter');
    const rec = JSON.parse(recs[0]);
    assert.equal(rec.nodeId, 'pod-sweeper', 'adopted record nodeId should be the adopting pod');
    assert.equal(rec.lastKnownPodId, 'pod-DEAD');
  }, ENV_ON],
];

async function main() {
  let passed = 0;
  let failed = 0;
  for (const [name, fn, env] of tests) {
    const ok = await runTest(name, fn, env || {});
    if (ok) passed++;
    else failed++;
  }
  console.log(`\nRecordingSweeper: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Test runner crashed:', err);
  process.exit(1);
});
