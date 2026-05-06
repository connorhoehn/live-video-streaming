'use strict';

/**
 * SessionStore unit tests (hub#1170, vnl-parity).
 * Tests: create, get, status transitions, claimedResources, streamKey rotation, listBy*, delete.
 */

const assert = require('assert');
const SessionStore = require('../src/services/sessionStore');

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
  const zsets = new Map();
  const ttls = new Map();
  return {
    connected: true,
    client: {
      async hSet(key, fields) {
        if (!store.has(key)) store.set(key, {});
        Object.assign(store.get(key), typeof fields === 'object' && !Array.isArray(fields) ? fields : {});
      },
      async hGetAll(key) { return store.get(key) || {}; },
      async sAdd(key, val) {
        if (!sets.has(key)) sets.set(key, new Set());
        sets.get(key).add(val);
      },
      async sRem(key, val) {
        if (sets.has(key)) sets.get(key).delete(val);
      },
      async sMembers(key) { return sets.has(key) ? [...sets.get(key)] : []; },
      async zAdd(key, { score, value }) {
        if (!zsets.has(key)) zsets.set(key, new Map());
        zsets.get(key).set(value, score);
      },
      async zRem(key, value) {
        if (zsets.has(key)) zsets.get(key).delete(value);
      },
      async del(key) { store.delete(key); sets.delete(key); ttls.delete(key); },
      async set(key, value, opts) {
        store.set(key, value);
        if (opts && opts.EX) ttls.set(key, opts.EX);
      },
      async get(key) { return store.get(key) || null; },
      _store: store, _sets: sets, _ttls: ttls,
    },
  };
}

async function main() {
  const results = [];

  results.push(await run('create: returns normalized session with CREATING status', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.create({ sessionType: 'BROADCAST', ownerId: 'user1', title: 'Test' });
    assert.ok(s.id.startsWith('ses_'));
    assert.strictEqual(s.sessionType, 'BROADCAST');
    assert.strictEqual(s.status, 'CREATING');
    assert.strictEqual(s.ownerId, 'user1');
    assert.strictEqual(s.title, 'Test');
    assert.deepStrictEqual(s.claimedResources, {});
    assert.ok(s.createdAt);
  }));

  results.push(await run('create: SCHEDULED type starts in SCHEDULED status', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const scheduledFor = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const s = await store.create({ sessionType: 'SCHEDULED', ownerId: 'u2', scheduledFor });
    assert.strictEqual(s.status, 'SCHEDULED');
  }));

  results.push(await run('create: rejects scheduledFor < 15 minutes from now', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const scheduledFor = new Date(Date.now() + 5 * 60 * 1000).toISOString();
    await assert.rejects(
      () => store.create({ sessionType: 'SCHEDULED', ownerId: 'u3', scheduledFor }),
      /15 minutes/
    );
  }));

  results.push(await run('create: rejects missing ownerId', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    await assert.rejects(() => store.create({ sessionType: 'BROADCAST' }), /ownerId required/);
  }));

  results.push(await run('create: rejects invalid sessionType', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    await assert.rejects(
      () => store.create({ sessionType: 'INVALID', ownerId: 'u1' }),
      /invalid sessionType/
    );
  }));

  results.push(await run('get: returns null for unknown id', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.get('ses_nonexistent');
    assert.strictEqual(s, null);
  }));

  results.push(await run('get: round-trips boolean fields correctly', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.create({
      sessionType: 'HANGOUT', ownerId: 'u1',
      requireApproval: true, captionsEnabled: false, moderationEnabled: true,
    });
    const fetched = await store.get(s.id);
    assert.strictEqual(fetched.requireApproval, true);
    assert.strictEqual(fetched.captionsEnabled, false);
    assert.strictEqual(fetched.moderationEnabled, true);
  }));

  results.push(await run('setStatus: valid CREATING -> LIVE transition', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.create({ sessionType: 'BROADCAST', ownerId: 'u1' });
    const updated = await store.setStatus(s.id, 'LIVE');
    assert.strictEqual(updated.status, 'LIVE');
    assert.ok(updated.startedAt);
  }));

  results.push(await run('setStatus: rejects invalid transition', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.create({ sessionType: 'BROADCAST', ownerId: 'u1' });
    await assert.rejects(() => store.setStatus(s.id, 'ENDED'), /invalid transition/);
  }));

  results.push(await run('setStatus: full lifecycle CREATING -> LIVE -> ENDED', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.create({ sessionType: 'BROADCAST', ownerId: 'u1' });
    await store.setStatus(s.id, 'LIVE');
    await store.setStatus(s.id, 'ENDED');
    const final = await store.get(s.id);
    assert.strictEqual(final.status, 'ENDED');
    assert.ok(final.endedAt);
  }));

  results.push(await run('setClaimedResources: stores and retrieves JSON resources', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.create({ sessionType: 'BROADCAST', ownerId: 'u1' });
    await store.setClaimedResources(s.id, { channelArn: 'arn:ch:123', chatRoomArn: 'room:1' });
    const fetched = await store.get(s.id);
    assert.strictEqual(fetched.claimedResources.channelArn, 'arn:ch:123');
    assert.strictEqual(fetched.claimedResources.chatRoomArn, 'room:1');
  }));

  results.push(await run('rotateStreamKey: issues new key with 24h TTL', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.create({ sessionType: 'BROADCAST', ownerId: 'u1' });
    const key = await store.rotateStreamKey(s.id);
    assert.ok(key.startsWith('ssk_'));
    assert.strictEqual(redisMesh.client._ttls.get(`sessionkey:${key}`), 86400);
    // Rotating again deletes old key
    const key2 = await store.rotateStreamKey(s.id);
    assert.notStrictEqual(key, key2);
    assert.strictEqual(redisMesh.client._store.get(`sessionkey:${key}`), undefined);
  }));

  results.push(await run('listByStatus: returns sessions with the given status', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    await store.create({ sessionType: 'BROADCAST', ownerId: 'u1' });
    await store.create({ sessionType: 'BROADCAST', ownerId: 'u2' });
    const list = await store.listByStatus('CREATING');
    assert.strictEqual(list.length, 2);
  }));

  results.push(await run('listByOwner: returns only sessions for that owner', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    await store.create({ sessionType: 'BROADCAST', ownerId: 'alice' });
    await store.create({ sessionType: 'BROADCAST', ownerId: 'bob' });
    const list = await store.listByOwner('alice');
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].ownerId, 'alice');
  }));

  results.push(await run('delete: removes session and indexes', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const s = await store.create({ sessionType: 'BROADCAST', ownerId: 'u1' });
    const ok = await store.delete(s.id);
    assert.strictEqual(ok, true);
    const fetched = await store.get(s.id);
    assert.strictEqual(fetched, null);
    const byOwner = await store.listByOwner('u1');
    assert.strictEqual(byOwner.length, 0);
  }));

  results.push(await run('delete: returns false for unknown id', async () => {
    const redisMesh = mockRedis();
    const store = new SessionStore({ redisMesh });
    const ok = await store.delete('ses_nope');
    assert.strictEqual(ok, false);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
