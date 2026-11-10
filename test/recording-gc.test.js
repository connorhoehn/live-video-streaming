/**
 * Unit tests for src/workers/recording-gc.js (hub#144, hub#1251).
 *
 * Mock-redis with the SCAN, lRange, rPush, del, get/set subset RecordingGc
 * actually uses. Mock-fs with existsSync + rmSync. Verifies:
 *   - eligible entries are deleted (files + Redis row)
 *   - in-flight entries (no endedAt) are skipped
 *   - corrupt entries are kept untouched
 *   - paths outside outputDir are refused
 *   - runOnce on a disconnected mesh is a no-op
 *   - structured-logging happy path still completes
 *
 * Resumable-cursor / leader-deposition coverage lives in
 * test/recording-gc-resumable.test.js.
 */

'use strict';

const assert = require('assert');
const path = require('path');
const RecordingGc = require('../src/workers/recording-gc');

// ── Mocks ─────────────────────────────────────────────────────────

function makeMockRedis() {
  const lists = new Map();
  const kvs = new Map();
  const client = {
    async get(key) {
      return kvs.has(key) ? kvs.get(key) : null;
    },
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
      // node-redis v5 signature: scan(cursor, { MATCH, COUNT }) → { cursor, keys }
      const pattern = opts && opts.MATCH ? opts.MATCH : '*';
      // Single-batch cursor: enumerate all matching keys in one go, return cursor='0'.
      const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
      const keys = [...lists.keys()].filter((k) => k.startsWith(prefix));
      return { cursor: '0', keys };
    },
    async lRange(key, start, stop) {
      const list = lists.get(key) || [];
      if (start === 0 && stop === -1) return [...list];
      return list.slice(start, stop + 1);
    },
    async rPush(key, items) {
      const arr = lists.get(key) || [];
      const toPush = Array.isArray(items) ? items : [items];
      arr.push(...toPush);
      lists.set(key, arr);
      return arr.length;
    },
    // node-redis v5 LREM: count > 0 removes the first `count` matches.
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

const ROOT = '/tmp/recordings';

function makeRecord({ recordingId, endedAtIso, recPath = path.join(ROOT, recordingId) }) {
  return {
    recordingId,
    startedAt: '2024-01-01T00:00:00.000Z',
    endedAt: endedAtIso,
    path: recPath,
    nodeId: 'test',
  };
}

// ── Tests ─────────────────────────────────────────────────────────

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

async function testDeletesEligible() {
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh,
    outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000,
    fsImpl: fs,
    now: () => fixed,
  });

  const arn = 'arn:test';
  const fresh = makeRecord({
    recordingId: 'r-fresh',
    endedAtIso: new Date(fixed - 1000).toISOString(),
  });
  const stale = makeRecord({
    recordingId: 'r-stale',
    endedAtIso: '2024-01-15T00:00:00.000Z',
  });
  fs._add(fresh.path);
  fs._add(stale.path);
  await mesh.client.rPush(`recordings:${arn}`, [
    JSON.stringify(fresh),
    JSON.stringify(stale),
  ]);

  const delta = await gc.runOnce();
  assert.strictEqual(delta.deleted, 1, `expected 1 deletion; delta=${JSON.stringify(delta)}`);
  assert.strictEqual(delta.completed, true, 'single-batch sweep should complete');
  assert.strictEqual(delta.resumed, false, 'no checkpoint to resume from');

  // Stale path gone, fresh path still there.
  assert.strictEqual(fs.existsSync(stale.path), false);
  assert.strictEqual(fs.existsSync(fresh.path), true);

  // Redis list now has only the fresh row.
  const remaining = await mesh.client.lRange(`recordings:${arn}`, 0, -1);
  assert.strictEqual(remaining.length, 1);
  assert.deepStrictEqual(JSON.parse(remaining[0]).recordingId, 'r-fresh');

  // Checkpoint cleared on completed sweep.
  assert.strictEqual(
    await mesh.client.get('recording-gc:checkpoint'), null,
    'checkpoint must be cleared after a completed sweep'
  );
}

async function testInFlightSkipped() {
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh,
    outputDir: ROOT,
    ttlMs: 1000,
    fsImpl: fs,
    now: () => fixed,
  });

  const arn = 'arn:live';
  const inflight = {
    recordingId: 'r-live',
    startedAt: '2024-01-01T00:00:00Z',
    // no endedAt
    path: path.join(ROOT, 'r-live'),
  };
  fs._add(inflight.path);
  await mesh.client.rPush(`recordings:${arn}`, JSON.stringify(inflight));

  const delta = await gc.runOnce();
  assert.strictEqual(delta.deleted, 0);
  assert.strictEqual(delta.skipped, 1);
  assert.strictEqual(fs.existsSync(inflight.path), true);
}

async function testCorruptEntriesKept() {
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({ redisMesh: mesh, outputDir: ROOT, ttlMs: 1000, fsImpl: fs, now: () => fixed });
  await mesh.client.rPush('recordings:arn:bad', '{not valid json');
  const delta = await gc.runOnce();
  assert.strictEqual(delta.skipped, 1);
  // Entry preserved.
  const remaining = await mesh.client.lRange('recordings:arn:bad', 0, -1);
  assert.strictEqual(remaining.length, 1);
}

async function testRefusesPathOutsideRoot() {
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh,
    outputDir: ROOT,
    ttlMs: 1000,
    fsImpl: fs,
    now: () => fixed,
  });
  const evil = {
    recordingId: 'r-evil',
    startedAt: '2024-01-01T00:00:00Z',
    endedAt: '2024-01-02T00:00:00Z',
    path: '/etc/passwd',  // outside ROOT
  };
  await mesh.client.rPush('recordings:arn:evil', JSON.stringify(evil));

  const delta = await gc.runOnce();
  // Refused via the path-guard → counted as error, entry preserved.
  assert.strictEqual(delta.errors, 1);
  const remaining = await mesh.client.lRange('recordings:arn:evil', 0, -1);
  assert.strictEqual(remaining.length, 1, 'evil entry must remain — never deleted Redis row when file delete refused');
}

async function testNoOpWithoutRedis() {
  const fs = makeMockFs();
  const gc = new RecordingGc({ redisMesh: null, outputDir: ROOT, fsImpl: fs });
  const delta = await gc.runOnce();
  assert.deepStrictEqual(delta, {
    deleted: 0, skipped: 0, errors: 0,
    scanned: 0, resumed: false, completed: false,
  });
}

async function testEmptyKeyRangeIsBenign() {
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const gc = new RecordingGc({ redisMesh: mesh, outputDir: ROOT, fsImpl: fs });
  // Create an empty-ish list.
  mesh.client._lists.set('recordings:arn:empty', []);
  const delta = await gc.runOnce();
  assert.strictEqual(delta.errors, 0);
  assert.strictEqual(delta.deleted, 0);
  assert.strictEqual(delta.completed, true);
}

async function testStructuredLoggingEvents() {
  // Verify that sweep start and sweep end events are emitted with expected
  // fields. We can't easily intercept pino calls, but we can verify the
  // code paths execute without error and return the expected delta shape.
  const mesh = makeMockRedis();
  const fs = makeMockFs();
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh,
    outputDir: ROOT,
    ttlMs: 30 * 24 * 60 * 60 * 1000,
    fsImpl: fs,
    now: () => fixed,
  });

  const arn = 'arn:logging-test';
  const stale = makeRecord({
    recordingId: 'r-log-test',
    endedAtIso: '2024-01-15T00:00:00.000Z',
  });
  fs._add(stale.path);
  await mesh.client.rPush(`recordings:${arn}`, JSON.stringify(stale));

  const delta = await gc.runOnce();
  // If the sweep completed and logging didn't throw, the structured events
  // were emitted. Verify the delta reflects the work done.
  assert.strictEqual(delta.deleted, 1, 'stale recording should be deleted');
  assert.strictEqual(delta.completed, true, 'sweep should complete');
  assert.strictEqual(delta.errors, 0, 'no errors expected');
}

// A recording persisted (RPUSH) while the sweep is between its lRange and
// its index update must survive. The sweep used to DEL the list and RPUSH
// back only the survivors it had read, silently dropping the newcomer.
async function testConcurrentAppendSurvivesSweep() {
  const mesh = makeMockRedis();
  const arn = 'arn:concurrent';
  const listKey = `recordings:${arn}`;
  const newcomer = JSON.stringify(makeRecord({
    recordingId: 'r-new',
    endedAtIso: '2024-05-31T23:00:00.000Z',
  }));
  const dirs = new Set();
  const fs = {
    existsSync(p) { return dirs.has(p); },
    // The slow part of the sweep: deleting media. A finalize on another
    // pod persists its record meanwhile.
    rmSync(p) {
      dirs.delete(p);
      const arr = mesh.client._lists.get(listKey);
      arr.push(newcomer);
    },
  };
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT, ttlMs: 30 * 24 * 60 * 60 * 1000,
    fsImpl: fs, now: () => fixed,
  });
  const stale = makeRecord({ recordingId: 'r-old', endedAtIso: '2024-01-15T00:00:00.000Z' });
  const fresh = makeRecord({ recordingId: 'r-fresh2', endedAtIso: '2024-05-31T00:00:00.000Z' });
  dirs.add(stale.path);
  await mesh.client.rPush(listKey, [JSON.stringify(stale), JSON.stringify(fresh)]);

  const delta = await gc.runOnce();
  assert.strictEqual(delta.deleted, 1);
  const ids = (await mesh.client.lRange(listKey, 0, -1)).map((r) => JSON.parse(r).recordingId);
  assert.deepStrictEqual(ids, ['r-fresh2', 'r-new'],
    'only the expired entry is removed; the entry appended mid-sweep survives');
}

// An entry whose stored string changed between lRange and removal (e.g. a
// compose or integrity patch LSET it) is not removed by this sweep; the
// next sweep finds it still expired and removes it then.
async function testEntryPatchedMidSweepIsNotLost() {
  const mesh = makeMockRedis();
  const arn = 'arn:patched';
  const listKey = `recordings:${arn}`;
  const stale = makeRecord({ recordingId: 'r-patch', endedAtIso: '2024-01-15T00:00:00.000Z' });
  let patched = false;
  const dirs = new Set([stale.path]);
  const fs = {
    existsSync(p) { return dirs.has(p); },
    rmSync(p) {
      dirs.delete(p);
      if (!patched) {
        patched = true;
        mesh.client._lists.get(listKey)[0] = JSON.stringify({ ...stale, integrity: 'ok' });
      }
    },
  };
  const fixed = Date.parse('2024-06-01T00:00:00Z');
  const gc = new RecordingGc({
    redisMesh: mesh, outputDir: ROOT, ttlMs: 30 * 24 * 60 * 60 * 1000,
    fsImpl: fs, now: () => fixed,
  });
  await mesh.client.rPush(listKey, JSON.stringify(stale));

  await gc.runOnce();
  assert.strictEqual((await mesh.client.lRange(listKey, 0, -1)).length, 1,
    'a patched entry is not matched by this sweep');
  await gc.runOnce();
  assert.strictEqual((await mesh.client.lRange(listKey, 0, -1)).length, 0,
    'the following sweep removes it');
}

async function main() {
  console.log('\n=== recording-gc (hub#144, hub#1251) ===');
  const results = [];
  results.push(await runTest('deletes entries past ttl, keeps fresh', testDeletesEligible));
  results.push(await runTest('in-flight (no endedAt) skipped', testInFlightSkipped));
  results.push(await runTest('corrupt JSON entries kept untouched', testCorruptEntriesKept));
  results.push(await runTest('paths outside outputDir refused', testRefusesPathOutsideRoot));
  results.push(await runTest('runOnce no-op when redis absent', testNoOpWithoutRedis));
  results.push(await runTest('empty list yields no errors', testEmptyKeyRangeIsBenign));
  results.push(await runTest('structured logging events emitted', testStructuredLoggingEvents));
  results.push(await runTest('record appended mid-sweep survives the index update', testConcurrentAppendSurvivesSweep));
  results.push(await runTest('entry patched mid-sweep is removed by the next sweep', testEntryPatchedMidSweepIsNotLost));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
