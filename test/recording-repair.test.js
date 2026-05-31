/**
 * RecordingRepair unit tests (hub#1275).
 *
 * Covers:
 *   - Successful repair on third attempt; success counter incremented.
 *   - Permanent failure exhausts after maxAttempts; onTerminal fires with
 *     integrity='truncated'.
 *   - repairFn explicit-giveup (resolves repaired:false) triggers
 *     onTerminal with 'truncated' without exhausting attempts.
 *   - Entries not yet due are returned to the tail.
 *
 * Mirrors test/recording-upload-retry.test.js' Redis-list mock + drain
 * cadence to keep operational reasoning identical across the two queues.
 */

'use strict';

const assert = require('assert');

const RecordingRepair = require('../src/recording/RecordingRepair');
const clusterMetrics = require('../src/observability/cluster-metrics');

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

function mockRedisMesh() {
  const lists = {};
  return {
    connected: true,
    client: {
      async rPush(key, value) {
        if (!lists[key]) lists[key] = [];
        lists[key].push(value);
        return lists[key].length;
      },
      async lPop(key) {
        if (!lists[key] || lists[key].length === 0) return null;
        return lists[key].shift();
      },
      async lLen(key) {
        return lists[key] ? lists[key].length : 0;
      },
    },
    _lists: lists,
  };
}

function readCounter(label) {
  const m = clusterMetrics.recordingRepairTotal;
  const data = m.hashMap || {};
  const key = Object.keys(data).find(k => {
    const v = data[k];
    return v && v.labels && v.labels.result === label;
  });
  return key && typeof data[key].value === 'number' ? data[key].value : 0;
}

async function unblockAll(redisMesh) {
  const list = redisMesh._lists['recording-repair'];
  if (!list) return;
  for (let i = 0; i < list.length; i++) {
    const e = JSON.parse(list[i]);
    e.nextAttemptAt = 0;
    list[i] = JSON.stringify(e);
  }
}

async function testSucceedsOnThirdAttempt() {
  const redisMesh = mockRedisMesh();
  const successBefore = readCounter('success');
  const failBefore = readCounter('fail');

  let attempts = 0;
  const repairFn = async () => {
    attempts++;
    if (attempts < 3) throw new Error('ffmpeg flaky');
    return { repaired: true, finalIntegrity: 'ok' };
  };

  const repair = new RecordingRepair({
    redisMesh,
    nodeId: 'test-node',
    intervalMs: 1000,
    maxAttempts: 5,
  });

  await repair.enqueue({
    arn: 'arn:test:repair-success',
    recordingId: 'rec-1',
    localPath: __filename,
    destination: 's3',
    s3Key: 'foo/seg-0.mp4',
  });

  repair.start(repairFn);
  await unblockAll(redisMesh); await repair._drain();
  await unblockAll(redisMesh); await repair._drain();
  await unblockAll(redisMesh); await repair._drain();
  repair.stop();

  assert.strictEqual(attempts, 3, 'repair called exactly 3 times');
  assert.strictEqual(redisMesh._lists['recording-repair'].length, 0, 'queue drained');

  const successAfter = readCounter('success');
  const failAfter = readCounter('fail');
  assert.strictEqual(successAfter - successBefore, 1, 'success counter +1');
  assert.strictEqual(failAfter - failBefore, 2, 'fail counter +2 (the two transient errors)');
}

async function testExhaustedAfterMaxAttemptsFiresTerminal() {
  const redisMesh = mockRedisMesh();
  const exhaustedBefore = readCounter('exhausted');

  let attempts = 0;
  const repairFn = async () => {
    attempts++;
    throw new Error('ffmpeg permanent');
  };

  const terminalCalls = [];
  const repair = new RecordingRepair({
    redisMesh,
    nodeId: 'test-node',
    intervalMs: 1000,
    maxAttempts: 3,
    onTerminal: async (arn, recordingId, integrity) => {
      terminalCalls.push({ arn, recordingId, integrity });
    },
  });

  await repair.enqueue({
    arn: 'arn:test:repair-exhausted',
    recordingId: 'rec-2',
    localPath: __filename,
    destination: 's3',
    s3Key: 'foo/exhausted.mp4',
  });

  repair.start(repairFn);
  await unblockAll(redisMesh); await repair._drain();
  await unblockAll(redisMesh); await repair._drain();
  await unblockAll(redisMesh); await repair._drain();
  repair.stop();

  assert.strictEqual(attempts, 3, 'repair called maxAttempts times');
  assert.strictEqual(redisMesh._lists['recording-repair'].length, 0, 'entry dropped');
  assert.strictEqual(readCounter('exhausted') - exhaustedBefore, 1, 'exhausted counter +1');
  assert.strictEqual(terminalCalls.length, 1, 'onTerminal fired exactly once');
  assert.strictEqual(terminalCalls[0].integrity, 'truncated', 'terminal integrity is truncated');
  assert.strictEqual(terminalCalls[0].recordingId, 'rec-2', 'terminal recordingId matches');
}

async function testExplicitGiveupFiresTerminalWithoutExhaustion() {
  const redisMesh = mockRedisMesh();
  const exhaustedBefore = readCounter('exhausted');

  let attempts = 0;
  const repairFn = async () => {
    attempts++;
    // Resolve repaired:false on first try — repair worker should treat
    // this as a deterministic "we know this is unfixable" signal and
    // NOT retry through to maxAttempts.
    return { repaired: false, message: 'source unrepairable' };
  };

  const terminalCalls = [];
  const repair = new RecordingRepair({
    redisMesh,
    nodeId: 'test-node',
    intervalMs: 1000,
    maxAttempts: 5,
    onTerminal: async (arn, recordingId, integrity) => {
      terminalCalls.push({ arn, recordingId, integrity });
    },
  });

  await repair.enqueue({
    arn: 'arn:test:repair-giveup',
    recordingId: 'rec-3',
    localPath: __filename,
    destination: 's3',
    s3Key: 'foo/giveup.mp4',
  });

  repair.start(repairFn);
  await unblockAll(redisMesh); await repair._drain();
  repair.stop();

  assert.strictEqual(attempts, 1, 'repair called once (explicit giveup)');
  assert.strictEqual(redisMesh._lists['recording-repair'].length, 0, 'entry not re-queued');
  assert.strictEqual(readCounter('exhausted') - exhaustedBefore, 1, 'exhausted counter +1');
  assert.strictEqual(terminalCalls.length, 1, 'onTerminal fired exactly once');
  assert.strictEqual(terminalCalls[0].integrity, 'truncated', 'terminal integrity is truncated');
}

async function testNotYetDueRequeued() {
  const redisMesh = mockRedisMesh();
  let attempts = 0;
  const repairFn = async () => { attempts++; return { repaired: true }; };

  const repair = new RecordingRepair({
    redisMesh,
    nodeId: 'test-node',
    intervalMs: 1000,
    maxAttempts: 3,
  });

  await repair.enqueue({
    arn: 'arn:test:not-yet-due',
    recordingId: 'rec-4',
    localPath: __filename,
    destination: 's3',
    s3Key: 'foo/notdue.mp4',
  });

  // Do NOT unblock — the BACKOFF_MS[0] gate (10s) should keep it queued.
  repair.start(repairFn);
  await repair._drain();
  repair.stop();

  assert.strictEqual(attempts, 0, 'repair NOT called — entry still gated by nextAttemptAt');
  assert.strictEqual(redisMesh._lists['recording-repair'].length, 1, 'entry returned to the tail');
}

async function run() {
  console.log('RecordingRepair Unit Tests\n');
  const tests = [
    ['repair succeeds on third attempt; success counter +1', testSucceedsOnThirdAttempt],
    ['exhausted after maxAttempts fires onTerminal(truncated)', testExhaustedAfterMaxAttemptsFiresTerminal],
    ['repairFn explicit-giveup fires onTerminal(truncated) without exhausting attempts', testExplicitGiveupFiresTerminalWithoutExhaustion],
    ['entry not-yet-due is requeued and not invoked', testNotYetDueRequeued],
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
