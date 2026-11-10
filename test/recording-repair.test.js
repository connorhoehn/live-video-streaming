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
 *   - The queue is keyed per node; another node never pops the entry.
 *   - Entries left on the old cluster-global key are routed to their node.
 *   - A local file that is missing on this pod drops the entry without
 *     marking the recording truncated.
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

// The queue is per node: only the pod that holds the file may process it.
const QK = 'recording-repair:test-node';

async function unblockAll(redisMesh) {
  const list = redisMesh._lists[QK];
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
  assert.strictEqual(redisMesh._lists[QK].length, 0, 'queue drained');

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
  assert.strictEqual(redisMesh._lists[QK].length, 0, 'entry dropped');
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
  assert.strictEqual(redisMesh._lists[QK].length, 0, 'entry not re-queued');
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
  assert.strictEqual(redisMesh._lists[QK].length, 1, 'entry returned to the tail');
}

const path = require('path');
const MISSING = path.join(__dirname, 'no-such-recording-file.mp4');

async function testOtherNodeNeverPopsTheEntry() {
  const redisMesh = mockRedisMesh();
  let calls = 0;
  const owner = new RecordingRepair({ redisMesh, nodeId: 'pod-a', intervalMs: 1000 });
  const other = new RecordingRepair({ redisMesh, nodeId: 'pod-b', intervalMs: 1000 });
  await owner.enqueue({ arn: 'arn:x', recordingId: 'rec-a', localPath: __filename, destination: 's3', s3Key: 'k' });
  const q = redisMesh._lists['recording-repair:pod-a'];
  q[0] = JSON.stringify({ ...JSON.parse(q[0]), nextAttemptAt: 0 });

  other.start(async () => { calls++; return { repaired: false, message: 'local file missing' }; });
  await other._drain();
  other.stop();
  assert.strictEqual(calls, 0, 'pod-b never sees pod-a\'s entry');
  assert.strictEqual(redisMesh._lists['recording-repair:pod-a'].length, 1, 'entry still queued for pod-a');

  owner.start(async () => { calls++; return { repaired: true }; });
  await owner._drain();
  owner.stop();
  assert.strictEqual(calls, 1, 'pod-a repairs it');
}

async function testLegacyGlobalEntriesRoutedToTheirNode() {
  const redisMesh = mockRedisMesh();
  const mine = { arn: 'arn:x', recordingId: 'rec-mine', localPath: __filename, s3Key: 'k1', attempts: 0, nextAttemptAt: 0, nodeId: 'test-node' };
  const theirs = { arn: 'arn:x', recordingId: 'rec-theirs', localPath: '/elsewhere/x.mp4', s3Key: 'k2', attempts: 0, nextAttemptAt: 0, nodeId: 'pod-z' };
  await redisMesh.client.rPush('recording-repair', JSON.stringify(mine));
  await redisMesh.client.rPush('recording-repair', JSON.stringify(theirs));
  const seen = [];
  const terminal = [];
  const repair = new RecordingRepair({
    redisMesh, nodeId: 'test-node', intervalMs: 1000,
    onTerminal: async (arn, recordingId, integrity) => terminal.push({ recordingId, integrity }),
  });
  repair.start(async (entry) => { seen.push(entry.recordingId); return { repaired: true }; });
  await repair._drain();
  repair.stop();
  assert.deepStrictEqual(seen, ['rec-mine'], 'only this node\'s entry is repaired here');
  assert.strictEqual((redisMesh._lists['recording-repair'] || []).length, 0, 'legacy key drained');
  const routed = (redisMesh._lists['recording-repair:pod-z'] || []).map((r) => JSON.parse(r).recordingId);
  assert.deepStrictEqual(routed, ['rec-theirs'], 'the other node\'s entry moved to its own queue');
  assert.deepStrictEqual(terminal, [], 'nothing marked truncated');
}

async function testMissingLocalFileIsNotTruncation() {
  const redisMesh = mockRedisMesh();
  const missingBefore = readCounter('local_missing');
  let calls = 0;
  const terminal = [];
  const repair = new RecordingRepair({
    redisMesh, nodeId: 'test-node', intervalMs: 1000,
    onTerminal: async (arn, recordingId, integrity) => terminal.push(integrity),
  });
  await repair.enqueue({ arn: 'arn:x', recordingId: 'rec-gone', localPath: MISSING, destination: 's3', s3Key: 'k' });
  repair.start(async () => { calls++; return { repaired: false, message: 'local file missing' }; });
  await unblockAll(redisMesh); await repair._drain();
  repair.stop();
  assert.strictEqual(calls, 0, 'nothing to re-mux, repairFn not called');
  assert.deepStrictEqual(terminal, [], 'a missing file is not a failed repair — integrity is left as is');
  assert.strictEqual(redisMesh._lists[QK].length, 0, 'entry dropped');
  assert.strictEqual(readCounter('local_missing') - missingBefore, 1, 'counted as local_missing');
}

async function testFileVanishingDuringRepairIsNotTruncation() {
  const redisMesh = mockRedisMesh();
  const fs = require('fs');
  const os = require('os');
  const tmp = path.join(os.tmpdir(), `repair-vanish-${process.pid}.mp4`);
  fs.writeFileSync(tmp, 'x');
  const terminal = [];
  const repair = new RecordingRepair({
    redisMesh, nodeId: 'test-node', intervalMs: 1000,
    onTerminal: async (arn, recordingId, integrity) => terminal.push(integrity),
  });
  await repair.enqueue({ arn: 'arn:x', recordingId: 'rec-v', localPath: tmp, destination: 's3', s3Key: 'k' });
  repair.start(async () => { fs.unlinkSync(tmp); return { repaired: false, message: 'local file missing' }; });
  await unblockAll(redisMesh); await repair._drain();
  repair.stop();
  assert.deepStrictEqual(terminal, [], 'not marked truncated');
  assert.strictEqual(redisMesh._lists[QK].length, 0, 'entry dropped');
}

async function run() {
  console.log('RecordingRepair Unit Tests\n');
  const tests = [
    ['repair succeeds on third attempt; success counter +1', testSucceedsOnThirdAttempt],
    ['exhausted after maxAttempts fires onTerminal(truncated)', testExhaustedAfterMaxAttemptsFiresTerminal],
    ['repairFn explicit-giveup fires onTerminal(truncated) without exhausting attempts', testExplicitGiveupFiresTerminalWithoutExhaustion],
    ['entry not-yet-due is requeued and not invoked', testNotYetDueRequeued],
    ['another node never pops the entry', testOtherNodeNeverPopsTheEntry],
    ['legacy cluster-global entries are routed to their node', testLegacyGlobalEntriesRoutedToTheirNode],
    ['missing local file drops the entry without marking truncated', testMissingLocalFileIsNotTruncation],
    ['file vanishing during repair is not truncation', testFileVanishingDuringRepairIsNotTruncation],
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
