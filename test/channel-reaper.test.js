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

function makeChannelStore({ channels = [], owners = {}, onDelete } = {}) {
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
        get: async (key) => {
          const arn = key.replace(/^channel:owner:/, '');
          return owners[arn] || null;
        },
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
  const reaper = new ChannelReaper({ channelStore });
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
  const reaper = new ChannelReaper({ channelStore });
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
    channels: [{ arn: 'arn:owned', createdAt: longAgo }],
    owners: { 'arn:owned': 'sfu-2' },
  });
  const reaper = new ChannelReaper({ channelStore });
  const delta = await reaper.runOnce();
  assert.strictEqual(delta.deleted, 0);
  assert.strictEqual(delta.kept, 1);
}

async function testRespectsLimit() {
  // 10 ghost candidates but limit=3 → only 3 deleted, rest deferred to next tick.
  const longAgo = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
  const channels = [];
  for (let i = 0; i < 10; i++) channels.push({ arn: `arn:ghost-${i}`, createdAt: longAgo });
  const channelStore = makeChannelStore({ channels });
  const reaper = new ChannelReaper({ channelStore, limit: 3 });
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
  channelStore.redis.client.get = async () => { throw new Error('redis unreachable'); };
  const reaper = new ChannelReaper({ channelStore });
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
  const reaper = new ChannelReaper({ channelStore });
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
    runTest('keeps channel with live owner', testKeepsChannelWithLiveOwner),
    runTest('respects per-tick limit', testRespectsLimit),
    runTest('fails safe when redis.get throws', testFailsSafeOnRedisFlap),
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
