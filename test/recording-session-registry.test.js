/**
 * RecordingSessionRegistry unit tests — Wave 8 Stream 8.7
 *
 * Covers:
 *   - register() writes to the in-memory Redis shim with TTL
 *   - heartbeat() extends the TTL (pExpire)
 *   - unregister() deletes the key and removes from localSessions
 *   - listOrphaned() returns sessions whose nodeId is NOT in aliveNodeIds
 *   - listOrphaned() skips sessions registered on THIS pod
 *   - listOrphaned() skips sessions whose nodeId IS in aliveNodeIds
 *   - listOrphaned() handles Redis scan failures gracefully
 *   - startHeartbeat() / stopHeartbeat() manage the interval timer
 *   - register() no-ops when Redis is disconnected
 *   - heartbeat() no-ops when Redis is disconnected
 *   - unregister() no-ops when Redis is disconnected
 */

'use strict';

const assert = require('assert');
const RecordingSessionRegistry = require('../src/recording/RecordingSessionRegistry');

// ── in-memory Redis shim ─────────────────────────────────────────────────

class FakeRedis {
  constructor() {
    this._store = new Map(); // key → { value, expiresAt }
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
          store.delete(key);
          return null;
        }
        return entry.value;
      },
      del: async (key) => {
        store.delete(key);
        return 1;
      },
      pExpire: async (key, ms) => {
        const entry = store.get(key);
        if (!entry) return 0;
        entry.expiresAt = Date.now() + ms;
        return 1;
      },
      scan: async (cursor, { MATCH } = {}) => {
        const pattern = MATCH ? MATCH.replace(/\*/g, '.*') : '.*';
        const re = new RegExp('^' + pattern + '$');
        const keys = [...store.keys()].filter((k) => re.test(k));
        // Simple single-batch scan (cursor always returns 0).
        return { cursor: 0, keys };
      },
    };
  }

  // Test helper: expire a key immediately (simulate TTL expiry).
  expireNow(key) {
    const entry = this._store.get(key);
    if (entry) entry.expiresAt = Date.now() - 1;
  }

  // Test helper: list all live keys.
  liveKeys() {
    const now = Date.now();
    return [...this._store.entries()]
      .filter(([, v]) => v.expiresAt == null || v.expiresAt >= now)
      .map(([k]) => k);
  }
}

// ── helpers ──────────────────────────────────────────────────────────────

function makeRegistry(opts = {}) {
  const redis = opts.redis || new FakeRedis();
  const registry = new RecordingSessionRegistry({
    redis,
    nodeId: opts.nodeId || 'pod-1',
    ttlMs: opts.ttlMs || 5000,
    heartbeatMs: opts.heartbeatMs || 2000,
  });
  return { registry, redis };
}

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

// ── tests ────────────────────────────────────────────────────────────────

const tests = [
  ['register — writes key to Redis with TTL', async () => {
    const { registry, redis } = makeRegistry();
    await registry.register('session-1', { arn: 'arn:foo', recordingId: 'rec-1', startedAt: new Date() });
    const raw = await redis.client.get('recording:active:session-1');
    assert.ok(raw, 'key should exist after register');
    const meta = JSON.parse(raw);
    assert.equal(meta.nodeId, 'pod-1');
    assert.equal(meta.arn, 'arn:foo');
    assert.equal(meta.recordingId, 'rec-1');
    assert.ok(Number.isFinite(meta.leaseUntil));
    assert.ok(registry.localSessions().has('session-1'));
  }],

  ['register — adds sessionId to localSessions', async () => {
    const { registry } = makeRegistry();
    assert.equal(registry.localSessions().size, 0);
    await registry.register('s-a', { arn: 'arn:a', recordingId: 'r-a' });
    assert.ok(registry.localSessions().has('s-a'));
  }],

  ['register — no-op when Redis disconnected', async () => {
    const redis = new FakeRedis();
    redis.connected = false;
    const { registry } = makeRegistry({ redis });
    await assert.doesNotReject(() => registry.register('s-x', { arn: 'arn:x', recordingId: 'r-x' }));
    // key should not have been written (no client)
    const raw = await redis.client.get('recording:active:s-x');
    assert.equal(raw, null);
  }],

  ['heartbeat — extends the lease and the key TTL', async () => {
    const { registry, redis } = makeRegistry({ ttlMs: 5000 });
    await registry.register('s-hb', { arn: 'arn:hb', recordingId: 'r-hb' });
    const entryBefore = redis._store.get('recording:active:s-hb');
    const expiresBefore = entryBefore.expiresAt;
    // Advance time slightly, then heartbeat.
    await new Promise((r) => setTimeout(r, 10));
    await registry.heartbeat('s-hb');
    const entryAfter = redis._store.get('recording:active:s-hb');
    assert.ok(entryAfter.expiresAt >= expiresBefore, 'TTL should be extended');
    assert.ok(JSON.parse(entryAfter.value).leaseUntil > JSON.parse(entryBefore.value).leaseUntil, 'lease renewed');
  }],

  ['heartbeat — no-op on missing key', async () => {
    const { registry } = makeRegistry();
    await assert.doesNotReject(() => registry.heartbeat('nonexistent'));
  }],

  ['heartbeat — no-op when Redis disconnected', async () => {
    const redis = new FakeRedis();
    redis.connected = false;
    const { registry } = makeRegistry({ redis });
    await assert.doesNotReject(() => registry.heartbeat('s-y'));
  }],

  ['unregister — DELetes key and removes from localSessions', async () => {
    const { registry, redis } = makeRegistry();
    await registry.register('s-del', { arn: 'arn:del', recordingId: 'r-del' });
    assert.ok(registry.localSessions().has('s-del'));
    await registry.unregister('s-del');
    assert.ok(!registry.localSessions().has('s-del'));
    const raw = await redis.client.get('recording:active:s-del');
    assert.equal(raw, null);
  }],

  ['unregister — no-op when Redis disconnected', async () => {
    const redis = new FakeRedis();
    redis.connected = false;
    const { registry } = makeRegistry({ redis });
    await assert.doesNotReject(() => registry.unregister('s-z'));
  }],

  ['listOrphaned — returns sessions whose nodeId is not in aliveNodeIds', async () => {
    const { registry, redis } = makeRegistry({ nodeId: 'pod-A' });
    // Manually insert a session from a dead pod (pod-DEAD).
    await redis.client.set('recording:active:orphan-1', JSON.stringify({
      nodeId: 'pod-DEAD',
      arn: 'arn:dead',
      recordingId: 'rec-dead',
      startedAt: new Date().toISOString(),
      leaseUntil: Date.now() - 1,
    }));
    const aliveSet = new Set(['pod-A', 'pod-B']);
    const orphans = await registry.listOrphaned(aliveSet);
    assert.equal(orphans.length, 1);
    assert.equal(orphans[0].sessionId, 'orphan-1');
    assert.equal(orphans[0].nodeId, 'pod-DEAD');
    assert.equal(orphans[0].arn, 'arn:dead');
  }],

  ['listOrphaned — skips sessions belonging to this pod (localSessions)', async () => {
    const { registry } = makeRegistry({ nodeId: 'pod-A' });
    await registry.register('my-session', { arn: 'arn:mine', recordingId: 'r-mine' });
    const orphans = await registry.listOrphaned(new Set());
    const ids = orphans.map((o) => o.sessionId);
    assert.ok(!ids.includes('my-session'), 'own sessions should not be orphaned');
  }],

  ['listOrphaned — skips sessions whose nodeId is in aliveNodeIds', async () => {
    const { registry, redis } = makeRegistry({ nodeId: 'pod-A' });
    await redis.client.set('recording:active:alive-session', JSON.stringify({
      nodeId: 'pod-B',
      arn: 'arn:alive',
      recordingId: 'r-alive',
      startedAt: new Date().toISOString(),
      leaseUntil: Date.now() + 10000,
    }));
    const orphans = await registry.listOrphaned(new Set(['pod-A', 'pod-B']));
    const ids = orphans.map((o) => o.sessionId);
    assert.ok(!ids.includes('alive-session'), 'alive pod sessions should not be orphaned');
  }],

  ['listOrphaned — skips own nodeId even with empty aliveSet', async () => {
    const { registry, redis } = makeRegistry({ nodeId: 'pod-A' });
    await redis.client.set('recording:active:self-session', JSON.stringify({
      nodeId: 'pod-A', // same as this pod
      arn: 'arn:self',
      recordingId: 'r-self',
      startedAt: new Date().toISOString(),
      leaseUntil: Date.now() + 10000,
    }));
    const orphans = await registry.listOrphaned(new Set());
    const ids = orphans.map((o) => o.sessionId);
    assert.ok(!ids.includes('self-session'), 'own nodeId sessions should never be listed as orphaned');
  }],

  ['listOrphaned — handles Redis scan failure gracefully', async () => {
    const redis = new FakeRedis();
    redis.client.scan = async () => { throw new Error('Redis scan blown up'); };
    const { registry } = makeRegistry({ redis });
    const orphans = await registry.listOrphaned(new Set());
    assert.deepEqual(orphans, []);
  }],

  ['listOrphaned — returns empty array when Redis disconnected', async () => {
    const redis = new FakeRedis();
    redis.connected = false;
    const { registry } = makeRegistry({ redis });
    const orphans = await registry.listOrphaned(new Set());
    assert.deepEqual(orphans, []);
  }],

  ['startHeartbeat / stopHeartbeat — manages interval lifecycle', async () => {
    const { registry } = makeRegistry({ heartbeatMs: 50 });
    registry.startHeartbeat();
    assert.ok(registry._heartbeatTimer != null, 'timer should be set after start');
    registry.stopHeartbeat();
    assert.equal(registry._heartbeatTimer, null, 'timer should be cleared after stop');
  }],

  ['startHeartbeat — idempotent (second call is no-op)', async () => {
    const { registry } = makeRegistry();
    registry.startHeartbeat();
    const timerRef = registry._heartbeatTimer;
    registry.startHeartbeat();
    assert.equal(registry._heartbeatTimer, timerRef, 'second call should not replace timer');
    registry.stopHeartbeat();
  }],

  ['localSessions — returns set of registered session IDs', async () => {
    const { registry } = makeRegistry();
    await registry.register('s1', { arn: 'a', recordingId: 'r1' });
    await registry.register('s2', { arn: 'b', recordingId: 'r2' });
    const ls = registry.localSessions();
    assert.ok(ls.has('s1'));
    assert.ok(ls.has('s2'));
    assert.equal(ls.size, 2);
  }],

  ['register — no-op when sessionId is falsy', async () => {
    const { registry } = makeRegistry();
    await assert.doesNotReject(() => registry.register('', {}));
    await assert.doesNotReject(() => registry.register(null, {}));
    await assert.doesNotReject(() => registry.register(undefined, {}));
  }],

  // ── lastKnownPodId semantics contract ──────────────────────────────────
  //
  // The `nodeId` stored in the Redis lease by register() is the
  // singleton-elected pod running RecordingManager/ffmpeg — NOT the
  // WHIP-producer's owner pod.  These two pods are different in a multi-pod
  // cluster where the producer lands on sfu-2 but the elected recording pod
  // is sfu-0.  The sweeper copies this nodeId into lastKnownPodId so
  // operators know which pod held the ffmpeg process at crash time.
  //
  // This test encodes that contract: the registered payload's nodeId equals
  // the registry's own nodeId (the recording pod), and listOrphaned()
  // surfaces that same nodeId on the orphan object — which becomes
  // lastKnownPodId in the failed:incomplete record.

  ['lastKnownPodId semantics: nodeId is the recording pod, not the producer pod', async () => {
    // Simulate a 2-pod cluster where:
    //   recording-pod  = sfu-elected (singleton-elected; runs RecordingManager/ffmpeg)
    //   producer-pod   = sfu-producer (received the WHIP publish but does NOT manage ffmpeg)
    //   sweeper-pod    = sfu-sweeper  (a third pod that runs the orphan sweeper)
    const RECORDING_POD = 'sfu-elected';
    const PRODUCER_POD  = 'sfu-producer';
    const SWEEPER_POD   = 'sfu-sweeper';

    // Step 1: the elected recording pod registers its session.
    const sharedRedis = new FakeRedis();
    const { registry: recordingRegistry } = makeRegistry({ nodeId: RECORDING_POD, redis: sharedRedis, ttlMs: 1 });
    await recordingRegistry.register('session-lkp', { arn: 'arn:lkp', recordingId: 'rec-lkp' });

    // The stored payload must carry nodeId = RECORDING_POD.
    const raw = await sharedRedis.client.get('recording:active:session-lkp');
    assert.ok(raw, 'lease key must exist');
    const meta = JSON.parse(raw);
    assert.equal(meta.nodeId, RECORDING_POD,
      'nodeId in lease must be the singleton-elected recording pod');
    assert.notEqual(meta.nodeId, PRODUCER_POD,
      'nodeId must NOT be the WHIP-producer owner pod');

    // Step 2: the sweeper pod (a sibling) runs listOrphaned().
    // It uses a separate registry instance with its own nodeId (sfu-sweeper),
    // sharing the same Redis store.  The recording pod has died — it is absent
    // from the alive-set — but the producer pod is still alive.
    await new Promise((r) => setTimeout(r, 5)); // the lease lapses
    const { registry: sweeperRegistry } = makeRegistry({ nodeId: SWEEPER_POD, redis: sharedRedis });

    // Producer still alive; recording pod (RECORDING_POD) is dead (not in aliveNodeIds).
    const orphans = await sweeperRegistry.listOrphaned(new Set([PRODUCER_POD, SWEEPER_POD]));
    assert.equal(orphans.length, 1, 'session should be orphaned (recording pod died)');
    assert.equal(orphans[0].nodeId, RECORDING_POD,
      'orphan.nodeId (→lastKnownPodId) must be the recording pod, not the producer pod');
    assert.notEqual(orphans[0].nodeId, PRODUCER_POD,
      'orphan.nodeId must not be the producer pod even though the producer pod is still alive');
  }],
];

async function main() {
  let passed = 0;
  let failed = 0;
  for (const [name, fn] of tests) {
    const ok = await runTest(name, fn);
    if (ok) passed++;
    else failed++;
  }
  console.log(`\nRecordingSessionRegistry: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('Test runner crashed:', err);
  process.exit(1);
});
