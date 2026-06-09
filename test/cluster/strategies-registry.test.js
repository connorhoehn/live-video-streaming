// test/cluster/strategies-registry.test.js
//
// Unit tests for the placement strategy pipeline runner.
//   - env parsing (LVS_PLACEMENT_PIPELINE shape)
//   - early-exit on first non-null redirect
//   - skip-and-continue on strategy throw / timeout
//   - metricsHooks.onDecision is called with correct outcome
//   - per-strategy timeout enforcement

'use strict';

const assert = require('assert');
const path = require('path');

const registryPath = path.resolve(__dirname, '..', '..', 'src', 'cluster', 'strategies', 'registry.js');
delete require.cache[require.resolve(registryPath)];
const buildRegistry = require(registryPath);
const { parsePipelineEnv, DEFAULT_PIPELINE, PER_STRATEGY_TIMEOUT_MS } = buildRegistry;

function quietLogger() {
  return { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
}

async function run() {
  const tests = [];
  const t = (name, fn) => tests.push({ name, fn });

  t('parsePipelineEnv: unset → null', () => {
    assert.strictEqual(parsePipelineEnv(undefined), null);
    assert.strictEqual(parsePipelineEnv(null), null);
  });

  t('parsePipelineEnv: empty string → [] (explicit disable)', () => {
    assert.deepStrictEqual(parsePipelineEnv(''), []);
    assert.deepStrictEqual(parsePipelineEnv('   '), []);
  });

  t('parsePipelineEnv: comma list with whitespace', () => {
    assert.deepStrictEqual(parsePipelineEnv('room-affine, load-aware'),
      ['room-affine', 'load-aware']);
    assert.deepStrictEqual(parsePipelineEnv(' a , b , c '), ['a', 'b', 'c']);
  });

  t('parsePipelineEnv: filters empty fragments', () => {
    assert.deepStrictEqual(parsePipelineEnv('a,,b,'), ['a', 'b']);
  });

  t('default pipeline includes room-affine + load-aware', () => {
    assert.deepStrictEqual(DEFAULT_PIPELINE, ['room-affine', 'load-aware']);
  });

  t('registry builds with explicit pipeline (load-aware only)', () => {
    const r = buildRegistry({
      pipeline: ['load-aware'],
      logger: quietLogger(),
    });
    assert.strictEqual(r.enabled, true);
    assert.strictEqual(r.strategies.length, 1);
    assert.strictEqual(r.strategies[0].id, 'load-aware');
  });

  t('registry drops room-affine when no roomLeaseStore provided', () => {
    const r = buildRegistry({
      pipeline: ['room-affine', 'load-aware'],
      logger: quietLogger(),
    });
    // room-affine drops with a warn; load-aware survives.
    assert.strictEqual(r.strategies.length, 1);
    assert.strictEqual(r.strategies[0].id, 'load-aware');
  });

  t('registry with empty pipeline → enabled=false', () => {
    const r = buildRegistry({ pipeline: [], logger: quietLogger() });
    assert.strictEqual(r.enabled, false);
    assert.strictEqual(r.strategies.length, 0);
  });

  t('pipeline early-exits on first non-null redirect', async () => {
    const calls = [];
    const fakeA = { id: 'fakeA', description: 'fake A',
      async pick() { calls.push('A'); return { redirect: 'sfu-9', reason: 'fakeA-win' }; } };
    const fakeB = { id: 'fakeB', description: 'fake B',
      async pick() { calls.push('B'); return { redirect: null, reason: 'never' }; } };
    // Build a registry with just load-aware then surgically replace its
    // strategies array (test-only — exercises the runner, not the build).
    const r = buildRegistry({ pipeline: ['load-aware'], logger: quietLogger() });
    r.strategies.length = 0;
    r.strategies.push(fakeA, fakeB);
    const result = await r.runPlacementPipeline({ arn: 'arn:1', selfNodeId: 'sfu-0' });
    assert.strictEqual(result.redirect, 'sfu-9');
    assert.strictEqual(result.reason, 'fakeA-win');
    assert.deepStrictEqual(calls, ['A']);
  });

  t('pipeline skips strategy that throws and continues to the next', async () => {
    const calls = [];
    const fakeA = { id: 'fakeA', description: '',
      async pick() { calls.push('A'); throw new Error('boom'); } };
    const fakeB = { id: 'fakeB', description: '',
      async pick() { calls.push('B'); return { redirect: 'sfu-7', reason: 'fakeB-win' }; } };
    const r = buildRegistry({ pipeline: ['load-aware'], logger: quietLogger() });
    r.strategies.length = 0;
    r.strategies.push(fakeA, fakeB);
    const result = await r.runPlacementPipeline({ arn: 'arn:1', selfNodeId: 'sfu-0' });
    assert.deepStrictEqual(calls, ['A', 'B']);
    assert.strictEqual(result.redirect, 'sfu-7');
  });

  t('pipeline returns null when all strategies abstain', async () => {
    const fake = { id: 'fake', description: '',
      async pick() { return { redirect: null, reason: 'abstain' }; } };
    const r = buildRegistry({ pipeline: ['load-aware'], logger: quietLogger() });
    r.strategies.length = 0;
    r.strategies.push(fake);
    const result = await r.runPlacementPipeline({ arn: 'arn:1', selfNodeId: 'sfu-0' });
    assert.strictEqual(result.redirect, null);
    assert.strictEqual(result.reason, 'pipeline-exhausted');
  });

  t('pipeline rejects self-redirect (treats as null)', async () => {
    const fakeSelf = { id: 'fake', description: '',
      async pick() { return { redirect: 'sfu-0', reason: 'broken' }; } };
    const r = buildRegistry({ pipeline: ['load-aware'], logger: quietLogger() });
    r.strategies.length = 0;
    r.strategies.push(fakeSelf);
    const result = await r.runPlacementPipeline({ arn: 'arn:1', selfNodeId: 'sfu-0' });
    assert.strictEqual(result.redirect, null);
  });

  t('per-strategy timeout fires (skips slow strategy)', async () => {
    const slow = { id: 'slow', description: '',
      async pick() { await new Promise((r) => setTimeout(r, PER_STRATEGY_TIMEOUT_MS + 50)); return { redirect: 'sfu-9', reason: 'slow-win' }; } };
    const fast = { id: 'fast', description: '',
      async pick() { return { redirect: 'sfu-7', reason: 'fast-win' }; } };
    const r = buildRegistry({ pipeline: ['load-aware'], logger: quietLogger() });
    r.strategies.length = 0;
    r.strategies.push(slow, fast);
    const result = await r.runPlacementPipeline({ arn: 'arn:1', selfNodeId: 'sfu-0' });
    assert.strictEqual(result.redirect, 'sfu-7');
  });

  t('metricsHooks.onDecision called with chosen outcome', async () => {
    const observed = [];
    const fake = { id: 'fake', description: '',
      async pick() { return { redirect: 'sfu-9', reason: 'room_affine' }; } };
    const r = buildRegistry({
      pipeline: ['load-aware'],
      logger: quietLogger(),
      metricsHooks: { onDecision: (ev) => observed.push(ev) },
    });
    r.strategies.length = 0;
    r.strategies.push(fake);
    await r.runPlacementPipeline({ arn: 'arn:1', selfNodeId: 'sfu-0' });
    assert.strictEqual(observed.length, 1);
    assert.strictEqual(observed[0].outcome, 'room_affine');
    assert.strictEqual(observed[0].arn, 'arn:1');
    assert.ok(typeof observed[0].durationMs === 'number');
  });

  t('metricsHooks.onDecision called with default on pipeline-exhausted', async () => {
    const observed = [];
    const fake = { id: 'fake', description: '', async pick() { return { redirect: null }; } };
    const r = buildRegistry({
      pipeline: ['load-aware'],
      logger: quietLogger(),
      metricsHooks: { onDecision: (ev) => observed.push(ev) },
    });
    r.strategies.length = 0;
    r.strategies.push(fake);
    await r.runPlacementPipeline({ arn: 'arn:1', selfNodeId: 'sfu-0' });
    assert.strictEqual(observed[0].outcome, 'default');
  });

  let pass = 0, fail = 0;
  for (const test of tests) {
    try {
      const res = test.fn();
      if (res && typeof res.then === 'function') await res;
      pass++;
      console.log(`  ✓ ${test.name}`);
    } catch (e) {
      fail++;
      console.error(`  ✗ ${test.name}`);
      console.error(`    ${e.message}`);
    }
  }
  console.log(`\n${pass}/${tests.length} passed`);
  if (fail > 0) process.exit(1);
}

run().catch((e) => { console.error(e); process.exit(1); });
