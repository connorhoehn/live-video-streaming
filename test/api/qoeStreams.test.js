'use strict';
/**
 * Unit tests for src/api/qoeStreams.js (hub task #2092).
 */

const assert = require('assert');
const qoeStreamsHandler = require('../../src/api/qoeStreams');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)    { this.body = obj; return this; },
  };
  return res;
}

function makeCollector(overrides = {}) {
  return {
    getNodeStats:   () => ({ cpu: 0.1 }),
    getStreamStats: () => [{ id: 's1' }],
    getPipeStats:   () => [],
    ...overrides,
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
  console.log('qoeStreams.js — GET /api/qoe-streams');

  await test('503 when qoeCollector is not initialized', async () => {
    const h = qoeStreamsHandler({ qoeCollector: null });
    const res = makeRes();
    h({}, res);
    assert.strictEqual(res.statusCode, 503);
    assert.ok(res.body.error);
  });

  await test('200 with node/streams/pipedStreams from collector', async () => {
    const h = qoeStreamsHandler({ qoeCollector: makeCollector() });
    const res = makeRes();
    h({}, res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body.node, { cpu: 0.1 });
    assert.deepStrictEqual(res.body.streams, [{ id: 's1' }]);
    assert.deepStrictEqual(res.body.pipedStreams, []);
  });

  await test('500 on unexpected error', async () => {
    const h = qoeStreamsHandler({
      qoeCollector: { getNodeStats: () => { throw new Error('stat crash'); } },
    });
    const res = makeRes();
    h({}, res);
    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.body.error);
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
