/**
 * Resumable SCAN cursor coverage for RecordingGc (hub#1251).
 *
 * The pre-1251 worker called KEYS recordings:* and held an in-process loop
 * over the entire keyspace per tick. If the leader was deposed mid-sweep,
 * the next elected leader restarted from scratch — for a 10k-recording
 * cluster at 2s per S3 delete, the rolling-restart cadence (1h) could
 * indefinitely delay completion.
 *
 * Post-1251: a `recording-gc:checkpoint` blob persists { cursor, cutoff,
 * startedAt } after each SCAN batch, TTL=2× tickMs. Deposition mid-sweep
 * persists the current cursor; the next elected leader resumes from it.
 *
 * The tests use a batched-SCAN mock that returns keys in slices keyed by
 * cursor, so we can simulate multi-batch sweeps without a real Redis.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const RecordingGc = require('../src/workers/recording-gc');

const ROOT = '/tmp/recordings';

// ── Multi-batch SCAN mock ────────────────────────────────────────
//
// Returns at most `batchSize` keys per scan call. Cursor is the index of
// the next key to return as a base-10 string; '0' (canonical end-of-scan)
// is returned when no more keys remain. Captures every scan call so tests
// can assert on resume semantics.
function makeBatchedRedis({ batchSize = 2 } = {}) {
  const lists = new Map();
  const kvs = new Map();
  const scanCalls = [];
  const client = {
    async get(key) { return kvs.has(key) ? kvs.get(key) : null; },
    async set(key, value, opts) {
      if (opts && opts.NX && kvs.has(key)) return null;
      kvs.set(key, value);
      return 'OK';
    },
    async del(key) {
      const a = kvs.delete(key);
      const b = lists.delete(key);
      return (a || b) ? 1 : 0;
    },
    async scan(cursor, opts) {
      scanCalls.push({ cursor, opts });
      const pattern = opts && opts.MATCH ? opts.MATCH : '*';
      const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
      // Snapshot key order at first call so deletions during sweep don't
      // disturb the cursor's frame of reference. Production Redis SCAN
      // guarantees every key present from start-to-finish is returned;
      // for our test we use a stable snapshot.
      if (!client._frozen) {
        client._frozen = [...lists.keys()].filter((k) => k.startsWith(prefix));
      }
      const all = client._frozen;
      const start = parseInt(cursor, 10) || 0;
      const end = Math.min(start + batchSize, all.length);
      const keys = all.slice(start, end);
      const nextCursor = end >= all.length ? '0' : String(end);
      return { cursor: nextCursor, keys };
    },
    async lRange(key, start, stop) {
      const list = lists.get(key) || [];
      if (start === 0 && stop === -1) return [...list];
      return list.slice(start, stop + 1);
    },
    async rPush(key, items) {
      const arr = lists.get(key) || [];
      arr.push(...(Array.isArray(items) ? items : [items]));
      lists.set(key, arr);
      return arr.length;
    },
    async lRem(key, count, element) {
      const arr = lists.get(key) || [];
      let removed = 0;
      for (let i = 0; i < arr.length && (count === 0 || removed < count);) {
        if (arr[i] === element) { arr.splice(i, 1); removed += 1; } else { i += 1; }
      }
      if (arr.length === 0) lists.delete(key);
      return removed;
    },
    _lists: lists,
    _kvs: kvs,
    _scanCalls: scanCalls,
  };
  return { connected: true, client };
}

function makeMockFs() {
  const dirs = new Set();
  return {
    existsSync(p) { return dirs.has(p); },
    rmSync(p, _opts) { dirs.delete(p); },
    _add(p) { dirs.add(p); },
    _list() { return [...dirs]; },
  };
}

function staleRecord(id) {
  return {
    recordingId: id,
    startedAt: '2024-01-01T00:00:00Z',
    endedAt: '2024-01-15T00:00:00Z', // safely past TTL
    path: path.join(ROOT, id),
  };
}

async function seedStaleRecords(mesh, fs, count) {
  for (let i = 0; i < count; i += 1) {
    const arn = `arn:rec-${i}`;
    const rec = staleRecord(`r-${i}`);
    fs._add(rec.path);
    await mesh.client.rPush(`recordings:${arn}`, JSON.stringify(rec));
  }
}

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

// ── Tests ────────────────────────────────────────────────────────

async function testCompletedSweepClearsCheckpoint() {
  // Smaller dataset where all keys fit in one batch — verifies the
  // happy-path completes and leaves no checkpoint behind.
  const mesh = makeBatchedRedis({ batchSize: 100 });
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000,
    tickMs: 60 * 60 * 1000,
    fsImpl: fs, now: () => fixed,
  });

  await seedStaleRecords(mesh, fs, 3);

  const delta = await gc.runOnce();
  assert.strictEqual(delta.completed, true, 'should complete in one run');
  assert.strictEqual(delta.deleted, 3);
  assert.strictEqual(delta.resumed, false);
  assert.strictEqual(
    await mesh.client.get('recording-gc:checkpoint'), null,
    'checkpoint must be absent after completion'
  );
}

async function testCheckpointPersistedBetweenBatches() {
  // Force a multi-batch sweep and abort mid-way. Persisted checkpoint
  // must carry the next cursor — i.e. resume MUST NOT replay batches
  // we already finished.
  const mesh = makeBatchedRedis({ batchSize: 2 });
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000,
    tickMs: 60 * 60 * 1000,
    fsImpl: fs, now: () => fixed,
  });

  await seedStaleRecords(mesh, fs, 6); // 3 batches × 2 keys

  // Abort after the first batch's keys have been processed.
  const originalSweepKey = gc._sweepKey.bind(gc);
  let processedKeys = 0;
  gc._sweepKey = async (...args) => {
    const result = await originalSweepKey(...args);
    processedKeys += 1;
    if (processedKeys === 2) {
      // First batch (2 keys) is done — signal abort. The runOnce loop
      // checks `_aborted` between batches and persists the cursor.
      gc._aborted = true;
    }
    return result;
  };

  const delta = await gc.runOnce();
  assert.strictEqual(delta.completed, false, 'aborted run must not be marked complete');
  assert.strictEqual(delta.deleted, 2, 'only first batch of 2 keys deleted');

  const cpRaw = await mesh.client.get('recording-gc:checkpoint');
  assert.ok(cpRaw, 'checkpoint must be persisted after abort');
  const cp = JSON.parse(cpRaw);
  assert.strictEqual(cp.cursor, '2',
    `checkpoint cursor should point to next batch start (index 2); got ${cp.cursor}`);
  assert.ok(Number.isFinite(cp.cutoff), 'cutoff persisted');
  assert.ok(Number.isFinite(cp.startedAt), 'startedAt persisted');
}

async function testResumeFromCheckpoint() {
  // First run: process 2 batches then abort. Second run on a fresh GC
  // instance (simulating new leader after deposition) MUST resume from
  // the saved cursor and process the remaining keys WITHOUT re-deleting
  // any already-deleted records.
  const mesh = makeBatchedRedis({ batchSize: 2 });
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');

  await seedStaleRecords(mesh, fs, 6);

  // First leader: aborts after 4 keys processed.
  const gc1 = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000, tickMs: 60 * 60 * 1000,
    fsImpl: fs, now: () => fixed,
  });
  const originalSweepKey = gc1._sweepKey.bind(gc1);
  let processedKeys = 0;
  gc1._sweepKey = async (...args) => {
    const result = await originalSweepKey(...args);
    processedKeys += 1;
    if (processedKeys === 4) gc1._aborted = true;
    return result;
  };
  const d1 = await gc1.runOnce();
  assert.strictEqual(d1.deleted, 4, 'first run deletes 4 of 6');
  assert.strictEqual(d1.completed, false);

  const cpRaw = await mesh.client.get('recording-gc:checkpoint');
  assert.ok(cpRaw, 'checkpoint must be present between runs');

  // Second leader (fresh instance, same redisMesh + fs) resumes. Keep the
  // SCAN snapshot intact across runs to mirror Redis hash-table cursor
  // stability — a key drained between batches just yields an empty lRange
  // on resume, which _sweepKey handles as a no-op (idempotent).
  const gc2 = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000, tickMs: 60 * 60 * 1000,
    fsImpl: fs, now: () => fixed + 100, // ~100ms later
  });
  const d2 = await gc2.runOnce();

  assert.strictEqual(d2.resumed, true, 'second run must report resumed=true');
  assert.strictEqual(d2.completed, true, 'second run completes the sweep');
  assert.strictEqual(d2.deleted, 2, 'remaining 2 records deleted');
  assert.strictEqual(
    await mesh.client.get('recording-gc:checkpoint'), null,
    'checkpoint must be cleared after the resumed sweep completes'
  );

  // No double-delete: the original 6 keys are all gone from Redis.
  for (let i = 0; i < 6; i += 1) {
    const remaining = await mesh.client.lRange(`recordings:arn:rec-${i}`, 0, -1);
    assert.strictEqual(remaining.length, 0, `arn:rec-${i} list should be empty after sweep`);
  }
}

async function testStaleCheckpointDiscarded() {
  // A checkpoint older than 2× tickMs is no longer trustworthy — the
  // cutoff window has moved on. Sweep must start fresh from cursor '0'
  // with a new cutoff.
  const mesh = makeBatchedRedis({ batchSize: 100 });
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const tickMs = 60 * 60 * 1000;

  await seedStaleRecords(mesh, fs, 2);

  // Pre-seed a stale checkpoint (5× tickMs old). Cursor pretends we were
  // halfway through; cutoff is from a stale sweep.
  const staleCp = {
    cursor: '99',
    cutoff: fixed - 90 * 24 * 60 * 60 * 1000,
    startedAt: fixed - 5 * tickMs,
  };
  await mesh.client.set('recording-gc:checkpoint', JSON.stringify(staleCp));

  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000, tickMs,
    fsImpl: fs, now: () => fixed,
  });

  const delta = await gc.runOnce();
  assert.strictEqual(delta.resumed, false, 'stale checkpoint must be discarded');
  assert.strictEqual(delta.completed, true);
  assert.strictEqual(delta.deleted, 2, 'fresh sweep should still delete the stale records');
}

async function testCorruptCheckpointDiscarded() {
  // Garbled checkpoint blob → discard, start fresh. Never abort the sweep
  // over a corrupt control-plane blob.
  const mesh = makeBatchedRedis({ batchSize: 100 });
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  await seedStaleRecords(mesh, fs, 1);
  await mesh.client.set('recording-gc:checkpoint', '{this is not valid JSON');

  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000, tickMs: 60 * 60 * 1000,
    fsImpl: fs, now: () => fixed,
  });
  const delta = await gc.runOnce();
  assert.strictEqual(delta.resumed, false);
  assert.strictEqual(delta.completed, true);
  assert.strictEqual(delta.deleted, 1);
}

async function testStopFlagsAbortAndPersistsCursor() {
  // stop() sets _aborted=true so an in-flight sweep winds down at the
  // next batch boundary. After stop(), the next runOnce() must reset
  // _aborted (so the new leader can actually make progress).
  const mesh = makeBatchedRedis({ batchSize: 2 });
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000, tickMs: 60 * 60 * 1000,
    fsImpl: fs, now: () => fixed,
  });

  await seedStaleRecords(mesh, fs, 4);

  // Race-equivalent: invoke stop() from within sweepKey after the first
  // batch processes. The runOnce loop checks _aborted between batches.
  const originalSweepKey = gc._sweepKey.bind(gc);
  let processedKeys = 0;
  gc._sweepKey = async (...args) => {
    const result = await originalSweepKey(...args);
    processedKeys += 1;
    if (processedKeys === 2) {
      // Don't await stop()'s timer cleanup — we want the next-batch
      // abort path to fire synchronously after this sweepKey returns.
      gc.stop().catch(() => {});
    }
    return result;
  };

  const d1 = await gc.runOnce();
  assert.strictEqual(d1.completed, false, 'stopped run must not be marked complete');
  assert.strictEqual(d1.deleted, 2);
  assert.ok(await mesh.client.get('recording-gc:checkpoint'),
    'stop() during sweep persists a checkpoint');

  // Now a second runOnce() (simulating this same instance re-elected, or
  // a fresh elected pod with the same Redis state) must NOT abort
  // immediately — the abort flag must be reset by runOnce() itself.
  const d2 = await gc.runOnce();
  assert.strictEqual(d2.resumed, true);
  assert.strictEqual(d2.completed, true);
  assert.strictEqual(d2.deleted, 2, 'remaining 2 records deleted on second run');
}

async function testNoCheckpointWritesWhenNoMatches() {
  // Empty namespace: SCAN returns cursor='0' on first call with no keys.
  // No checkpoint should ever be written.
  const mesh = makeBatchedRedis({ batchSize: 100 });
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000, tickMs: 60 * 60 * 1000,
    fsImpl: fs, now: () => fixed,
  });

  const delta = await gc.runOnce();
  assert.strictEqual(delta.completed, true);
  assert.strictEqual(delta.scanned, 0);
  assert.strictEqual(delta.deleted, 0);
  assert.strictEqual(
    await mesh.client.get('recording-gc:checkpoint'), null,
    'no-op sweep must not write a checkpoint'
  );
}

async function main() {
  console.log('\n=== recording-gc resumable SCAN (hub#1251) ===');
  const cases = [
    ['completed sweep clears checkpoint', testCompletedSweepClearsCheckpoint],
    ['mid-sweep abort persists checkpoint at next cursor', testCheckpointPersistedBetweenBatches],
    ['new leader resumes from checkpoint; no double-delete', testResumeFromCheckpoint],
    ['stale checkpoint (>2× tickMs old) discarded', testStaleCheckpointDiscarded],
    ['corrupt checkpoint blob discarded', testCorruptCheckpointDiscarded],
    ['stop() flags abort and persists cursor; reset on next runOnce', testStopFlagsAbortAndPersistsCursor],
    ['empty namespace writes no checkpoint', testNoCheckpointWritesWhenNoMatches],
  ];
  const results = [];
  for (const [name, fn] of cases) {
    results.push(await runTest(name, fn));
  }
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => { console.error('crashed:', err); process.exit(2); });
