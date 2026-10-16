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

// ── Tests ────────────────────────────────────────────────────────────────

async function testDeletesGhostChannel() {
  // Channel created 5h ago, no owner key → ghost. Reaper should delete it.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channelStore = makeChannelStore({
    channels: [{ arn: 'arn:ghost', createdAt: longAgo }],
  });
  const { router } = makeRouterRig();
  const reaper = new ChannelReaper({ channelStore, channelRouter: router });
  const delta = await reaper.runOnce();
  assert.strictEqual(delta.deleted, 1, 'should delete the ghost');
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
  const reaper = new ChannelReaper({ channelStore, channelRouter: router });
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
  const reaper = new ChannelReaper({ channelStore, channelRouter: makeRouterRig().router, limit: 3 });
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
  const reaper = new ChannelReaper({ channelStore, channelRouter: makeRouterRig().router });
  const delta = await reaper.runOnce();
  assert.strictEqual(delta.deleted, 1, 'arn:b should still delete despite arn:a failing');
  assert.strictEqual(delta.errors, 1);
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
    runTest('no-op without redis', testNoopWithoutRedis),
    runTest('start() is no-op without redis', testStartIsNoopWithoutRedis),
    runTest('start/stop lifecycle is idempotent', testStartStopLifecycle),
  ]);
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => { console.error('crashed:', err); process.exit(2); });
