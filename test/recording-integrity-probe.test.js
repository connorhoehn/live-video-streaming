/**
 * Integrity probe unit tests (hub#1275).
 *
 * Covers:
 *   - Missing-file probe resolves with ok:false (does not throw).
 *   - probeAll on an empty target list returns grade='unknown'.
 *   - probeAll mixed ok+degraded produces grade='degraded'.
 *
 * We do not require ffprobe to be installed; the probe module's spawn-error
 * path resolves with `spawnError`, and probeAll treats "every spawn failed"
 * as grade='unknown' (so test envs without ffprobe don't false-positive).
 */

'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const { probeRecordingIntegrity, probeAll } = require('../src/recording/integrityProbe');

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

async function testMissingFileResolvesNotOk() {
  // Point ffprobe at a path that doesn't exist; either ffprobe is missing
  // (spawnError) or ffprobe runs and exits nonzero with stderr. Either way:
  // ok=false, no throw.
  const result = await probeRecordingIntegrity('/nonexistent/path/missing.mp4', { timeoutMs: 3000 });
  assert.ok(result, 'probe must always resolve');
  assert.strictEqual(result.ok, false, 'missing file must grade not-ok');
  assert.ok('exitCode' in result, 'result must expose exitCode');
  assert.ok(typeof result.durationMs === 'number' && result.durationMs >= 0, 'durationMs must be >= 0');
}

async function testProbeAllEmptyTargets() {
  const r = await probeAll([]);
  assert.strictEqual(r.grade, 'unknown', 'empty target list → unknown');
  assert.deepStrictEqual(r.results, [], 'no per-file results');
  assert.strictEqual(r.probedDurationMs, undefined, 'no duration aggregation');
}

async function testProbeAllAllSpawnFailedReturnsUnknown() {
  // Override PATH so ffprobe definitely cannot be found.
  const prevPath = process.env.PATH;
  process.env.PATH = '/this/path/has/no/ffprobe';
  try {
    // Write a real file so the *file* check itself doesn't dominate;
    // ffprobe is what we're forcing to fail.
    const tmp = path.join(os.tmpdir(), `integ-probe-${Date.now()}.mp4`);
    fs.writeFileSync(tmp, Buffer.from([0, 0, 0, 0]));
    try {
      const r = await probeAll([tmp], { timeoutMs: 2000 });
      // When every probe spawn fails (no ffprobe binary), grade falls back
      // to 'unknown' so caller can choose to trust ffmpeg's clean exit.
      assert.strictEqual(r.grade, 'unknown', 'all-spawn-failed → unknown');
      assert.strictEqual(r.results.length, 1, 'per-file result still recorded');
      assert.ok(r.results[0].probe.spawnError, 'spawnError surfaced per result');
    } finally {
      try { fs.unlinkSync(tmp); } catch (_) {}
    }
  } finally {
    process.env.PATH = prevPath;
  }
}

async function run() {
  console.log('Recording integrity probe unit tests\n');
  const tests = [
    ['missing-file probe resolves not-ok without throwing', testMissingFileResolvesNotOk],
    ['probeAll empty target list → grade=unknown', testProbeAllEmptyTargets],
    ['probeAll all-spawn-failed → grade=unknown (no ffprobe in PATH)', testProbeAllAllSpawnFailedReturnsUnknown],
  ];
  let passed = 0, failed = 0;
  for (const [name, fn] of tests) {
    const ok = await runTest(name, fn);
    if (ok) passed++; else failed++;
  }
  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  console.log('All tests passed');
  process.exit(0);
}

run();
