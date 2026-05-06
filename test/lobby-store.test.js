'use strict';

/**
 * Unit tests for src/services/lobbyStore.js
 *   - connected getter
 *   - addRequest() stores record + index entry
 *   - addRequest() throws when not connected
 *   - getRequest() returns parsed record / null when missing
 *   - getRequest() returns null when not connected
 *   - updateStatus() updates status field
 *   - updateStatus() throws when request not found
 *   - listRequests() returns all pending requests for a session
 *   - listRequests() returns [] when not connected
 *   - removeRequest() deletes record and removes from index
 */

const assert = require('assert');
const LobbyStore = require('../src/services/lobbyStore');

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
    set:       async (key, val) => { kv[key] = val; },
    get:       async (key) => kv[key] || null,
    del:       async (key) => { delete kv[key]; },
    sAdd:      async (key, val) => { (sets[key] = sets[key] || new Set()).add(val); },
    sRem:      async (key, val) => { if (sets[key]) sets[key].delete(val); },
    sMembers:  async (key) => sets[key] ? [...sets[key]] : [],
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

  results.push(await run('connected getter returns false when redisMesh is falsy', async () => {
    const store = new LobbyStore({ redisMesh: null });
    assert.strictEqual(store.connected, false);
  }));

  results.push(await run('connected getter returns false when redisMesh.connected is false', async () => {
    const store = new LobbyStore({ redisMesh: makeRedisMesh(false) });
    assert.strictEqual(store.connected, false);
  }));

  results.push(await run('connected getter returns true when redisMesh is connected', async () => {
    const store = new LobbyStore({ redisMesh: makeRedisMesh(true) });
    assert.strictEqual(store.connected, true);
  }));

  results.push(await run('addRequest() stores JSON record and adds userId to index set', async () => {
    const redisMesh = makeRedisMesh(true);
    const store = new LobbyStore({ redisMesh });
    const record = await store.addRequest({ sessionId: 's-1', userId: 'u-1', displayName: 'Alice' });

    assert.strictEqual(record.userId, 'u-1');
    assert.strictEqual(record.displayName, 'Alice');
    assert.strictEqual(record.status, 'pending');
    assert.ok(record.requestedAt);

    // Check Redis: key stored and index updated
    const raw = redisMesh.client._kv['lobby:s-1:u-1'];
    assert.ok(raw, 'record should be stored in Redis');
    assert.deepStrictEqual(JSON.parse(raw), record);
    assert.ok(redisMesh.client._sets['lobby:index:s-1'].has('u-1'), 'userId should be in index set');
  }));

  results.push(await run('addRequest() throws when not connected', async () => {
    const store = new LobbyStore({ redisMesh: makeRedisMesh(false) });
    await assert.rejects(() => store.addRequest({ sessionId: 's-2', userId: 'u-2' }), /not connected/i);
  }));

  results.push(await run('getRequest() returns parsed record when found', async () => {
    const redisMesh = makeRedisMesh(true);
    const store = new LobbyStore({ redisMesh });
    await store.addRequest({ sessionId: 's-3', userId: 'u-3', displayName: 'Bob' });
    const req = await store.getRequest('s-3', 'u-3');
    assert.ok(req, 'should return a record');
    assert.strictEqual(req.userId, 'u-3');
    assert.strictEqual(req.displayName, 'Bob');
  }));

  results.push(await run('getRequest() returns null when key is missing', async () => {
    const store = new LobbyStore({ redisMesh: makeRedisMesh(true) });
    const req = await store.getRequest('s-99', 'u-99');
    assert.strictEqual(req, null);
  }));

  results.push(await run('getRequest() returns null when not connected', async () => {
    const store = new LobbyStore({ redisMesh: makeRedisMesh(false) });
    const req = await store.getRequest('s-4', 'u-4');
    assert.strictEqual(req, null);
  }));

  results.push(await run('updateStatus() updates the status field and re-persists', async () => {
    const redisMesh = makeRedisMesh(true);
    const store = new LobbyStore({ redisMesh });
    await store.addRequest({ sessionId: 's-5', userId: 'u-5', displayName: 'Carol' });
    const updated = await store.updateStatus('s-5', 'u-5', 'approved');
    assert.strictEqual(updated.status, 'approved');
    assert.strictEqual(updated.userId, 'u-5');
    // Verify persisted
    const persisted = await store.getRequest('s-5', 'u-5');
    assert.strictEqual(persisted.status, 'approved');
  }));

  results.push(await run('updateStatus() throws when request not found', async () => {
    const store = new LobbyStore({ redisMesh: makeRedisMesh(true) });
    await assert.rejects(() => store.updateStatus('s-6', 'u-missing', 'approved'), /not found/i);
  }));

  results.push(await run('listRequests() returns all requests for a session', async () => {
    const redisMesh = makeRedisMesh(true);
    const store = new LobbyStore({ redisMesh });
    await store.addRequest({ sessionId: 's-7', userId: 'u-A', displayName: 'Dave' });
    await store.addRequest({ sessionId: 's-7', userId: 'u-B', displayName: 'Eve' });
    const list = await store.listRequests('s-7');
    const userIds = list.map(r => r.userId).sort();
    assert.deepStrictEqual(userIds, ['u-A', 'u-B']);
  }));

  results.push(await run('listRequests() returns [] when not connected', async () => {
    const store = new LobbyStore({ redisMesh: makeRedisMesh(false) });
    const list = await store.listRequests('s-8');
    assert.deepStrictEqual(list, []);
  }));

  results.push(await run('removeRequest() deletes record and removes userId from index', async () => {
    const redisMesh = makeRedisMesh(true);
    const store = new LobbyStore({ redisMesh });
    await store.addRequest({ sessionId: 's-9', userId: 'u-F', displayName: 'Frank' });
    await store.removeRequest('s-9', 'u-F');
    const req = await store.getRequest('s-9', 'u-F');
    assert.strictEqual(req, null, 'record should be deleted');
    assert.ok(!redisMesh.client._sets['lobby:index:s-9'].has('u-F'), 'userId should be removed from index');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
