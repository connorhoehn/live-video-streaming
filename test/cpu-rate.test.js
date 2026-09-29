'use strict';
/**
 * Unit tests for src/utils/cpuRate.js — the health payloads' `cpu` is a rate
 * (percent of one core over the interval since the previous sample), not the
 * cumulative CPU seconds ×100 it used to be.
 *
 * Run with: node test/cpu-rate.test.js
 */

const assert = require('assert');
const { createCpuRateSampler, sampleProcessCpu } = require('../src/utils/cpuRate');

function fakeClock({ uptimeMs = 10_000 } = {}) {
  const state = { cpuUs: 0, atMs: 0 };
  return {
    state,
    sampler: (opts = {}) => createCpuRateSampler({
      cpuUsage: () => ({ user: state.cpuUs * 0.75, system: state.cpuUs * 0.25 }),
      hrtimeMs: () => state.atMs,
      uptimeMs: () => uptimeMs,
      ...opts,
    }),
  };
}

let passed = 0;
function test(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log('cpuRate');

test('the first sample is the average over the life of the process', () => {
  const c = fakeClock({ uptimeMs: 10_000 });
  c.state.cpuUs = 2_000_000; // 2 s of CPU in 10 s
  const r = c.sampler()();
  assert.strictEqual(r.percent, 20);
  assert.strictEqual(r.windowMs, 10_000);
});

test('later samples are the rate over the interval since the previous one', () => {
  const c = fakeClock();
  const sample = c.sampler();
  c.state.cpuUs = 5_000_000; c.state.atMs = 0;
  sample();
  c.state.cpuUs += 100_000; c.state.atMs += 1_000; // 0.1 s of CPU in 1 s
  assert.deepStrictEqual(sample(), { percent: 10, windowMs: 1_000 });
  c.state.atMs += 2_000; // idle for 2 s
  assert.deepStrictEqual(sample(), { percent: 0, windowMs: 2_000 });
});

test('an idle process that has used a lot of CPU reads 0, not 100 (the old bug)', () => {
  const c = fakeClock();
  const sample = c.sampler();
  c.state.cpuUs = 3_600_000_000; // an hour of CPU — the old formula read min(100, 360000)
  sample();
  c.state.atMs += 5_000;
  assert.strictEqual(sample().percent, 0);
});

test('more than one core reads above 100, uncapped', () => {
  const c = fakeClock();
  const sample = c.sampler();
  sample();
  c.state.cpuUs += 1_500_000; c.state.atMs += 1_000;
  assert.strictEqual(sample().percent, 150);
});

test('samples closer than minWindowMs repeat the previous reading', () => {
  const c = fakeClock();
  const sample = c.sampler({ minWindowMs: 250 });
  sample();
  c.state.cpuUs += 500_000; c.state.atMs += 1_000;
  const first = sample();
  c.state.cpuUs += 100_000; c.state.atMs += 10;
  assert.deepStrictEqual(sample(), first);
});

test('the real process sampler returns a finite, non-negative percent', () => {
  const r = sampleProcessCpu();
  assert.ok(Number.isFinite(r.percent) && r.percent >= 0, `percent ${r.percent}`);
  assert.ok(r.windowMs >= 1);
});

console.log(`\n${passed} passed`);
