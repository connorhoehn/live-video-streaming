'use strict';
/**
 * Unit tests for pruneStaleNodes in src/api/admin/cleanup.js (hub task #2067)
 *
 * Validates timestamp-format handling (ISO string / seconds-epoch / ms-epoch /
 * zero), staleness threshold, kept vs removed nodes, del error → kept, and the
 * no-redisMesh early-return guard.
 */

const assert = require('assert');
const { pruneStaleNodes } = require('../../../src/api/admin/cleanup');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRedisMesh(nodes = [], { delThrows = false } = {}) {
  const deleted = [];
  return {
    getActiveNodes: async () => nodes,
    client: {
      del: async (key) => {
        if (delThrows) throw new Error('redis err');
        deleted.push(key);
      },
    },
    get _deleted() { return deleted; },
  };
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('cleanup.js — pruneStaleNodes');

  await test('returns empty removed/kept when redisMesh is missing', async () => {
    const result = await pruneStaleNodes({});
    assert.deepStrictEqual(result, { removed: [], kept: [] });
  });

  await test('returns empty removed/kept when redisMesh has no client', async () => {
    const result = await pruneStaleNodes({ redisMesh: {} });
    assert.deepStrictEqual(result, { removed: [], kept: [] });
  });

  await test('keeps a node with a recent ms-epoch lastSeen', async () => {
    const recent = Date.now() - 5000; // 5 seconds ago
    const mesh = makeRedisMesh([{ nodeId: 'n1', lastSeen: recent }]);
    const { removed, kept } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed.length, 0);
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0].nodeId, 'n1');
  });

  await test('removes a stale node with ms-epoch lastSeen', async () => {
    const stale = Date.now() - 60_000; // 60 seconds ago
    const mesh = makeRedisMesh([{ nodeId: 'n1', lastSeen: stale }]);
    const { removed } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed.length, 1);
    assert.strictEqual(removed[0].nodeId, 'n1');
    assert.ok(removed[0].ageSec >= 59);
  });

  await test('parses seconds-epoch lastSeen (value < 1e11)', async () => {
    // Seconds-epoch: e.g., Unix timestamp in seconds
    const recentSec = Math.floor((Date.now() - 5000) / 1000); // ~5 s ago, in seconds
    const mesh = makeRedisMesh([{ nodeId: 'n1', lastSeen: recentSec }]);
    const { removed, kept } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed.length, 0);
    assert.strictEqual(kept.length, 1);
  });

  await test('parses ISO string lastSeen', async () => {
    const recent = new Date(Date.now() - 5000).toISOString();
    const mesh = makeRedisMesh([{ nodeId: 'n1', lastSeen: recent }]);
    const { removed, kept } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed.length, 0);
    assert.strictEqual(kept.length, 1);
  });

  await test('removes a node with stale ISO string lastSeen', async () => {
    const stale = new Date(Date.now() - 90_000).toISOString(); // 90 s ago
    const mesh = makeRedisMesh([{ nodeId: 'n1', lastSeen: stale }]);
    const { removed } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed.length, 1);
  });

  await test('lastSeen=0 is kept (falsy guard prevents removal of never-heartbeated nodes)', async () => {
    // When lastSeen=0, `if (lastSeen && ageSec > threshold)` is falsy → node is kept,
    // even though ageSec would be Infinity. Nodes that never reported a heartbeat are
    // not force-evicted — they may just be starting up.
    const mesh = makeRedisMesh([{ nodeId: 'n1', lastSeen: 0 }]);
    const { removed, kept } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed.length, 0);
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0].nodeId, 'n1');
  });

  await test('uses lastHeartbeat when lastSeen is absent', async () => {
    const recent = Date.now() - 5000;
    const mesh = makeRedisMesh([{ nodeId: 'n1', lastHeartbeat: recent }]);
    const { removed, kept } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed.length, 0);
    assert.strictEqual(kept.length, 1);
  });

  await test('uses n.id when nodeId is absent', async () => {
    const stale = Date.now() - 60_000;
    const mesh = makeRedisMesh([{ id: 'node-x', lastSeen: stale }]);
    const { removed } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed[0].nodeId, 'node-x');
  });

  await test('del error moves node to kept with reason', async () => {
    const stale = Date.now() - 60_000;
    const mesh = makeRedisMesh([{ nodeId: 'n1', lastSeen: stale }], { delThrows: true });
    const { removed, kept } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed.length, 0);
    assert.strictEqual(kept.length, 1);
    assert.ok(kept[0].reason, 'should include failure reason');
  });

  await test('processes multiple nodes independently', async () => {
    const stale  = Date.now() - 60_000;
    const recent = Date.now() - 5_000;
    const mesh = makeRedisMesh([
      { nodeId: 'stale-1', lastSeen: stale },
      { nodeId: 'live-1',  lastSeen: recent },
      { nodeId: 'stale-2', lastSeen: stale },
    ]);
    const { removed, kept } = await pruneStaleNodes({ redisMesh: mesh }, { staleAfterSec: 30 });
    assert.strictEqual(removed.length, 2);
    assert.strictEqual(kept.length, 1);
    assert.strictEqual(kept[0].nodeId, 'live-1');
  });

  // ── Summary ─────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
