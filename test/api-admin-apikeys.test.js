'use strict';

/**
 * Tests for API key issuance and admin endpoints:
 *   - src/auth/apiKeys.js  (createApiKey, revokeApiKey, listApiKeys, resolveApiKey)
 *   - src/api/admin/apiKeys.js  (POST / GET / DELETE HTTP layer)
 */

const assert = require('assert');
const http = require('http');
const express = require('express');
const { createApiKey, revokeApiKey, listApiKeys, resolveApiKey } = require('../src/auth/apiKeys');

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
  const hashes = new Map();
  const sets = new Map();
  return {
    hSet: async (key, fields) => {
      let m = hashes.get(key);
      if (!m) { m = {}; hashes.set(key, m); }
      Object.assign(m, fields);
    },
    hGetAll: async (key) => ({ ...(hashes.get(key) || {}) }),
    del: async (key) => { hashes.delete(key); },
    sAdd: async (key, val) => {
      if (!sets.has(key)) sets.set(key, new Set());
      sets.get(key).add(val);
    },
    sRem: async (key, val) => { const s = sets.get(key); if (s) s.delete(val); },
    sMembers: async (key) => [...(sets.get(key) || new Set())],
  };
}

function makeDeps(redis) {
  return { redisMesh: { client: redis, connected: true } };
}

function appFetch(app, method, path, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const bodyStr = body !== undefined ? JSON.stringify(body) : null;
      const reqHeaders = {
        'Content-Type': 'application/json',
        ...(bodyStr ? { 'Content-Length': String(Buffer.byteLength(bodyStr)) } : {}),
        ...headers,
      };
      const req = http.request({ hostname: '127.0.0.1', port, path, method, headers: reqHeaders }, res => {
        let data = '';
        res.on('data', d => { data += d; });
        res.on('end', () => {
          server.close();
          try { resolve({ status: res.statusCode, body: JSON.parse(data) }); }
          catch { resolve({ status: res.statusCode, body: data }); }
        });
      });
      req.on('error', err => { server.close(); reject(err); });
      if (bodyStr) req.write(bodyStr);
      req.end();
    });
  });
}

function adminHeader() { return { Authorization: 'Bearer admin' }; }

async function main() {
  const results = [];

  // ---- auth/apiKeys unit tests ----
  results.push(await run('createApiKey: returns keyId and raw key with lvs_pk_ prefix', async () => {
    const redis = mockRedis();
    const result = await createApiKey(redis, { name: 'test', scopes: ['read'] });
    assert.ok(result.keyId.startsWith('ak_'), `keyId format: ${result.keyId}`);
    assert.ok(result.key.startsWith('lvs_pk_'), `key prefix: ${result.key}`);
    assert.strictEqual(result.name, 'test');
    assert.deepStrictEqual(result.scopes, ['read']);
    assert.ok(result.createdAt);
  }));

  results.push(await run('createApiKey: stores hash not plaintext secret', async () => {
    const redis = mockRedis();
    const result = await createApiKey(redis, { name: 'k2', scopes: [] });
    const stored = await redis.hGetAll(`apikey:${result.keyId}`);
    assert.ok(stored.hash, 'hash stored');
    assert.ok(!stored.key, 'raw key NOT stored');
    assert.notStrictEqual(stored.hash, result.key);
  }));

  results.push(await run('revokeApiKey: returns false for unknown keyId', async () => {
    const redis = mockRedis();
    const ok = await revokeApiKey(redis, 'ak_notexist');
    assert.strictEqual(ok, false);
  }));

  results.push(await run('revokeApiKey: returns true and removes key', async () => {
    const redis = mockRedis();
    const { keyId } = await createApiKey(redis, { name: 'bye', scopes: [] });
    const ok = await revokeApiKey(redis, keyId);
    assert.strictEqual(ok, true);
    const members = await redis.sMembers('apikeys');
    assert.ok(!members.includes(keyId), 'removed from set');
  }));

  results.push(await run('listApiKeys: returns empty array when no keys', async () => {
    const redis = mockRedis();
    const keys = await listApiKeys(redis);
    assert.deepStrictEqual(keys, []);
  }));

  results.push(await run('listApiKeys: returns key metadata without secret', async () => {
    const redis = mockRedis();
    await createApiKey(redis, { name: 'visible', scopes: ['admin'] });
    const keys = await listApiKeys(redis);
    assert.strictEqual(keys.length, 1);
    assert.strictEqual(keys[0].name, 'visible');
    assert.deepStrictEqual(keys[0].scopes, ['admin']);
    assert.ok(keys[0].keyId);
    assert.ok(!keys[0].key, 'secret not in list response');
    assert.ok(!keys[0].hash, 'hash not in list response');
  }));

  results.push(await run('resolveApiKey: returns null for non-prefixed token', async () => {
    const redis = mockRedis();
    const result = await resolveApiKey(redis, 'plaintoken');
    assert.strictEqual(result, null);
  }));

  results.push(await run('resolveApiKey: returns null for unknown prefixed token', async () => {
    const redis = mockRedis();
    const result = await resolveApiKey(redis, 'lvs_pk_' + 'a'.repeat(64));
    assert.strictEqual(result, null);
  }));

  results.push(await run('resolveApiKey: returns {keyId, scopes} for valid token', async () => {
    const redis = mockRedis();
    const { key, keyId } = await createApiKey(redis, { name: 'auth', scopes: ['write'] });
    const result = await resolveApiKey(redis, key);
    assert.ok(result, 'should resolve');
    assert.strictEqual(result.keyId, keyId);
    assert.deepStrictEqual(result.scopes, ['write']);
  }));

  results.push(await run('resolveApiKey: returns null after revocation', async () => {
    const redis = mockRedis();
    const { key, keyId } = await createApiKey(redis, { name: 'tmp', scopes: [] });
    await revokeApiKey(redis, keyId);
    const result = await resolveApiKey(redis, key);
    assert.strictEqual(result, null);
  }));

  // ---- HTTP layer tests ----
  results.push(await run('HTTP POST /admin/api-keys: 401 for non-admin', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/admin/api-keys', require('../src/api/admin/apiKeys')(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/admin/api-keys',
      { body: { name: 'k' }, headers: { Authorization: 'Bearer notadmin' } });
    assert.strictEqual(r.status, 401);
  }));

  results.push(await run('HTTP POST /admin/api-keys: 400 for missing name', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/admin/api-keys', require('../src/api/admin/apiKeys')(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/admin/api-keys',
      { body: {}, headers: adminHeader() });
    assert.strictEqual(r.status, 400);
  }));

  results.push(await run('HTTP POST /admin/api-keys: 201 creates key', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/admin/api-keys', require('../src/api/admin/apiKeys')(makeDeps(redis)));
    const r = await appFetch(app, 'POST', '/admin/api-keys',
      { body: { name: 'mykey', scopes: ['read'] }, headers: adminHeader() });
    assert.strictEqual(r.status, 201);
    assert.ok(r.body.keyId);
    assert.ok(r.body.key.startsWith('lvs_pk_'));
  }));

  results.push(await run('HTTP GET /admin/api-keys: lists created keys', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/admin/api-keys', require('../src/api/admin/apiKeys')(makeDeps(redis)));
    await appFetch(app, 'POST', '/admin/api-keys',
      { body: { name: 'listed' }, headers: adminHeader() });
    const r = await appFetch(app, 'GET', '/admin/api-keys', { headers: adminHeader() });
    assert.strictEqual(r.status, 200);
    assert.ok(Array.isArray(r.body));
    assert.ok(r.body.some(k => k.name === 'listed'));
  }));

  results.push(await run('HTTP DELETE /admin/api-keys/:keyId: 404 for unknown', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/admin/api-keys', require('../src/api/admin/apiKeys')(makeDeps(redis)));
    const r = await appFetch(app, 'DELETE', '/admin/api-keys/ak_notexist',
      { headers: adminHeader() });
    assert.strictEqual(r.status, 404);
  }));

  results.push(await run('HTTP DELETE /admin/api-keys/:keyId: 204 for valid keyId', async () => {
    const redis = mockRedis();
    const app = express();
    app.use('/admin/api-keys', require('../src/api/admin/apiKeys')(makeDeps(redis)));
    const created = await appFetch(app, 'POST', '/admin/api-keys',
      { body: { name: 'tobedeleted' }, headers: adminHeader() });
    const r = await appFetch(app, 'DELETE', `/admin/api-keys/${created.body.keyId}`,
      { headers: adminHeader() });
    assert.strictEqual(r.status, 204);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
