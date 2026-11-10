/**
 * Recording GC honours each recording's own retention.
 *
 * The recording profile registry gives each profile a retentionDays (dm 7,
 * hangout 30, broadcast 365, ...). RecordingManager stamps the resolved value
 * on the record at finalize; the GC used to apply one global TTL
 * (RECORDING_TTL_DAYS, default 30) to everything. Now a record with a
 * positive `retentionDays` expires that many days after it ended; a record
 * without one — or with 0, which the registry does not define (only the
 * `none` profile carries it) — keeps the global TTL.
 *
 * Run: node --test test/recording-gc-retention.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const RecordingGc = require('../src/workers/recording-gc');

const DAY = 24 * 60 * 60 * 1000;
const ROOT = '/tmp/recordings-retention';
const NOW = Date.parse('2026-11-09T12:00:00.000Z');

function mockRedis(entries) {
  const lists = new Map([['recordings:arn:ch', entries.map((e) => JSON.stringify(e))]]);
  const kvs = new Map();
  return {
    connected: true,
    client: {
      async get(k) { return kvs.get(k) ?? null; },
      async set(k, v) { kvs.set(k, v); return 'OK'; },
      async del(k) { kvs.delete(k); return 1; },
      async scan() { return { cursor: '0', keys: [...lists.keys()] }; },
      async lRange(k) { return [...(lists.get(k) || [])]; },
      async lRem(k, count, el) {
        const arr = lists.get(k) || [];
        const i = arr.indexOf(el);
        if (i === -1) return 0;
        arr.splice(i, 1);
        return 1;
      },
      _lists: lists,
    },
  };
}

function record(id, endedDaysAgo, extra = {}) {
  return {
    recordingId: id,
    arn: 'arn:ch',
    endedAt: new Date(NOW - endedDaysAgo * DAY).toISOString(),
    path: path.join(ROOT, id),
    ...extra,
  };
}

async function sweep(entries) {
  const redis = mockRedis(entries);
  const removedDirs = [];
  const gc = new RecordingGc({
    redisMesh: redis,
    outputDir: ROOT,
    ttlMs: 30 * DAY,
    now: () => NOW,
    fsImpl: { existsSync: () => true, rmSync: (p) => removedDirs.push(path.basename(p)) },
  });
  await gc.runOnce();
  const kept = (redis.client._lists.get('recordings:arn:ch') || []).map((s) => JSON.parse(s).recordingId);
  return { kept: kept.sort(), removed: removedDirs.sort() };
}

describe('per-recording retention', () => {
  it('a 7-day recording expires after 7 days although the global TTL is 30', async () => {
    const out = await sweep([
      record('dm-8d', 8, { retentionDays: 7 }),
      record('dm-6d', 6, { retentionDays: 7 }),
    ]);
    assert.deepEqual(out.removed, ['dm-8d']);
    assert.deepEqual(out.kept, ['dm-6d']);
  });

  it('a 365-day recording outlives the global 30-day TTL', async () => {
    const out = await sweep([
      record('bc-40d', 40, { retentionDays: 365 }),
      record('bc-400d', 400, { retentionDays: 365 }),
    ]);
    assert.deepEqual(out.removed, ['bc-400d']);
    assert.deepEqual(out.kept, ['bc-40d']);
  });

  it('records without retentionDays, or with 0, keep the global TTL', async () => {
    const out = await sweep([
      record('legacy-31d', 31),
      record('legacy-29d', 29),
      record('zero-31d', 31, { retentionDays: 0 }),
      record('zero-29d', 29, { retentionDays: 0 }),
      record('junk-31d', 31, { retentionDays: 'forever' }),
    ]);
    assert.deepEqual(out.removed, ['junk-31d', 'legacy-31d', 'zero-31d']);
    assert.deepEqual(out.kept, ['legacy-29d', 'zero-29d']);
  });
});
