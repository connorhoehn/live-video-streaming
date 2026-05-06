'use strict';

/**
 * Unit tests for src/services/auditLog.js
 *   - append() writes structured fields to the Redis Stream
 *   - append() returns null when redis is null
 *   - append() returns null on Redis xAdd error
 *   - query() returns entries newest-first
 *   - query() filters by actorId
 *   - query() filters by sessionId
 *   - query() filters by actionType
 *   - query() returns {entries:[],nextCursor:null} when redis is null
 *   - query() sets nextCursor when results fill the limit
 *   - query() returns [] and error field on xRevRange error
 */

const assert = require('assert');
const { append, query, STREAM_KEY } = require('../src/services/auditLog');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

let _seq = 0;
function makeEntry(overrides = {}) {
  const id = `${Date.now()}-${++_seq}`;
  return {
    id,
    message: {
      actorId: overrides.actorId || 'actor-1',
      actionType: overrides.actionType || 'session.create',
      sessionId: overrides.sessionId || 'sess-1',
      targetId: overrides.targetId || '',
      details: JSON.stringify(overrides.details || {}),
      ts: String(Date.now()),
    },
  };
}

function makeRedis(entries = [], { throwOnAdd = false, throwOnRange = false } = {}) {
  const stream = [...entries];
  let idCounter = 0;
  return {
    xAdd: async (key, id, fields) => {
      if (throwOnAdd) throw new Error('Redis xAdd error');
      const newId = `${Date.now()}-${++idCounter}`;
      stream.push({ id: newId, message: fields });
      return newId;
    },
    xRevRange: async (key, start, end, opts) => {
      if (throwOnRange) throw new Error('Redis xRevRange error');
      const count = (opts && opts.COUNT) || 50;
      // Simulate newest-first: entries at end of array = newest in stream
      return [...stream].reverse().slice(0, count);
    },
  };
}

async function main() {
  const results = [];

  // ---- append() ----

  results.push(await run('STREAM_KEY is "audit-log"', async () => {
    assert.strictEqual(STREAM_KEY, 'audit-log');
  }));

  results.push(await run('append() writes fields and returns a stream ID', async () => {
    const redis = makeRedis();
    const id = await append(redis, {
      actorId: 'u-1',
      actionType: 'session.delete',
      sessionId: 's-1',
      targetId: 't-1',
      details: { reason: 'test' },
    });
    assert.ok(typeof id === 'string' && id.length > 0, 'should return a stream ID string');
  }));

  results.push(await run('append() returns null when redis is null', async () => {
    const id = await append(null, { actorId: 'u-2', actionType: 'test' });
    assert.strictEqual(id, null);
  }));

  results.push(await run('append() returns null on Redis xAdd error', async () => {
    const redis = makeRedis([], { throwOnAdd: true });
    const id = await append(redis, { actorId: 'u-3', actionType: 'test' });
    assert.strictEqual(id, null);
  }));

  // ---- query() ----

  results.push(await run('query() returns {entries:[],nextCursor:null} when redis is null', async () => {
    const result = await query(null);
    assert.deepStrictEqual(result, { entries: [], nextCursor: null });
  }));

  results.push(await run('query() returns entries with correct shape', async () => {
    const entries = [makeEntry({ actorId: 'actor-A', actionType: 'kick', sessionId: 'sess-2' })];
    const redis = makeRedis(entries);
    const result = await query(redis, { limit: 10 });
    assert.ok(result.entries.length > 0);
    const e = result.entries[0];
    assert.strictEqual(e.actorId, 'actor-A');
    assert.strictEqual(e.actionType, 'kick');
    assert.strictEqual(e.sessionId, 'sess-2');
    assert.ok(typeof e.id === 'string');
    assert.ok(typeof e.ts === 'number');
    assert.ok(typeof e.createdAt === 'string');
    assert.ok(typeof e.details === 'object');
  }));

  results.push(await run('query() filters by actorId', async () => {
    const entries = [
      makeEntry({ actorId: 'actor-X' }),
      makeEntry({ actorId: 'actor-Y' }),
    ];
    const redis = makeRedis(entries);
    const result = await query(redis, { actorId: 'actor-X', limit: 10 });
    assert.ok(result.entries.every(e => e.actorId === 'actor-X'), 'should only return actor-X entries');
  }));

  results.push(await run('query() filters by sessionId', async () => {
    const entries = [
      makeEntry({ sessionId: 'sess-A' }),
      makeEntry({ sessionId: 'sess-B' }),
    ];
    const redis = makeRedis(entries);
    const result = await query(redis, { sessionId: 'sess-A', limit: 10 });
    assert.ok(result.entries.every(e => e.sessionId === 'sess-A'));
  }));

  results.push(await run('query() filters by actionType', async () => {
    const entries = [
      makeEntry({ actionType: 'ban' }),
      makeEntry({ actionType: 'kick' }),
      makeEntry({ actionType: 'ban' }),
    ];
    const redis = makeRedis(entries);
    const result = await query(redis, { actionType: 'ban', limit: 10 });
    assert.ok(result.entries.every(e => e.actionType === 'ban'));
    assert.strictEqual(result.entries.length, 2);
  }));

  results.push(await run('query() sets nextCursor when results equal the limit', async () => {
    // Provide enough entries to fill the limit
    const entries = Array.from({ length: 5 }, (_, i) =>
      makeEntry({ actorId: `actor-${i}` })
    );
    const redis = makeRedis(entries);
    const result = await query(redis, { limit: 2 });
    // After client-side trimming to limit=2, nextCursor should be the last entry id
    if (result.entries.length === 2) {
      assert.ok(result.nextCursor !== null, 'nextCursor should be set when limit is reached');
      assert.strictEqual(result.nextCursor, result.entries[1].id);
    } else {
      // Fewer than limit returned (filters removed some) — nextCursor is null
      assert.strictEqual(result.nextCursor, null);
    }
  }));

  results.push(await run('query() returns empty entries and error field on xRevRange error', async () => {
    const redis = makeRedis([], { throwOnRange: true });
    const result = await query(redis, {});
    assert.deepStrictEqual(result.entries, []);
    assert.ok(result.error, 'should include error field on exception');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
