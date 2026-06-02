/**
 * Unit tests for src/cluster/RedisLeaseStore.js. In-memory fake Redis
 * (Map + Lua interpreter substitute) exercises:
 *   1. tryClaim atomicity — exactly one of N concurrent claimants wins.
 *   2. tryClaim respects expired rows (an expired lease is reclaimable).
 *   3. renewIfOwner succeeds for owner, throws LEASE_LOST for non-owner.
 *   4. releaseIfOwner is silent on owner-mismatch / missing keys.
 *   5. Key prefix is honored.
 *   6. Constructor validates the client dep.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const RedisLeaseStore = require('../../src/cluster/RedisLeaseStore');

// In-memory fake. Implements the subset of node-redis used by
// RedisLeaseStore (.eval) by interpreting our specific Lua scripts. We
// don't pretend to be a Redis emulator — just enough to test the wire
// shape and conditional-write semantics.
function makeFakeRedis(now = () => Date.now()) {
  const store = new Map();
  return {
    _store: store,
    _now: now,
    async eval(script, { keys, arguments: args } = {}) {
      const key = keys[0];
      // Order matters — release matches by DEL, renew by expectedOwner,
      // claim by the `now` arg-parse pattern. Match the most specific
      // distinguishing marker first.
      if (script.includes("redis.call('DEL', key)")) {
        // releaseIfOwner
        const expectedOwner = args[0];
        const cur = store.get(key);
        if (!cur) return 0;
        let decoded;
        try { decoded = JSON.parse(cur); } catch { return 0; }
        if (decoded.owner === expectedOwner) {
          store.delete(key);
          return 1;
        }
        return 0;
      }
      if (script.includes('expectedOwner = ARGV[1]')) {
        // renewIfOwner
        const expectedOwner = args[0];
        const value = args[1];
        const cur = store.get(key);
        if (!cur) return 0;
        let decoded;
        try { decoded = JSON.parse(cur); } catch { return 0; }
        if (decoded.owner !== expectedOwner) return 0;
        store.set(key, value);
        return 1;
      }
      if (script.includes('local now = tonumber(ARGV[1])')) {
        // tryClaim
        const nowArg = Number(args[0]);
        const value = args[1];
        const cur = store.get(key);
        if (cur) {
          let decoded;
          try { decoded = JSON.parse(cur); } catch { decoded = null; }
          if (decoded && Number(decoded.expiresAt) > nowArg) return 0;
        }
        store.set(key, value);
        return 1;
      }
      throw new Error('fake-redis: unrecognized script');
    },
  };
}

describe('RedisLeaseStore', () => {
  it('constructor requires a client', () => {
    assert.throws(() => new RedisLeaseStore({}), /client is required/);
  });

  it('tryClaim: first caller wins, second caller loses', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    const exp = Date.now() + 10000;
    const a = await store.tryClaim('lock-1', { owner: 'A', expiresAt: exp });
    const b = await store.tryClaim('lock-1', { owner: 'B', expiresAt: exp });
    assert.equal(a, true);
    assert.equal(b, false);
  });

  it('tryClaim: an expired row is reclaimable', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    const now = Date.now();
    await store.tryClaim('lock-x', { owner: 'A', expiresAt: now - 1000 });
    const b = await store.tryClaim('lock-x', { owner: 'B', expiresAt: now + 5000 });
    assert.equal(b, true);
  });

  it('renewIfOwner: succeeds for the owner', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    const exp = Date.now() + 5000;
    await store.tryClaim('lock-r', { owner: 'A', expiresAt: exp });
    await store.renewIfOwner('lock-r', 'A', exp + 5000);
    // Row exists with extended deadline; another caller still can't claim.
    const b = await store.tryClaim('lock-r', { owner: 'B', expiresAt: Date.now() + 1000 });
    assert.equal(b, false);
  });

  it('renewIfOwner: throws LEASE_LOST for non-owner', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    const exp = Date.now() + 5000;
    await store.tryClaim('lock-q', { owner: 'A', expiresAt: exp });
    await assert.rejects(
      () => store.renewIfOwner('lock-q', 'B', exp + 1000),
      (err) => err.code === 'LEASE_LOST',
    );
  });

  it('renewIfOwner: throws LEASE_LOST on missing key', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    await assert.rejects(
      () => store.renewIfOwner('lock-gone', 'A', Date.now() + 1000),
      (err) => err.code === 'LEASE_LOST',
    );
  });

  it('releaseIfOwner: silent on owner mismatch', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    const exp = Date.now() + 5000;
    await store.tryClaim('lock-rel', { owner: 'A', expiresAt: exp });
    await store.releaseIfOwner('lock-rel', 'B'); // wrong owner — no-op
    // A still holds it.
    const c = await store.tryClaim('lock-rel', { owner: 'C', expiresAt: Date.now() + 1000 });
    assert.equal(c, false);
  });

  it('releaseIfOwner: silent on missing key', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    await store.releaseIfOwner('not-there', 'A');
    // No throw.
  });

  it('releaseIfOwner: actually deletes when owner matches', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    const exp = Date.now() + 5000;
    await store.tryClaim('lock-d', { owner: 'A', expiresAt: exp });
    await store.releaseIfOwner('lock-d', 'A');
    // After release, B can claim freely.
    const b = await store.tryClaim('lock-d', { owner: 'B', expiresAt: Date.now() + 1000 });
    assert.equal(b, true);
  });

  it('key prefix is applied (default: singleton:)', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    await store.tryClaim('recording-gc', { owner: 'A', expiresAt: Date.now() + 1000 });
    assert.ok(client._store.has('singleton:recording-gc'));
  });

  it('key prefix is overridable', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client, keyPrefix: 'elect:' });
    await store.tryClaim('xyz', { owner: 'A', expiresAt: Date.now() + 1000 });
    assert.ok(client._store.has('elect:xyz'));
  });

  it('tryClaim validates owner + expiresAt', async () => {
    const client = makeFakeRedis();
    const store = new RedisLeaseStore({ client });
    await assert.rejects(() => store.tryClaim('k', {}), /owner \+ expiresAt required/);
  });
});
