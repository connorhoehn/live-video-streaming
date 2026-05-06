'use strict';

/**
 * LobbyStore + lobby API integration unit tests (hub#1175, vnl-parity).
 * Tests: addRequest, getRequest, updateStatus, listRequests, removeRequest.
 */

const assert = require('assert');
const LobbyStore = require('../src/services/lobbyStore');

async function run(name, fn) {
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

function mockRedis() {
  const store = new Map();
  const sets = new Map();
  return {
    connected: true,
    client: {
      async set(key, value, _opts) { store.set(key, value); },
      async get(key) { return store.get(key) || null; },
      async del(key) { store.delete(key); },
      async sAdd(key, val) {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key).add(val);
      },
      async sRem(key, val) {
        if (sets.has(key)) sets.get(key).delete(val);
      },
      async sMembers(key) { return sets.has(key) ? [...sets.get(key)] : []; },
      _store: store,
      _sets: sets,
    },
  };
}

async function main() {
  const results = [];

  results.push(await run('addRequest: creates a pending request with all fields', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    const req = await lobby.addRequest({ sessionId: 'ses_1', userId: 'u1', displayName: 'Alice', participantId: 'part_a' });
    assert.strictEqual(req.userId, 'u1');
    assert.strictEqual(req.displayName, 'Alice');
    assert.strictEqual(req.status, 'pending');
    assert.strictEqual(req.participantId, 'part_a');
    assert.ok(req.requestedAt);
  }));

  results.push(await run('addRequest: defaults displayName to userId when omitted', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    const req = await lobby.addRequest({ sessionId: 'ses_1', userId: 'u2' });
    assert.strictEqual(req.displayName, 'u2');
  }));

  results.push(await run('getRequest: returns null for missing request', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    const req = await lobby.getRequest('ses_x', 'nobody');
    assert.strictEqual(req, null);
  }));

  results.push(await run('getRequest: round-trips the stored request', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    await lobby.addRequest({ sessionId: 'ses_1', userId: 'u1', displayName: 'Bob' });
    const fetched = await lobby.getRequest('ses_1', 'u1');
    assert.strictEqual(fetched.userId, 'u1');
    assert.strictEqual(fetched.displayName, 'Bob');
    assert.strictEqual(fetched.status, 'pending');
  }));

  results.push(await run('updateStatus: changes status to approved', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    await lobby.addRequest({ sessionId: 'ses_1', userId: 'u1' });
    const updated = await lobby.updateStatus('ses_1', 'u1', 'approved');
    assert.strictEqual(updated.status, 'approved');
    const fetched = await lobby.getRequest('ses_1', 'u1');
    assert.strictEqual(fetched.status, 'approved');
  }));

  results.push(await run('updateStatus: throws when request does not exist', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    await assert.rejects(() => lobby.updateStatus('ses_1', 'ghost', 'approved'), /not found/);
  }));

  results.push(await run('listRequests: returns all requests for session', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    await lobby.addRequest({ sessionId: 'ses_1', userId: 'u1' });
    await lobby.addRequest({ sessionId: 'ses_1', userId: 'u2' });
    await lobby.addRequest({ sessionId: 'ses_2', userId: 'u3' }); // different session
    const list = await lobby.listRequests('ses_1');
    assert.strictEqual(list.length, 2);
    const uids = list.map(r => r.userId).sort();
    assert.deepStrictEqual(uids, ['u1', 'u2']);
  }));

  results.push(await run('listRequests: returns empty array when no requests', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    const list = await lobby.listRequests('ses_empty');
    assert.deepStrictEqual(list, []);
  }));

  results.push(await run('removeRequest: removes from store and index', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    await lobby.addRequest({ sessionId: 'ses_1', userId: 'u1' });
    await lobby.removeRequest('ses_1', 'u1');
    const req = await lobby.getRequest('ses_1', 'u1');
    assert.strictEqual(req, null);
    const list = await lobby.listRequests('ses_1');
    assert.strictEqual(list.length, 0);
  }));

  results.push(await run('removeRequest: is idempotent for unknown requests', async () => {
    const redisMesh = mockRedis();
    const lobby = new LobbyStore({ redisMesh });
    // Should not throw
    await lobby.removeRequest('ses_1', 'ghost');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
