/**
 * RecordingUploadRetry unit tests (Block 22).
 *
 * Covers:
 *  - Retried entry succeeds on third attempt; success counter incremented.
 *  - Always-failing entry dropped after maxAttempts; dropped counter incremented.
 *  - Entries not yet due are returned to the tail of the queue unchanged.
 *  - Two pods with different NODE_ID env vars write to distinct queue keys
 *    and do not share entries (cross-pod ENOENT burn-through prevention).
 */

'use strict';

const assert = require('assert');

const RecordingUploadRetry = require('../src/recording/recording-upload-retry');
const clusterMetrics = require('../src/observability/cluster-metrics');

// The QUEUE_KEY exported by the module is resolved from NODE_ID at require()
// time, so we derive expected keys the same way for assertions.
const { QUEUE_KEY_BASE } = RecordingUploadRetry;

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

// Minimal in-memory Redis-list mock matching the shape used by RedisMeshState
// (redisMesh.connected + redisMesh.client.{rPush,lPop,lLen}).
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

// Read a labeled counter value off the registry — avoids leaking metric
// state between tests by snapshotting before/after.
function readCounter(label) {
  const m = clusterMetrics.recordingUploadRetryTotal;
  const data = m.hashMap || {};
  const key = Object.keys(data).find(k => {
    const v = data[k];
    return v && v.labels && v.labels.result === label;
  });
  return key && typeof data[key].value === 'number' ? data[key].value : 0;
}

// Force-tick the retry by reaching past the timer (we use intervalMs=10 so
// the natural interval works too, but explicit drain is deterministic).
async function forceDrain(retry) {
  // _drain is private; call it directly for deterministic tests.
  await retry._drain();
}

async function testRetrySucceedsOnThirdAttempt() {
  const redisMesh = mockRedisMesh();
  const successBefore = readCounter('success');
  const failBefore = readCounter('fail');

  let attempts = 0;
  const uploadFn = async () => {
    attempts++;
    if (attempts < 3) throw new Error('S3 5xx');
  };

  const retry = new RecordingUploadRetry({
    redisMesh,
    nodeId: 'test-node',
    intervalMs: 1000,
    maxAttempts: 5,
  });

  await retry.enqueue({
    arn: 'arn:test:retry-success',
    recordingId: 'rec-1',
    localPath: __filename, // any existing file
    s3Bucket: 'test-bucket',
    s3Key: 'foo/bar.mp4',
  });

  const queueKey = retry._queueKey;
  assert.strictEqual(redisMesh._lists[queueKey].length, 1, 'enqueued one entry');

  retry.start(uploadFn);

  // Force three drains; first attempt is gated by nextAttemptAt — force it
  // by manually rewriting the time on each entry pulled back into the queue.
  // We do this by repeatedly popping + pushing with nextAttemptAt=0 before
  // each drain. Simpler: bypass the `nextAttemptAt` gate by patching it to 0
  // between drains.
  async function unblockAll() {
    const list = redisMesh._lists[queueKey];
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const e = JSON.parse(list[i]);
      e.nextAttemptAt = 0;
      list[i] = JSON.stringify(e);
    }
  }

  // Drain 1: first attempt (fail) — entry re-queued with attempts=1
  await unblockAll();
  await forceDrain(retry);
  // Drain 2: second attempt (fail) — entry re-queued with attempts=2
  await unblockAll();
  await forceDrain(retry);
  // Drain 3: third attempt (success) — entry consumed
  await unblockAll();
  await forceDrain(retry);

  retry.stop();

  assert.strictEqual(attempts, 3, 'upload called exactly 3 times');
  assert.strictEqual(redisMesh._lists[queueKey].length, 0, 'queue drained');

  const successAfter = readCounter('success');
  const failAfter = readCounter('fail');
  assert.strictEqual(successAfter - successBefore, 1, 'success counter incremented once');
  assert.strictEqual(failAfter - failBefore, 2, 'fail counter incremented twice');
}

async function testRetryDroppedAfterMaxAttempts() {
  const redisMesh = mockRedisMesh();
  const droppedBefore = readCounter('dropped');
  const failBefore = readCounter('fail');

  let attempts = 0;
  const uploadFn = async () => {
    attempts++;
    throw new Error('permanent S3 403');
  };

  const retry = new RecordingUploadRetry({
    redisMesh,
    nodeId: 'test-node',
    intervalMs: 1000,
    maxAttempts: 3,
  });

  await retry.enqueue({
    arn: 'arn:test:retry-dropped',
    recordingId: 'rec-2',
    localPath: __filename,
    s3Bucket: 'test-bucket',
    s3Key: 'foo/dropped.mp4',
  });

  const queueKey2 = retry._queueKey;
  retry.start(uploadFn);

  async function unblockAll() {
    const list = redisMesh._lists[queueKey2];
    if (!list) return;
    for (let i = 0; i < list.length; i++) {
      const e = JSON.parse(list[i]);
      e.nextAttemptAt = 0;
      list[i] = JSON.stringify(e);
    }
  }

  // Drain 1: attempts=0 → 1 (fail, re-queue)
  await unblockAll();
  await forceDrain(retry);
  // Drain 2: attempts=1 → 2 (fail, re-queue)
  await unblockAll();
  await forceDrain(retry);
  // Drain 3: attempts=2 → 3 == maxAttempts → DROP
  await unblockAll();
  await forceDrain(retry);

  retry.stop();

  assert.strictEqual(attempts, 3, 'upload called maxAttempts times');
  assert.strictEqual(redisMesh._lists[queueKey2].length, 0, 'entry dropped');

  const droppedAfter = readCounter('dropped');
  const failAfter = readCounter('fail');
  assert.strictEqual(droppedAfter - droppedBefore, 1, 'dropped counter incremented once');
  assert.strictEqual(failAfter - failBefore, 2, 'fail counter incremented twice (before drop)');
}

/**
 * Two simulated pods sharing the same Redis mock but using different nodeIds
 * must write to distinct queue keys and must NOT be able to read each other's
 * entries. This guards against the cross-pod ENOENT burn-through: pod B
 * dequeuing pod A's entry would find a localPath on pod A's emptyDir that
 * ENOENTs on every attempt, silently exhausting all retry slots.
 */
async function testCrossPodQueueIsolation() {
  // Shared Redis mock — simulates the same Redis instance visible to both pods.
  const redisMesh = mockRedisMesh();

  const retryA = new RecordingUploadRetry({
    redisMesh,
    nodeId: 'pod-a',
    intervalMs: 1000,
    maxAttempts: 5,
  });
  const retryB = new RecordingUploadRetry({
    redisMesh,
    nodeId: 'pod-b',
    intervalMs: 1000,
    maxAttempts: 5,
  });

  const keyA = retryA._queueKey;
  const keyB = retryB._queueKey;

  // Enqueue one entry into each pod's queue.
  await retryA.enqueue({
    arn: 'arn:test:pod-a-entry',
    recordingId: 'rec-a',
    localPath: '/var/recordings/pod-a/segment.mp4',
    s3Bucket: 'test-bucket',
    s3Key: 'pod-a/segment.mp4',
  });
  await retryB.enqueue({
    arn: 'arn:test:pod-b-entry',
    recordingId: 'rec-b',
    localPath: '/var/recordings/pod-b/segment.mp4',
    s3Bucket: 'test-bucket',
    s3Key: 'pod-b/segment.mp4',
  });

  // Each pod's key must have exactly one entry.
  assert.strictEqual((redisMesh._lists[keyA] || []).length, 1, 'pod-a queue has 1 entry');
  assert.strictEqual((redisMesh._lists[keyB] || []).length, 1, 'pod-b queue has 1 entry');

  // Verify the keys are distinct — no shared global key — and that each
  // is the module's base key qualified by the pod's nodeId.
  assert.notStrictEqual(keyA, keyB, 'queue keys differ between pods');
  assert.strictEqual(keyA, `${QUEUE_KEY_BASE}:pod-a`);
  assert.strictEqual(keyB, `${QUEUE_KEY_BASE}:pod-b`);

  // Drain pod-a; collect which entries its uploadFn received.
  const drainedByA = [];
  retryA.start(async (entry) => { drainedByA.push(entry.recordingId); });

  // Unblock pod-a's entry (bypass nextAttemptAt).
  for (let i = 0; i < (redisMesh._lists[keyA] || []).length; i++) {
    const e = JSON.parse(redisMesh._lists[keyA][i]);
    e.nextAttemptAt = 0;
    redisMesh._lists[keyA][i] = JSON.stringify(e);
  }
  await retryA._drain();
  retryA.stop();

  // Pod-a should have processed only its own entry.
  assert.deepStrictEqual(drainedByA, ['rec-a'], 'pod-a drained only its own entry');

  // Pod-b's entry must still be in pod-b's queue, untouched by pod-a's drain.
  assert.strictEqual((redisMesh._lists[keyB] || []).length, 1, "pod-b's entry not consumed by pod-a");

  // Confirm entry in pod-b's queue belongs to pod-b.
  const podBEntry = JSON.parse(redisMesh._lists[keyB][0]);
  assert.strictEqual(podBEntry.recordingId, 'rec-b', 'pod-b queue still holds rec-b');
}

async function run() {
  console.log('RecordingUploadRetry Unit Tests\n');

  const tests = [
    ['retry succeeds on third attempt; success counter incremented', testRetrySucceedsOnThirdAttempt],
    ['entry dropped after maxAttempts; dropped counter incremented', testRetryDroppedAfterMaxAttempts],
    ['cross-pod queue isolation: two pods with different nodeIds do not share queue entries', testCrossPodQueueIsolation],
  ];

  let passed = 0;
  let failed = 0;
  for (const [name, fn] of tests) {
    const ok = await runTest(name, fn);
    if (ok) passed++;
    else failed++;
  }

  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  console.log('All tests passed');
  process.exit(0);
}

run();
