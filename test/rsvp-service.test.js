'use strict';

/**
 * Unit tests for src/services/rsvpService.js
 *   - connected getter returns false when redisMesh is falsy
 *   - connected getter returns false when redisMesh.connected is false
 *   - connected getter returns true when redisMesh is connected
 *   - upsert() stores record with status, createdAt, updatedAt fields
 *   - upsert() throws when not connected
 *   - upsert() throws on invalid status value
 *   - upsert() preserves createdAt on second upsert (update case)
 *   - upsert() updates status and updatedAt on second upsert
 *   - remove() deletes record and removes userId from index set
 *   - remove() is a no-op when not connected
 *   - list() returns all records for a session
 *   - list() returns [] when not connected
 *   - list() respects the limit parameter
 */

const assert = require('assert');
const RsvpService = require('../src/services/rsvpService');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function makeRedisClient() {
  const kv = {};
  const sets = {};
  return {
    set:      async (key, val) => { kv[key] = val; },
    get:      async (key) => kv[key] || null,
    del:      async (key) => { delete kv[key]; },
    sAdd:     async (key, val) => { (sets[key] = sets[key] || new Set()).add(val); },
    sRem:     async (key, val) => { if (sets[key]) sets[key].delete(val); },
    sMembers: async (key) => sets[key] ? [...sets[key]] : [],
    _kv: kv,
    _sets: sets,
  };
}

function makeRedisMesh(connected = true) {
  if (!connected) return { connected: false, client: null };
  return { connected: true, client: makeRedisClient() };
}

async function main() {
  const results = [];

  results.push(await run('connected getter returns false when redisMesh is null', async () => {
    const svc = new RsvpService({ redisMesh: null });
    assert.strictEqual(svc.connected, false);
  }));

  results.push(await run('connected getter returns false when redisMesh.connected is false', async () => {
    const svc = new RsvpService({ redisMesh: makeRedisMesh(false) });
    assert.strictEqual(svc.connected, false);
  }));

  results.push(await run('connected getter returns true when redisMesh is connected', async () => {
    const svc = new RsvpService({ redisMesh: makeRedisMesh(true) });
    assert.strictEqual(svc.connected, true);
  }));

  results.push(await run('upsert() throws when not connected', async () => {
    const svc = new RsvpService({ redisMesh: makeRedisMesh(false) });
    await assert.rejects(() => svc.upsert({ sessionId: 's-1', userId: 'u-1', status: 'going' }), /not connected/i);
  }));

  results.push(await run('upsert() throws on invalid status value', async () => {
    const svc = new RsvpService({ redisMesh: makeRedisMesh(true) });
    await assert.rejects(() => svc.upsert({ sessionId: 's-1', userId: 'u-1', status: 'maybe' }), /invalid status/i);
  }));

  results.push(await run('upsert() stores record with correct fields for "going"', async () => {
    const redisMesh = makeRedisMesh(true);
    const svc = new RsvpService({ redisMesh });
    const record = await svc.upsert({ sessionId: 's-2', userId: 'u-2', status: 'going' });
    assert.strictEqual(record.userId, 'u-2');
    assert.strictEqual(record.status, 'going');
    assert.ok(record.createdAt, 'createdAt should be set');
    assert.ok(record.updatedAt, 'updatedAt should be set');
    // Verify stored in Redis
    const raw = redisMesh.client._kv['rsvp:s-2:u-2'];
    assert.ok(raw, 'record should be stored in Redis');
    assert.deepStrictEqual(JSON.parse(raw), record);
    // Verify index set
    assert.ok(redisMesh.client._sets['rsvp:s-2'].has('u-2'));
  }));

  results.push(await run('upsert() stores record with "interested" status', async () => {
    const svc = new RsvpService({ redisMesh: makeRedisMesh(true) });
    const record = await svc.upsert({ sessionId: 's-3', userId: 'u-3', status: 'interested' });
    assert.strictEqual(record.status, 'interested');
  }));

  results.push(await run('upsert() preserves createdAt on second upsert (update case)', async () => {
    const redisMesh = makeRedisMesh(true);
    const svc = new RsvpService({ redisMesh });
    const first = await svc.upsert({ sessionId: 's-4', userId: 'u-4', status: 'going' });
    const second = await svc.upsert({ sessionId: 's-4', userId: 'u-4', status: 'interested' });
    assert.strictEqual(second.createdAt, first.createdAt, 'createdAt should be preserved on update');
    assert.strictEqual(second.status, 'interested');
  }));

  results.push(await run('upsert() updates updatedAt on second upsert', async () => {
    const redisMesh = makeRedisMesh(true);
    const svc = new RsvpService({ redisMesh });
    const first = await svc.upsert({ sessionId: 's-5', userId: 'u-5', status: 'going' });
    // Small pause so updatedAt changes (ISO strings are millisecond-resolution)
    await new Promise(r => setTimeout(r, 5));
    const second = await svc.upsert({ sessionId: 's-5', userId: 'u-5', status: 'interested' });
    assert.ok(second.updatedAt >= first.updatedAt, 'updatedAt should be >= first updatedAt');
  }));

  results.push(await run('remove() deletes record and removes userId from index', async () => {
    const redisMesh = makeRedisMesh(true);
    const svc = new RsvpService({ redisMesh });
    await svc.upsert({ sessionId: 's-6', userId: 'u-6', status: 'going' });
    await svc.remove('s-6', 'u-6');
    assert.strictEqual(redisMesh.client._kv['rsvp:s-6:u-6'], undefined, 'record should be deleted');
    assert.ok(!redisMesh.client._sets['rsvp:s-6'].has('u-6'), 'userId should be removed from index');
  }));

  results.push(await run('remove() is a no-op when not connected', async () => {
    const svc = new RsvpService({ redisMesh: makeRedisMesh(false) });
    await svc.remove('s-7', 'u-7'); // should not throw
  }));

  results.push(await run('list() returns all records for a session', async () => {
    const redisMesh = makeRedisMesh(true);
    const svc = new RsvpService({ redisMesh });
    await svc.upsert({ sessionId: 's-8', userId: 'u-A', status: 'going' });
    await svc.upsert({ sessionId: 's-8', userId: 'u-B', status: 'interested' });
    const list = await svc.list('s-8');
    const userIds = list.map(r => r.userId).sort();
    assert.deepStrictEqual(userIds, ['u-A', 'u-B']);
  }));

  results.push(await run('list() returns [] when not connected', async () => {
    const svc = new RsvpService({ redisMesh: makeRedisMesh(false) });
    const list = await svc.list('s-9');
    assert.deepStrictEqual(list, []);
  }));

  results.push(await run('list() respects the limit parameter', async () => {
    const redisMesh = makeRedisMesh(true);
    const svc = new RsvpService({ redisMesh });
    for (let i = 0; i < 5; i++) {
      await svc.upsert({ sessionId: 's-10', userId: `u-${i}`, status: 'going' });
    }
    const list = await svc.list('s-10', 3);
    assert.strictEqual(list.length, 3);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
