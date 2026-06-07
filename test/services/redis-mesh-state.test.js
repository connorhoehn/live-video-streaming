/**
 * Unit tests for the per-source / per-arn indexes added to RedisMeshState
 * (E1 punch list, hub#1368). Verifies:
 *
 *   1. `registerStream` writes both the legacy `stream:<room>:<pid>` HASH
 *      AND the per-room + global SET indexes.
 *   2. `updateNodeStatus` writes both the `node:<id>` HASH and the
 *      `active-nodes` SET index.
 *   3. With `RMS_USE_INDEXES=true`, reads consult the SET index and skip
 *      the legacy `KEYS` scan entirely.
 *   4. With the flag off, reads fall back to the legacy `KEYS` pattern.
 *   5. When the index returns empty, reads transparently fall back to
 *      `KEYS` so mixed-version pod fleets stay consistent during rollout.
 *   6. `cleanupExpiredData` prunes expired node HASHes AND their entries
 *      in the `active-nodes` SET.
 *   7. `unregisterStream` / `removeNodeStatus` prune both the HASH and
 *      the SET membership.
 *
 * Uses an in-memory Redis mock with HSET/HGETALL/SADD/SREM/SMEMBERS/KEYS/DEL.
 *
 * Run: node test/services/redis-mesh-state.test.js
 */

'use strict';

const assert = require('assert');

// ── In-memory Redis mock ────────────────────────────────────────────────────
function makeFakeRedis() {
  const hash = new Map();   // key → Map(field → value)
  const sets = new Map();   // key → Set
  let keysCallCount = 0;

  function patternToRegex(pattern) {
    // Tiny KEYS-glob matcher: only the `*` wildcard is used by the code under
    // test; escape everything else.
    const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    return new RegExp('^' + escaped + '$');
  }

  return {
    keysCallCount: () => keysCallCount,
    resetKeysCount: () => { keysCallCount = 0; },
    _hash: hash,
    _sets: sets,
    client: {
      async hSet(key, fields) {
        let h = hash.get(key);
        if (!h) { h = new Map(); hash.set(key, h); }
        for (const [k, v] of Object.entries(fields)) {
          h.set(k, String(v));
        }
        return Object.keys(fields).length;
      },
      async hGetAll(key) {
        const h = hash.get(key);
        if (!h) return {};
        return Object.fromEntries(h.entries());
      },
      async sAdd(key, members) {
        let s = sets.get(key);
        if (!s) { s = new Set(); sets.set(key, s); }
        const list = Array.isArray(members) ? members : [members];
        let added = 0;
        for (const m of list) {
          if (!s.has(m)) { s.add(m); added++; }
        }
        return added;
      },
      async sRem(key, members) {
        const s = sets.get(key);
        if (!s) return 0;
        const list = Array.isArray(members) ? members : [members];
        let removed = 0;
        for (const m of list) {
          if (s.delete(m)) removed++;
        }
        return removed;
      },
      async sMembers(key) {
        const s = sets.get(key);
        if (!s) return [];
        return Array.from(s);
      },
      async keys(pattern) {
        keysCallCount++;
        const rx = patternToRegex(pattern);
        return Array.from(hash.keys()).filter((k) => rx.test(k));
      },
      async del(key) {
        return hash.delete(key) ? 1 : 0;
      },
    },
  };
}

function freshMeshState({ withIndex = false } = {}) {
  // Clear the require cache so the module re-reads the env flag.
  delete require.cache[require.resolve('../../src/services/redis-mesh-state')];
  if (withIndex) {
    process.env.RMS_USE_INDEXES = 'true';
  } else {
    delete process.env.RMS_USE_INDEXES;
  }
  const RedisMeshState = require('../../src/services/redis-mesh-state');
  const fake = makeFakeRedis();
  const mesh = new RedisMeshState({ nodeId: 'sfu-test' });
  mesh.client = fake.client;
  mesh.connected = true;
  return { mesh, fake, RedisMeshState };
}

// ── Tests ───────────────────────────────────────────────────────────────────

async function testRegisterStreamWritesIndex() {
  console.log('  registerStream writes HASH + per-room SET + global SET');
  const { mesh, fake } = freshMeshState();

  const ok = await mesh.registerStream({
    streamId: 's1', participantId: 'p1', roomId: 'room-a',
    sourceNode: 'sfu-test', hasAudio: true, hasVideo: true,
    audioProducerId: 'ap1', videoProducerId: 'vp1',
  });
  assert.strictEqual(ok, true);

  // HASH key written.
  assert.ok(fake._hash.has('stream:room-a:p1'), 'stream HASH should exist');

  // Per-room + global index populated.
  const perRoom = fake._sets.get('streams-by-room:room-a');
  assert.ok(perRoom && perRoom.has('stream:room-a:p1'), 'per-room SET should contain stream key');
  const globalIdx = fake._sets.get('streams-index');
  assert.ok(globalIdx && globalIdx.has('stream:room-a:p1'), 'global SET should contain stream key');
  console.log('  [PASS]');
}

async function testGetActiveStreamsWithIndexFlagOn() {
  console.log('  getActiveStreams (RMS_USE_INDEXES=true) reads SET, no KEYS scan');
  const { mesh, fake } = freshMeshState({ withIndex: true });

  await mesh.registerStream({
    streamId: 's1', participantId: 'p1', roomId: 'room-a',
    sourceNode: 'sfu-test', hasAudio: true, hasVideo: true,
  });
  await mesh.registerStream({
    streamId: 's2', participantId: 'p2', roomId: 'room-b',
    sourceNode: 'sfu-test', hasAudio: false, hasVideo: true,
  });

  fake.resetKeysCount();
  const room = await mesh.getActiveStreams('room-a');
  assert.strictEqual(room.length, 1);
  assert.strictEqual(room[0].streamId, 's1');
  assert.strictEqual(fake.keysCallCount(), 0, 'no KEYS scan when index hits');

  const all = await mesh.getActiveStreams();
  assert.strictEqual(all.length, 2);
  assert.strictEqual(fake.keysCallCount(), 0, 'no KEYS scan for global index either');

  console.log('  [PASS]');
}

async function testGetActiveStreamsFlagOffFallsBackToKEYS() {
  console.log('  getActiveStreams (flag off) falls back to KEYS scan');
  const { mesh, fake } = freshMeshState({ withIndex: false });

  await mesh.registerStream({
    streamId: 's1', participantId: 'p1', roomId: 'room-a',
    sourceNode: 'sfu-test', hasAudio: true, hasVideo: false,
  });

  fake.resetKeysCount();
  const result = await mesh.getActiveStreams('room-a');
  assert.strictEqual(result.length, 1);
  assert.strictEqual(fake.keysCallCount(), 1, 'KEYS should be called once when flag off');
  console.log('  [PASS]');
}

async function testGetActiveStreamsEmptyIndexFallsBack() {
  console.log('  getActiveStreams (flag on, empty index) falls back to KEYS');
  const { mesh, fake } = freshMeshState({ withIndex: true });

  // Simulate an old-code pod that wrote the HASH but not the index.
  await fake.client.hSet('stream:room-x:p1', {
    streamId: 's-old', participantId: 'p1', roomId: 'room-x',
    sourceNode: 'sfu-old', hasAudio: 'true', hasVideo: 'true',
    audioProducerId: '', videoProducerId: '',
    createdAt: new Date().toISOString(),
  });

  fake.resetKeysCount();
  const result = await mesh.getActiveStreams('room-x');
  // Fallback kicks in because the index was empty.
  assert.strictEqual(fake.keysCallCount(), 1, 'KEYS should run as fallback');
  assert.strictEqual(result.length, 1);
  assert.strictEqual(result[0].streamId, 's-old');
  console.log('  [PASS]');
}

async function testUpdateNodeStatusWritesIndex() {
  console.log('  updateNodeStatus writes HASH + active-nodes SET');
  const { mesh, fake } = freshMeshState();

  await mesh.updateNodeStatus({ id: 'sfu-test', host: 'h', port: 3001, rooms: 1, participants: 2 });
  assert.ok(fake._hash.has('node:sfu-test'));
  const idx = fake._sets.get('active-nodes');
  assert.ok(idx && idx.has('node:sfu-test'), 'active-nodes SET should contain the node key');
  console.log('  [PASS]');
}

async function testGetActiveNodesUsesIndex() {
  console.log('  getActiveNodes (flag on) reads active-nodes SET — no KEYS scan');
  const { mesh, fake } = freshMeshState({ withIndex: true });
  await mesh.updateNodeStatus({ id: 'sfu-test', host: 'h', port: 3001 });

  fake.resetKeysCount();
  const nodes = await mesh.getActiveNodes();
  assert.strictEqual(nodes.length, 1);
  assert.strictEqual(nodes[0].id, 'sfu-test');
  assert.strictEqual(fake.keysCallCount(), 0, 'no KEYS scan when index populated');
  console.log('  [PASS]');
}

async function testGetActiveNodesFlagOffFallsBackToKEYS() {
  console.log('  getActiveNodes (flag off) falls back to KEYS scan');
  const { mesh, fake } = freshMeshState({ withIndex: false });
  await mesh.updateNodeStatus({ id: 'sfu-test', host: 'h', port: 3001 });

  fake.resetKeysCount();
  const nodes = await mesh.getActiveNodes();
  assert.strictEqual(nodes.length, 1);
  assert.strictEqual(fake.keysCallCount(), 1, 'KEYS scan should run when flag off');
  console.log('  [PASS]');
}

async function testCleanupExpiredDataPrunesIndex() {
  console.log('  cleanupExpiredData (flag on) prunes HASH + SET membership');
  const { mesh, fake } = freshMeshState({ withIndex: true });

  // updateNodeStatus always writes under `node:<this.nodeId>` — flip nodeId
  // between calls to simulate two distinct cluster members landing in Redis.
  mesh.nodeId = 'sfu-fresh';
  await mesh.updateNodeStatus({ id: 'sfu-fresh', host: 'h', port: 3001 });
  mesh.nodeId = 'sfu-stale';
  await mesh.updateNodeStatus({ id: 'sfu-stale', host: 'h', port: 3002 });
  // Backdate the stale node's lastSeen past the 60s cutoff.
  fake._hash.get('node:sfu-stale').set('lastSeen', new Date(Date.now() - 120000).toISOString());

  await mesh.cleanupExpiredData();

  assert.ok(fake._hash.has('node:sfu-fresh'), 'fresh node should survive');
  assert.ok(!fake._hash.has('node:sfu-stale'), 'stale node HASH should be deleted');

  const idx = fake._sets.get('active-nodes');
  assert.ok(idx.has('node:sfu-fresh'));
  assert.ok(!idx.has('node:sfu-stale'), 'stale node should be pruned from active-nodes SET');
  console.log('  [PASS]');
}

async function testCleanupExpiredDataFlagOffStillWorks() {
  console.log('  cleanupExpiredData (flag off) uses KEYS but still cleans HASH');
  const { mesh, fake } = freshMeshState({ withIndex: false });
  mesh.nodeId = 'sfu-fresh';
  await mesh.updateNodeStatus({ id: 'sfu-fresh', host: 'h', port: 3001 });
  mesh.nodeId = 'sfu-stale';
  await mesh.updateNodeStatus({ id: 'sfu-stale', host: 'h', port: 3002 });
  fake._hash.get('node:sfu-stale').set('lastSeen', new Date(Date.now() - 120000).toISOString());

  fake.resetKeysCount();
  await mesh.cleanupExpiredData();
  assert.strictEqual(fake.keysCallCount(), 1, 'KEYS scan should run when flag off');
  assert.ok(!fake._hash.has('node:sfu-stale'));
  console.log('  [PASS]');
}

async function testUnregisterStreamPrunesIndex() {
  console.log('  unregisterStream removes HASH + per-room SET + global SET');
  const { mesh, fake } = freshMeshState();
  await mesh.registerStream({
    streamId: 's1', participantId: 'p1', roomId: 'room-a',
    sourceNode: 'sfu-test', hasAudio: true, hasVideo: true,
  });

  await mesh.unregisterStream('room-a', 'p1');
  assert.ok(!fake._hash.has('stream:room-a:p1'), 'HASH should be deleted');
  const perRoom = fake._sets.get('streams-by-room:room-a');
  assert.ok(!perRoom || !perRoom.has('stream:room-a:p1'));
  const globalIdx = fake._sets.get('streams-index');
  assert.ok(!globalIdx || !globalIdx.has('stream:room-a:p1'));
  console.log('  [PASS]');
}

async function testRemoveNodeStatusPrunesIndex() {
  console.log('  removeNodeStatus deletes HASH + active-nodes membership');
  const { mesh, fake } = freshMeshState();
  await mesh.updateNodeStatus({ id: 'sfu-test', host: 'h', port: 3001 });

  await mesh.removeNodeStatus();
  assert.ok(!fake._hash.has('node:sfu-test'));
  const idx = fake._sets.get('active-nodes');
  assert.ok(!idx || !idx.has('node:sfu-test'));
  console.log('  [PASS]');
}

async function testExportedKeyConstants() {
  console.log('  exports stable key-namespace constants');
  delete require.cache[require.resolve('../../src/services/redis-mesh-state')];
  const RedisMeshState = require('../../src/services/redis-mesh-state');
  assert.strictEqual(RedisMeshState.STREAMS_BY_ROOM_PREFIX, 'streams-by-room:');
  assert.strictEqual(RedisMeshState.STREAMS_INDEX_KEY, 'streams-index');
  assert.strictEqual(RedisMeshState.ACTIVE_NODES_KEY, 'active-nodes');
  console.log('  [PASS]');
}

async function testDisconnectedShortCircuit() {
  console.log('  reads short-circuit when not connected');
  delete require.cache[require.resolve('../../src/services/redis-mesh-state')];
  const RedisMeshState = require('../../src/services/redis-mesh-state');
  const mesh = new RedisMeshState({ nodeId: 'x' });
  // .connected stays false; methods should return empties / false without
  // touching client.
  assert.deepStrictEqual(await mesh.getActiveStreams(), []);
  assert.deepStrictEqual(await mesh.getActiveNodes(), []);
  assert.strictEqual(await mesh.registerStream({ roomId: 'r', participantId: 'p', hasAudio: true, hasVideo: true }), false);
  assert.strictEqual(await mesh.updateNodeStatus({ id: 'x', host: 'h', port: 1 }), false);
  console.log('  [PASS]');
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function main() {
  console.log('\n=== RedisMeshState per-source/per-arn indexes ===');
  const tests = [
    testRegisterStreamWritesIndex,
    testGetActiveStreamsWithIndexFlagOn,
    testGetActiveStreamsFlagOffFallsBackToKEYS,
    testGetActiveStreamsEmptyIndexFallsBack,
    testUpdateNodeStatusWritesIndex,
    testGetActiveNodesUsesIndex,
    testGetActiveNodesFlagOffFallsBackToKEYS,
    testCleanupExpiredDataPrunesIndex,
    testCleanupExpiredDataFlagOffStillWorks,
    testUnregisterStreamPrunesIndex,
    testRemoveNodeStatusPrunesIndex,
    testExportedKeyConstants,
    testDisconnectedShortCircuit,
  ];

  let failed = 0;
  for (const t of tests) {
    try {
      await t();
    } catch (err) {
      failed++;
      console.error(`  [FAIL] ${t.name}: ${err.message}`);
      console.error(err.stack);
    }
  }

  if (failed === 0) {
    console.log('\nAll RedisMeshState index tests passed.');
    process.exit(0);
  } else {
    console.log(`\n${failed} test(s) failed.`);
    process.exit(1);
  }
}

main();
