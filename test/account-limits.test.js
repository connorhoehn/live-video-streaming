'use strict';
/**
 * Unit tests for src/services/accountLimits.js (Block 23).
 *
 * Validates the per-tenant quota override service:
 *   - getLimits / setLimits round-trip
 *   - normalizeLimits (NaN drop, partial fields)
 *   - deleteLimits removes the override
 *   - listAccounts / getAll enumerate stored accounts
 *   - cache TTL: hot reads avoid Redis; expiry refetches
 *   - cache invalidation on write
 *   - missing Redis → graceful no-override
 */

const assert = require('assert');
const AccountLimitsService = require('../src/services/accountLimits');
const { _normalizeLimits, KEY_PREFIX } = AccountLimitsService;

// ── Mock Redis client (node-redis v4 shape: hSet/hGetAll/del/keys/scanIterator) ──

function mockClient(initial = {}) {
  const store = new Map();
  for (const [k, v] of Object.entries(initial)) store.set(k, { ...v });

  const stats = { hSet: 0, hGetAll: 0, del: 0, keys: 0, scanIterator: 0 };

  return {
    _store: store,
    _stats: stats,
    async hSet(key, fields) {
      stats.hSet++;
      const existing = store.get(key) || {};
      // node-redis v4 hSet accepts an object of field→value. Stringify values.
      const merged = { ...existing };
      for (const [f, v] of Object.entries(fields)) merged[f] = String(v);
      store.set(key, merged);
      return Object.keys(fields).length;
    },
    async hGetAll(key) {
      stats.hGetAll++;
      return store.get(key) ? { ...store.get(key) } : {};
    },
    async del(key) {
      stats.del++;
      const had = store.has(key);
      store.delete(key);
      return had ? 1 : 0;
    },
    async keys(pattern) {
      stats.keys++;
      const prefix = pattern.endsWith('*') ? pattern.slice(0, -1) : pattern;
      return [...store.keys()].filter(k => k.startsWith(prefix));
    },
    async *scanIterator({ MATCH }) {
      stats.scanIterator++;
      const prefix = MATCH.endsWith('*') ? MATCH.slice(0, -1) : MATCH;
      for (const k of store.keys()) {
        if (k.startsWith(prefix)) yield k;
      }
    }
  };
}

let passed = 0; let failed = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack);
    failed++;
  }
}

async function main() {
  console.log('AccountLimitsService — Block 23');

  await t('normalizeLimits drops NaN + non-numeric fields', () => {
    assert.deepStrictEqual(_normalizeLimits({ maxConcurrentStreams: '50' }), { maxConcurrentStreams: 50 });
    assert.deepStrictEqual(_normalizeLimits({ maxConcurrentStreams: 'oops' }), null);
    assert.deepStrictEqual(_normalizeLimits({ maxConcurrentStreams: '10', maxViewersPerChannel: '200' }), {
      maxConcurrentStreams: 10,
      maxViewersPerChannel: 200,
    });
    assert.strictEqual(_normalizeLimits(null), null);
    assert.strictEqual(_normalizeLimits({}), null);
    // negative is invalid (we treat as unset)
    assert.strictEqual(_normalizeLimits({ maxConcurrentStreams: -5 }), null);
  });

  await t('getLimits returns null when no override stored', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client });
    const limits = await svc.getLimits('acct-a');
    assert.strictEqual(limits, null);
  });

  await t('setLimits + getLimits round-trip', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client });
    const stored = await svc.setLimits('acct-a', { maxConcurrentStreams: 100, maxViewersPerChannel: 5000 });
    assert.deepStrictEqual(stored, { maxConcurrentStreams: 100, maxViewersPerChannel: 5000 });

    // Read it back — should hit Redis once on miss, then cache.
    const got = await svc.getLimits('acct-a');
    assert.deepStrictEqual(got, { maxConcurrentStreams: 100, maxViewersPerChannel: 5000 });
  });

  await t('setLimits with one field preserves the other', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client });
    await svc.setLimits('acct-b', { maxConcurrentStreams: 50, maxViewersPerChannel: 1000 });
    await svc.setLimits('acct-b', { maxViewersPerChannel: 9999 });
    const got = await svc.getLimits('acct-b');
    // hSet merges fields → maxConcurrentStreams should remain 50
    assert.strictEqual(got.maxConcurrentStreams, 50);
    assert.strictEqual(got.maxViewersPerChannel, 9999);
  });

  await t('setLimits rejects when no fields provided', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client });
    await assert.rejects(svc.setLimits('acct-c', {}), /at least one of/);
    await assert.rejects(svc.setLimits('acct-c', { foo: 'bar' }), /at least one of/);
  });

  await t('setLimits requires accountId', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client });
    await assert.rejects(svc.setLimits('', { maxConcurrentStreams: 10 }), /accountId/);
  });

  await t('deleteLimits removes Redis hash + clears cache', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client });
    await svc.setLimits('acct-d', { maxConcurrentStreams: 10 });
    await svc.getLimits('acct-d'); // populate cache
    const beforeStats = client._stats.hGetAll;

    await svc.deleteLimits('acct-d');
    const got = await svc.getLimits('acct-d');
    assert.strictEqual(got, null);
    // Cache was invalidated, so hGetAll should have been called again
    assert.ok(client._stats.hGetAll > beforeStats);
  });

  await t('cache hit avoids Redis on second read', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client, cacheMs: 60000 });
    await svc.setLimits('acct-e', { maxConcurrentStreams: 5 });
    // First read populates cache.
    await svc.getLimits('acct-e');
    const before = client._stats.hGetAll;
    // Second read should NOT call hGetAll.
    await svc.getLimits('acct-e');
    await svc.getLimits('acct-e');
    assert.strictEqual(client._stats.hGetAll, before, 'no extra hGetAll on cache hit');
  });

  await t('cache expiry refetches from Redis', async () => {
    const client = mockClient();
    // 10 ms cache so we can test expiry without sleeps that timeout the runner.
    const svc = new AccountLimitsService({ client, cacheMs: 10 });
    await svc.setLimits('acct-f', { maxConcurrentStreams: 7 });
    await svc.getLimits('acct-f'); // populate
    const before = client._stats.hGetAll;
    await new Promise(r => setTimeout(r, 25));
    await svc.getLimits('acct-f');
    assert.ok(client._stats.hGetAll > before, 'cache TTL expired → refetched');
  });

  await t('listAccounts enumerates via scanIterator', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client });
    await svc.setLimits('a1', { maxConcurrentStreams: 1 });
    await svc.setLimits('a2', { maxConcurrentStreams: 2 });
    await svc.setLimits('a3', { maxConcurrentStreams: 3 });
    const ids = (await svc.listAccounts()).sort();
    assert.deepStrictEqual(ids, ['a1', 'a2', 'a3']);
    assert.ok(client._stats.scanIterator > 0, 'scanIterator preferred');
  });

  await t('listAccounts falls back to KEYS when scanIterator missing', async () => {
    const client = mockClient();
    delete client.scanIterator;
    const svc = new AccountLimitsService({ client });
    await svc.setLimits('k1', { maxConcurrentStreams: 1 });
    await svc.setLimits('k2', { maxViewersPerChannel: 200 });
    const ids = (await svc.listAccounts()).sort();
    assert.deepStrictEqual(ids, ['k1', 'k2']);
    assert.ok(client._stats.keys > 0);
  });

  await t('listAccounts returns [] when no Redis available', async () => {
    const svc = new AccountLimitsService({}); // no client / mesh
    const ids = await svc.listAccounts();
    assert.deepStrictEqual(ids, []);
  });

  await t('getLimits returns null gracefully when no Redis available', async () => {
    const svc = new AccountLimitsService({}); // no client / mesh
    const got = await svc.getLimits('whatever');
    assert.strictEqual(got, null);
  });

  await t('getAll returns map keyed by accountId', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client });
    await svc.setLimits('alpha', { maxConcurrentStreams: 100 });
    await svc.setLimits('beta', { maxViewersPerChannel: 8000 });
    const all = await svc.getAll();
    assert.deepStrictEqual(all.alpha, { maxConcurrentStreams: 100 });
    assert.deepStrictEqual(all.beta, { maxViewersPerChannel: 8000 });
  });

  await t('key prefix matches the documented Redis schema', async () => {
    const client = mockClient();
    const svc = new AccountLimitsService({ client });
    await svc.setLimits('z9', { maxConcurrentStreams: 1 });
    const keys = [...client._store.keys()];
    assert.ok(keys.includes(`${KEY_PREFIX}z9`), `expected ${KEY_PREFIX}z9 in store, got ${JSON.stringify(keys)}`);
  });

  await t('discovery: prefers channelRedis over redisMesh', async () => {
    const channelClient = mockClient();
    const meshClient = mockClient();
    const svc = new AccountLimitsService({
      channelRedis: { client: channelClient, connected: true },
      redisMesh: { client: meshClient, connected: true }
    });
    await svc.setLimits('pref', { maxConcurrentStreams: 11 });
    assert.ok(channelClient._stats.hSet > 0, 'channel redis used');
    assert.strictEqual(meshClient._stats.hSet, 0, 'mesh redis untouched when channel present');
  });

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
