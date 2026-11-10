/**
 * Unit tests for src/workers/channel-reaper.js.
 *
 * Covers the reaper's ghost-channel detection heuristic and the
 * start/stop lifecycle used by SingletonManager. SingletonManager-level
 * leader-election behavior is tested separately via the cluster-singletons
 * tests in distributed-core.
 *
 * Run with: node test/channel-reaper.test.js
 */

'use strict';

const assert = require('assert');
const ChannelReaper = require('../src/workers/channel-reaper');
const ChannelRouter = require('../src/cluster/ChannelRouter');
const FencedLeaseStore = require('../src/cluster/FencedLeaseStore');
const SessionStore = require('../src/services/sessionStore');
const { FakeLeaseRedis } = require('./helpers/fake-lease-redis');

const LEASE_PREFIX = 'lvs:lock:channel-owner:';
const QUIET = { info() {}, warn() {}, debug() {}, error() {} };

// A real ChannelRouter over a real FencedLeaseStore on an in-memory Redis
// port: ownership is read through the same API the cluster claims with.
function makeRouterRig() {
  const redis = new FakeLeaseRedis();
  const store = new FencedLeaseStore({ redis, keyPrefix: LEASE_PREFIX, leaseMs: 30000 });
  const router = new ChannelRouter({
    cluster: { router: null, clusterManager: null },
    nodeId: 'sfu-2',
    leaseStore: store,
    logger: QUIET,
  });
  const own = (arn) => store.acquire(arn, { owner: router._leaseOwner(arn) });
  return { redis, store, router, own };
}

function runTest(name, fn) {
  return (async () => {
    try {
      await fn();
      console.log(`PASS  ${name}`);
      return true;
    } catch (err) {
      console.error(`FAIL  ${name}: ${err && err.message}`);
      if (err && err.stack) console.error(err.stack);
      return false;
    }
  })();
}

function makeChannelStore({ channels = [], onDelete } = {}) {
  const deletions = [];
  return {
    deletions,
    list: async () => channels,
    delete: async (arn) => {
      deletions.push(arn);
      if (onDelete) await onDelete(arn);
    },
    redis: {
      client: {
        // The legacy `channel:owner:<arn>` key is never written; if the
        // reaper reads it, this fails the test.
        get: async (key) => { throw new Error(`reaper must not read raw redis key ${key}`); },
      },
    },
  };
}

// A real SessionStore over a tiny in-memory node-redis stand-in. `sessions`
// seeds session records (the sessions-API provenance marker) for the given
// ARNs; idle for 2h with no participants unless overridden.
function makeSessionStore({ sessions = [], connected = true, failReads = false } = {}) {
  const hashes = new Map();
  const ended = [];
  const client = {
    async hGetAll(key) {
      if (failReads) throw new Error('redis read failed');
      return { ...(hashes.get(key) || {}) };
    },
    async hSet(key, obj) { hashes.set(key, { ...(hashes.get(key) || {}), ...obj }); },
    async sMembers() { return []; },
    async del(keys) { for (const k of [].concat(keys)) hashes.delete(k); },
  };
  const idleSince = String(Date.now() - 2 * 60 * 60 * 1000);
  for (const entry of sessions) {
    const { sid, ...over } = typeof entry === 'string' ? { sid: entry } : entry;
    hashes.set(`session:${sid}`, {
      sid, lobbyName: '', creatorId: 'u', createdAt: idleSince, lastActiveAt: idleSince,
      expiresAt: idleSince, participantCount: '0', status: 'idle', metadata: '{}', ...over,
    });
  }
  const store = new SessionStore({ redisMesh: { connected, client } });
  const end = store.end.bind(store);
  store.end = async (sid) => { ended.push(sid); return end(sid); };
  store.ended = ended;
  return store;
}

// ── Tests ────────────────────────────────────────────────────────────────

async function testDeletesGhostChannel() {
  // Channel created 5h ago, no owner key → ghost. Reaper should delete it.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({
    channels: [{ arn: 'arn:ghost', createdAt: longAgo }],
  });
  const { router } = makeRouterRig();
  const sessionStore = makeSessionStore({ sessions: ['arn:ghost'] });
  const reaper = new ChannelReaper({ channelStore, channelRouter: router, sessionStore });
  const delta = await reaper.runOnce();
  assert.strictEqual(delta.deleted, 1, 'should delete the ghost');
  assert.deepStrictEqual(sessionStore.ended, ['arn:ghost'], 'its session record goes with it');
  assert.deepStrictEqual(channelStore.deletions, ['arn:ghost']);
}

async function testKeepsYoungChannel() {
  // Channel created 30 minutes ago → too young; keep.
  const recent = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({
    channels: [{ arn: 'arn:young', createdAt: recent }],
  });
  const { router } = makeRouterRig();
  const reaper = new ChannelReaper({ channelStore, channelRouter: router });
  const delta = await reaper.runOnce();
  assert.strictEqual(delta.deleted, 0);
  assert.strictEqual(delta.kept, 1);
  assert.deepStrictEqual(channelStore.deletions, []);
}

async function testKeepsChannelWithLiveOwner() {
  // Channel old enough to be a candidate, but has a fresh owner key →
  // someone's currently publishing. Keep.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({
    channels: [{ arn: 'arn:owned', createdAt: longAgo }, { arn: 'arn:expired', createdAt: longAgo }],
  });
  const { router, redis, own } = makeRouterRig();
  await own('arn:owned');
  await own('arn:expired');
  redis.expire(`${LEASE_PREFIX}arn:expired`); // its TTL ran out
  const sessionStore = makeSessionStore({ sessions: ['arn:owned', 'arn:expired'] });
  const reaper = new ChannelReaper({ channelStore, channelRouter: router, sessionStore });
  const delta = await reaper.runOnce();
  assert.deepStrictEqual(channelStore.deletions, ['arn:expired'], 'only the expired lease is reaped');
  assert.strictEqual(delta.deleted, 1);
  assert.strictEqual(delta.kept, 1, 'the channel with a live fenced lease is kept');
}

async function testKeepsEverythingWithoutRouter() {
  // Ownership cannot be confirmed without a router: never delete blind.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({ channels: [{ arn: 'arn:x', createdAt: longAgo }] });
  const delta = await new ChannelReaper({ channelStore }).runOnce();
  assert.strictEqual(delta.deleted, 0);
  assert.strictEqual(delta.kept, 1);
}

async function testRespectsLimit() {
  // 10 ghost candidates but limit=3 → only 3 deleted, rest deferred to next tick.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channels = [];
  for (let i = 0; i < 10; i++) channels.push({ arn: `arn:ghost-${i}`, createdAt: longAgo });
  const channelStore = makeChannelStore({ channels });
  const sessionStore = makeSessionStore({ sessions: channels.map((c) => c.arn) });
  const reaper = new ChannelReaper({ channelStore, channelRouter: makeRouterRig().router, sessionStore, limit: 3 });
  const delta = await reaper.runOnce();
  assert.strictEqual(delta.deleted, 3, 'should respect limit');
  assert.strictEqual(channelStore.deletions.length, 3);
}

async function testFailsSafeOnRedisFlap() {
  // If redis.get throws, the reaper must treat the channel as "kept"
  // rather than deleting a possibly-live channel.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({
    channels: [{ arn: 'arn:flap', createdAt: longAgo }],
  });
  const { router, redis } = makeRouterRig();
  redis.failNext(5);
  const reaper = new ChannelReaper({ channelStore, channelRouter: router });
  const delta = await reaper.runOnce();
  assert.strictEqual(delta.deleted, 0, 'must not delete when ownership cannot be checked');
  assert.strictEqual(delta.kept, 1);
}

async function testCountsErrorsOnDeleteFailure() {
  // channelStore.delete throws → count as error, keep going through the rest.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({
    channels: [{ arn: 'arn:a', createdAt: longAgo }, { arn: 'arn:b', createdAt: longAgo }],
    onDelete: async (arn) => { if (arn === 'arn:a') throw new Error('boom'); },
  });
  const sessionStore = makeSessionStore({ sessions: ['arn:a', 'arn:b'] });
  const reaper = new ChannelReaper({ channelStore, channelRouter: makeRouterRig().router, sessionStore });
  const delta = await reaper.runOnce();
  assert.strictEqual(delta.deleted, 1, 'arn:b should still delete despite arn:a failing');
  assert.strictEqual(delta.errors, 1);
}

async function testKeepsPreProvisionedChannel() {
  // A broadcast channel created via POST /api/channels days ago, never
  // published (no owner lease), has no session record. Its stream key is
  // with an encoder; the reaper must never delete it.
  const daysAgo = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({
    channels: [
      { arn: 'arn:broadcast', createdAt: daysAgo, type: 'STANDARD' },
      { arn: 'arn:hangout', createdAt: daysAgo },
    ],
  });
  const sessionStore = makeSessionStore({ sessions: ['arn:hangout'] });
  const reaper = new ChannelReaper({ channelStore, channelRouter: makeRouterRig().router, sessionStore });
  const delta = await reaper.runOnce();
  assert.deepStrictEqual(channelStore.deletions, ['arn:hangout'], 'only the session channel is reaped');
  assert.strictEqual(delta.kept, 1);
  assert.strictEqual(reaper.stats.provenanceKept, 1);
}

async function testKeepsEverythingWithoutSessionStore() {
  // Provenance cannot be determined without a (connected) SessionStore.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channels = [{ arn: 'arn:x', createdAt: longAgo }];
  for (const sessionStore of [undefined, makeSessionStore({ sessions: ['arn:x'], connected: false })]) {
    const channelStore = makeChannelStore({ channels });
    const delta = await new ChannelReaper({ channelStore, channelRouter: makeRouterRig().router, sessionStore }).runOnce();
    assert.strictEqual(delta.deleted, 0);
    assert.strictEqual(delta.kept, 1);
  }
}

async function testKeepsChannelWhenSessionReadFails() {
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({ channels: [{ arn: 'arn:x', createdAt: longAgo }] });
  const sessionStore = makeSessionStore({ sessions: ['arn:x'], failReads: true });
  const delta = await new ChannelReaper({ channelStore, channelRouter: makeRouterRig().router, sessionStore }).runOnce();
  assert.strictEqual(delta.deleted, 0, 'an unreadable session record must not be treated as reapable');
}

async function testKeepsLiveSession() {
  // Session channel, old, owner lease gone, but a participant is still in it.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({ channels: [{ arn: 'arn:live', createdAt: longAgo }] });
  const sessionStore = makeSessionStore({ sessions: [{ sid: 'arn:live', participantCount: '2' }] });
  const reaper = new ChannelReaper({ channelStore, channelRouter: makeRouterRig().router, sessionStore });
  const delta = await reaper.runOnce();
  assert.strictEqual(delta.deleted, 0);
  assert.strictEqual(reaper.stats.sessionKept, 1);
}

async function testNoopWithoutRedis() {
  // No redis available → reaper is a no-op (does not throw).
  const reaper = new ChannelReaper({ channelStore: { list: async () => [], delete: async () => {} } });
  const delta = await reaper.runOnce();
  assert.deepStrictEqual(delta, { deleted: 0, kept: 0, errors: 0 });
}

async function testStartIsNoopWithoutRedis() {
  // start() guard: must not arm a timer if there's no redis to query.
  const reaper = new ChannelReaper({ channelStore: { list: async () => [], delete: async () => {} } });
  reaper.start();
  assert.strictEqual(reaper.timer, null, 'timer should NOT be set');
  await reaper.stop();
}

async function testStartStopLifecycle() {
  // Healthy lifecycle — timer is armed on start, cleared on stop.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({ channels: [{ arn: 'arn:x', createdAt: longAgo }] });
  const reaper = new ChannelReaper({ channelStore, tickMs: 60000 });
  reaper.start();
  assert.ok(reaper.timer, 'timer should be armed');
  reaper.start(); // idempotent
  assert.ok(reaper.timer);
  await reaper.stop();
  assert.strictEqual(reaper.timer, null);
}

async function main() {
  console.log('\n=== channel-reaper ===');
  const results = await Promise.all([
    runTest('deletes ghost channel (old + no owner)', testDeletesGhostChannel),
    runTest('keeps young channel', testKeepsYoungChannel),
    runTest('keeps channel with live fenced lease, reaps the expired one', testKeepsChannelWithLiveOwner),
    runTest('keeps everything when no router can confirm ownership', testKeepsEverythingWithoutRouter),
    runTest('respects per-tick limit', testRespectsLimit),
    runTest('fails safe when the lease read throws', testFailsSafeOnRedisFlap),
    runTest('counts errors on delete failure', testCountsErrorsOnDeleteFailure),
    runTest('keeps a pre-provisioned channel with no session record', testKeepsPreProvisionedChannel),
    runTest('keeps everything without a connected session store', testKeepsEverythingWithoutSessionStore),
    runTest('keeps a channel whose session record cannot be read', testKeepsChannelWhenSessionReadFails),
    runTest('keeps a session channel with live participants', testKeepsLiveSession),
    runTest('no-op without redis', testNoopWithoutRedis),
    runTest('start() is no-op without redis', testStartIsNoopWithoutRedis),
    runTest('start/stop lifecycle is idempotent', testStartStopLifecycle),
  ]);
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => { console.error('crashed:', err); process.exit(2); });
