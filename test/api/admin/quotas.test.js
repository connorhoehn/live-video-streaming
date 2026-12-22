'use strict';
/**
 * Unit tests for src/api/admin/quotas.js (Block 23).
 *
 * Validates the admin CRUD surface for per-tenant quota overrides:
 *   - 401 when admin token missing / wrong
 *   - 503 when accountLimits not wired
 *   - GET / lists all configured accounts
 *   - GET /:id returns 404 when no override
 *   - PUT /:id stores + returns merged value
 *   - PUT /:id rejects empty body
 *   - DELETE /:id removes override
 */

const assert = require('assert');
const express = require('express');
const http = require('http');

const quotasAdmin = require('../../../src/api/admin/quotas');

// ── Mock AccountLimitsService ────────────────────────────────────────────────

function makeAccountLimits(initial = {}) {
  const store = new Map(Object.entries(initial));
  return {
    _store: store,
    async getLimits(id) {
      return store.has(id) ? { ...store.get(id) } : null;
    },
    async setLimits(id, limits) {
      const existing = store.get(id) || {};
      const merged = { ...existing };
      if (limits.maxConcurrentStreams !== undefined) merged.maxConcurrentStreams = Number(limits.maxConcurrentStreams);
      if (limits.maxViewersPerChannel !== undefined) merged.maxViewersPerChannel = Number(limits.maxViewersPerChannel);
      if (!Object.keys(merged).length) throw new Error('at least one of maxConcurrentStreams or maxViewersPerChannel');
      store.set(id, merged);
      return { ...merged };
    },
    async deleteLimits(id) {
      store.delete(id);
      return true;
    },
    async listAccounts() {
      return [...store.keys()];
    },
    async getAll() {
      const out = {};
      for (const [id, limits] of store) out[id] = { ...limits };
      return out;
    },
  };
}

// ── HTTP test helper ─────────────────────────────────────────────────────────

function makeApp(deps) {
  const app = express();
  app.use(express.json());
  app.use('/api/admin/quotas', quotasAdmin(deps));
  return app;
}

function req(app, { method, path, body = null, token }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const headers = { 'content-type': 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      const payload = body ? JSON.stringify(body) : null;
      if (payload) headers['content-length'] = Buffer.byteLength(payload);
      else headers['content-length'] = 0;
      const opts = { hostname: '127.0.0.1', port, path, method, headers };
      const r = http.request(opts, (res) => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => {
          server.close();
          let parsed = null;
          try { parsed = data ? JSON.parse(data) : null; } catch { parsed = data; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      r.on('error', reject);
      if (payload) r.write(payload);
      r.end();
    });
  });
}

// ── Test runner ──────────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function t(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
    failed++;
  }
}

async function main() {
  console.log('admin/quotas.js — Block 23 per-tenant quota config API');

  const ADMIN_TOKEN = 'test-admin-secret';
  const originalToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = ADMIN_TOKEN;

  try {
    await t('GET /api/admin/quotas requires admin token (401)', async () => {
      const res = await req(makeApp({ accountLimits: makeAccountLimits() }),
        { method: 'GET', path: '/api/admin/quotas' });
      assert.strictEqual(res.status, 401);
    });

    await t('GET / rejects wrong bearer token (401)', async () => {
      const res = await req(makeApp({ accountLimits: makeAccountLimits() }),
        { method: 'GET', path: '/api/admin/quotas', token: 'nope' });
      assert.strictEqual(res.status, 401);
    });

    await t('GET / returns 503 when accountLimits not wired', async () => {
      const res = await req(makeApp({}),
        { method: 'GET', path: '/api/admin/quotas', token: ADMIN_TOKEN });
      assert.strictEqual(res.status, 503);
      assert.match(res.body.error, /not wired/);
    });

    await t('GET / lists all configured accounts', async () => {
      const svc = makeAccountLimits({
        alpha: { maxConcurrentStreams: 100, maxViewersPerChannel: 5000 },
        beta:  { maxConcurrentStreams: 10 },
      });
      const res = await req(makeApp({ accountLimits: svc }),
        { method: 'GET', path: '/api/admin/quotas', token: ADMIN_TOKEN });
      assert.strictEqual(res.status, 200);
      assert.ok(Array.isArray(res.body.accounts));
      const sorted = res.body.accounts.slice().sort((a, b) => a.accountId.localeCompare(b.accountId));
      assert.strictEqual(sorted.length, 2);
      assert.strictEqual(sorted[0].accountId, 'alpha');
      assert.strictEqual(sorted[0].maxConcurrentStreams, 100);
      assert.strictEqual(sorted[0].maxViewersPerChannel, 5000);
      assert.strictEqual(sorted[1].accountId, 'beta');
      assert.strictEqual(sorted[1].maxConcurrentStreams, 10);
    });

    await t('GET /:accountId returns 404 when no override', async () => {
      const res = await req(makeApp({ accountLimits: makeAccountLimits() }),
        { method: 'GET', path: '/api/admin/quotas/unknown', token: ADMIN_TOKEN });
      assert.strictEqual(res.status, 404);
    });

    await t('GET /:accountId returns 200 with limits when configured', async () => {
      const svc = makeAccountLimits({ alpha: { maxConcurrentStreams: 42 } });
      const res = await req(makeApp({ accountLimits: svc }),
        { method: 'GET', path: '/api/admin/quotas/alpha', token: ADMIN_TOKEN });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.accountId, 'alpha');
      assert.strictEqual(res.body.maxConcurrentStreams, 42);
    });

    await t('PUT /:accountId stores both fields', async () => {
      const svc = makeAccountLimits();
      const res = await req(makeApp({ accountLimits: svc }),
        { method: 'PUT', path: '/api/admin/quotas/alpha', token: ADMIN_TOKEN,
          body: { maxConcurrentStreams: 100, maxViewersPerChannel: 5000 } });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.accountId, 'alpha');
      assert.strictEqual(res.body.maxConcurrentStreams, 100);
      assert.strictEqual(res.body.maxViewersPerChannel, 5000);
      // Verify the mock stored it
      assert.ok(svc._store.has('alpha'));
    });

    await t('PUT /:accountId accepts partial body (one field)', async () => {
      const svc = makeAccountLimits();
      const res = await req(makeApp({ accountLimits: svc }),
        { method: 'PUT', path: '/api/admin/quotas/gamma', token: ADMIN_TOKEN,
          body: { maxConcurrentStreams: 25 } });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.maxConcurrentStreams, 25);
      assert.strictEqual(res.body.maxViewersPerChannel, undefined);
    });

    await t('PUT /:accountId rejects empty body (400)', async () => {
      const res = await req(makeApp({ accountLimits: makeAccountLimits() }),
        { method: 'PUT', path: '/api/admin/quotas/empty', token: ADMIN_TOKEN, body: {} });
      assert.strictEqual(res.status, 400);
    });

    await t('PUT /:accountId rejects body with only unknown fields (400)', async () => {
      const res = await req(makeApp({ accountLimits: makeAccountLimits() }),
        { method: 'PUT', path: '/api/admin/quotas/whatever', token: ADMIN_TOKEN,
          body: { ohNo: 99 } });
      assert.strictEqual(res.status, 400);
    });

    await t('DELETE /:accountId removes override', async () => {
      const svc = makeAccountLimits({ alpha: { maxConcurrentStreams: 100 } });
      const res = await req(makeApp({ accountLimits: svc }),
        { method: 'DELETE', path: '/api/admin/quotas/alpha', token: ADMIN_TOKEN });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.deleted, true);
      assert.strictEqual(svc._store.has('alpha'), false);
    });

    await t('PUT /:accountId requires admin token', async () => {
      const res = await req(makeApp({ accountLimits: makeAccountLimits() }),
        { method: 'PUT', path: '/api/admin/quotas/alpha',
          body: { maxConcurrentStreams: 100 } });
      assert.strictEqual(res.status, 401);
    });

    await t('POST /:accountId/reset drains the stream counter and the stream slots', async () => {
      const QuotaEnforcer = require('../../../src/services/quotaEnforcer');
      const { fakeQuotaRedis } = require('../../helpers/fake-quota-redis');
      const redisMesh = fakeQuotaRedis();
      redisMesh.client.scanIterator = async function* scan({ MATCH }) {
        for (const k of await redisMesh.client.keys(MATCH)) yield k;
      };
      const enforcer = new QuotaEnforcer({ redisMesh });
      try {
        await enforcer.incrementStreams('alpha');
        await enforcer.incrementStreams('alpha', { slot: 'arn:x|host', owner: 'transport-1' });
        assert.strictEqual((await enforcer.getUsage('alpha')).streams.current, 2);
        const res = await req(makeApp({ redisMesh }),
          { method: 'POST', path: '/api/admin/quotas/alpha/reset', token: ADMIN_TOKEN });
        assert.strictEqual(res.status, 200);
        assert.strictEqual((await enforcer.getUsage('alpha')).streams.current, 0);
      } finally {
        enforcer.stop();
      }
    });

    await t('POST /:accountId/reset drains both kinds of viewer key; live viewers count again', async () => {
      const QuotaEnforcer = require('../../../src/services/quotaEnforcer');
      const { fakeQuotaRedis } = require('../../helpers/fake-quota-redis');
      const redisMesh = fakeQuotaRedis();
      // node-redis v5 yields batches of keys, not single keys.
      redisMesh.client.scanIterator = async function* scan({ MATCH }) {
        yield await redisMesh.client.keys(MATCH);
      };
      const enforcer = new QuotaEnforcer({ redisMesh });
      const perChannel = async () => (await enforcer.getUsage('alpha')).viewers.perChannel['arn:x'];
      try {
        await redisMesh.client.set('quota:viewers:arn:x', '7'); // leaked by an older server
        await enforcer.tryIncrementViewers('arn:x', 50, { viewer: 'transport-1' });
        assert.strictEqual(await perChannel(), 8);
        const res = await req(makeApp({ redisMesh }),
          { method: 'POST', path: '/api/admin/quotas/alpha/reset', token: ADMIN_TOKEN });
        assert.strictEqual(res.status, 200);
        assert.strictEqual(await perChannel(), undefined);
        await enforcer._refreshHeldViewers();
        assert.strictEqual(await perChannel(), 1, 'the connected viewer, without the leak');
      } finally {
        enforcer.stop();
      }
    });

    await t('DELETE /:accountId requires admin token', async () => {
      const res = await req(makeApp({ accountLimits: makeAccountLimits() }),
        { method: 'DELETE', path: '/api/admin/quotas/alpha' });
      assert.strictEqual(res.status, 401);
    });
  } finally {
    if (originalToken !== undefined) process.env.ADMIN_TOKEN = originalToken;
    else delete process.env.ADMIN_TOKEN;
  }

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
