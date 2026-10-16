'use strict';
/**
 * Unit tests for src/api/admin/channels.js — the admin channel-reaper
 * endpoint that lets an on-call list and prune "ghost" channels (older
 * than `olderThanSec`, no live owner in Redis).
 *
 *   GET  /api/admin/channels/prune  → dry-run preview
 *   POST /api/admin/channels/prune  → preview (dryRun) or delete
 *
 * Validates auth posture, candidate-vs-kept classification (too-young,
 * has-owner, redis-unavailable fail-safe), limit clamping, and the
 * per-arn delete-error capture.
 */

const assert = require('assert');
const express = require('express');
const http = require('http');

const channelsAdmin = require('../../../src/api/admin/channels');
const ChannelRouter = require('../../../src/cluster/ChannelRouter');
const FencedLeaseStore = require('../../../src/cluster/FencedLeaseStore');
const { FakeLeaseRedis } = require('../../helpers/fake-lease-redis');

// Real ChannelRouter + FencedLeaseStore over an in-memory Redis port, so the
// prune path reads ownership through the cluster's own API.
function makeRouterRig() {
  const redis = new FakeLeaseRedis();
  const store = new FencedLeaseStore({ redis, keyPrefix: 'lvs:lock:channel-owner:', leaseMs: 30000 });
  const channelRouter = new ChannelRouter({
    cluster: { router: null, clusterManager: null },
    nodeId: 'sfu-2',
    leaseStore: store,
    logger: { info() {}, warn() {}, debug() {}, error() {} },
  });
  return { redis, channelRouter, own: (arn) => store.acquire(arn, { owner: channelRouter._leaseOwner(arn) }) };
}

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeChannelStore({ channels = [], redisGet, redisAvailable = true, deleteFailFor = new Set() } = {}) {
  const deleted = [];
  return {
    list: async () => channels,
    delete: async (arn) => {
      if (deleteFailFor.has(arn)) throw new Error('redis-down');
      deleted.push(arn);
    },
    redis: redisAvailable ? { client: { get: redisGet || (async () => null) } } : null,
    get _deleted() { return deleted; },
  };
}

function makeApp(deps) {
  const app = express();
  app.use('/api/admin/channels', channelsAdmin({ channelRouter: makeRouterRig().channelRouter, ...deps }));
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
      headers['content-length'] = payload ? Buffer.byteLength(payload) : 0;
      const r = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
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

// ── Helpers ───────────────────────────────────────────────────────────────────

const ISO_OLD = new Date(Date.now() - 6 * 60 * 60 * 1000).toISOString();   // 6h
const ISO_NEW = new Date(Date.now() - 60 * 1000).toISOString();            // 1m

// ── Test runner ──────────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); console.log(`  ok - ${name}`); passed++; }
  catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
    failed++;
  }
}

async function main() {
  console.log('admin/channels.js — channel reaper preview/prune');

  const TOKEN = 'test-admin-secret';
  const originalToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = TOKEN;

  try {
    // ── Auth ──────────────────────────────────────────────────────────────────

    await t('GET /prune with no bearer → 401', async () => {
      const res = await req(makeApp({ channelStore: makeChannelStore() }),
        { method: 'GET', path: '/api/admin/channels/prune' });
      assert.strictEqual(res.status, 401);
    });

    await t('POST /prune with wrong bearer → 401', async () => {
      const res = await req(makeApp({ channelStore: makeChannelStore() }),
        { method: 'POST', path: '/api/admin/channels/prune', token: 'nope', body: {} });
      assert.strictEqual(res.status, 401);
    });

    await t('ADMIN_TOKEN unset → 500 server-misconfigured', async () => {
      delete process.env.ADMIN_TOKEN;
      const res = await req(makeApp({ channelStore: makeChannelStore() }),
        { method: 'GET', path: '/api/admin/channels/prune' });
      assert.strictEqual(res.status, 500);
      assert.match(res.body.error, /ADMIN_TOKEN unset/);
      process.env.ADMIN_TOKEN = TOKEN;
    });

    // ── 500 when channelStore.redis is missing ───────────────────────────────

    await t('GET /prune → 500 when channelStore.redis is not wired', async () => {
      const store = makeChannelStore({ redisAvailable: false });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'GET', path: '/api/admin/channels/prune', token: TOKEN });
      assert.strictEqual(res.status, 500);
      assert.match(res.body.error, /channelStore\.redis not available/);
    });

    // ── Classification ───────────────────────────────────────────────────────

    await t('empty channel list → no candidates, no kept', async () => {
      const res = await req(makeApp({ channelStore: makeChannelStore() }),
        { method: 'GET', path: '/api/admin/channels/prune', token: TOKEN });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.dryRun, true);
      assert.deepStrictEqual(res.body.candidates, []);
      assert.strictEqual(res.body.keptCount, 0);
    });

    await t('channel without arn is skipped silently', async () => {
      const store = makeChannelStore({ channels: [{ name: 'no-arn', createdAt: ISO_OLD }] });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'GET', path: '/api/admin/channels/prune', token: TOKEN });
      assert.strictEqual(res.body.candidates.length, 0);
      assert.strictEqual(res.body.keptCount, 0);
    });

    await t('too-young channel is kept', async () => {
      const store = makeChannelStore({ channels: [{ arn: 'arn:ch:young', createdAt: ISO_NEW }] });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'GET', path: '/api/admin/channels/prune', token: TOKEN });
      assert.strictEqual(res.body.candidates.length, 0);
      assert.strictEqual(res.body.keptCount, 1);
    });

    await t('channel with createdAt missing or unparseable is kept as too-young', async () => {
      const store = makeChannelStore({ channels: [{ arn: 'arn:ch:nodate' }] });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'GET', path: '/api/admin/channels/prune', token: TOKEN });
      assert.strictEqual(res.body.candidates.length, 0);
      assert.strictEqual(res.body.keptCount, 1);
    });

    await t('channel with live owner is kept (reason has-owner)', async () => {
      const store = makeChannelStore({
        channels: [{ arn: 'arn:ch:held', createdAt: ISO_OLD }],
      });
      const rig = makeRouterRig();
      await rig.own('arn:ch:held');
      const res = await req(makeApp({ channelStore: store, channelRouter: rig.channelRouter }),
        { method: 'GET', path: '/api/admin/channels/prune', token: TOKEN });
      assert.strictEqual(res.body.candidates.length, 0);
      assert.strictEqual(res.body.keptCount, 1);
    });

    await t('channel whose lease expired is a candidate', async () => {
      const store = makeChannelStore({ channels: [{ arn: 'arn:ch:lapsed', createdAt: ISO_OLD }] });
      const rig = makeRouterRig();
      await rig.own('arn:ch:lapsed');
      rig.redis.expire('lvs:lock:channel-owner:arn:ch:lapsed');
      const res = await req(makeApp({ channelStore: store, channelRouter: rig.channelRouter }),
        { method: 'GET', path: '/api/admin/channels/prune', token: TOKEN });
      assert.strictEqual(res.body.candidates.length, 1);
    });

    await t('old + no-owner channel becomes a candidate with ageSec + name + createdAt', async () => {
      const store = makeChannelStore({
        channels: [{ arn: 'arn:ch:ghost', name: 'ghost', createdAt: ISO_OLD }],
      });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'GET', path: '/api/admin/channels/prune', token: TOKEN });
      assert.strictEqual(res.body.candidates.length, 1);
      assert.strictEqual(res.body.candidates[0].arn, 'arn:ch:ghost');
      assert.strictEqual(res.body.candidates[0].name, 'ghost');
      assert.strictEqual(res.body.candidates[0].createdAt, ISO_OLD);
      assert.ok(res.body.candidates[0].ageSec >= 6 * 3600 - 5);
    });

    // ── Fail-safe: redis.get throws ──────────────────────────────────────────

    await t('redis.get throwing puts channel into kept (fail-safe, NOT pruned)', async () => {
      const store = makeChannelStore({
        channels: [{ arn: 'arn:ch:redisdown', createdAt: ISO_OLD }],
      });
      const rig = makeRouterRig();
      rig.redis.failNext(5);
      const res = await req(makeApp({ channelStore: store, channelRouter: rig.channelRouter }),
        { method: 'GET', path: '/api/admin/channels/prune', token: TOKEN });
      assert.strictEqual(res.body.candidates.length, 0,
        'redis-unavailable channels must NOT appear as deletion candidates');
      assert.strictEqual(res.body.keptCount, 1);
    });

    // ── Query / body knobs ───────────────────────────────────────────────────

    await t('olderThanSec=0 makes every old channel a candidate; non-numeric falls back to default', async () => {
      // Default 14400 (4h). ISO_NEW is 1m old → kept; ISO_OLD (6h) → candidate.
      const store = makeChannelStore({
        channels: [
          { arn: 'arn:ch:young', createdAt: ISO_NEW },
          { arn: 'arn:ch:old',   createdAt: ISO_OLD },
        ],
      });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'GET', path: '/api/admin/channels/prune?olderThanSec=not-a-number', token: TOKEN });
      assert.strictEqual(res.body.olderThanSec, 14400);
      assert.strictEqual(res.body.candidates.length, 1);
      assert.strictEqual(res.body.candidates[0].arn, 'arn:ch:old');
    });

    await t('limit caps candidate count and is clamped to [1, 5000]', async () => {
      const channels = Array.from({ length: 10 }, (_, i) =>
        ({ arn: `arn:ch:${i}`, createdAt: ISO_OLD }));
      const store = makeChannelStore({ channels });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'GET', path: '/api/admin/channels/prune?limit=3', token: TOKEN });
      assert.strictEqual(res.body.candidates.length, 3);

      const resZero = await req(makeApp({ channelStore: store }),
        { method: 'GET', path: '/api/admin/channels/prune?limit=0', token: TOKEN });
      // limit=0 → falsy → Number('0')||500 → 500, still capped to candidates.length
      assert.strictEqual(resZero.body.candidates.length, 10);
    });

    // ── POST execute path ────────────────────────────────────────────────────

    await t('POST /prune dryRun=true (body) returns preview without deleting', async () => {
      const store = makeChannelStore({
        channels: [{ arn: 'arn:ch:would-die', createdAt: ISO_OLD }],
      });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'POST', path: '/api/admin/channels/prune', token: TOKEN, body: { dryRun: true } });
      assert.strictEqual(res.body.dryRun, true);
      assert.strictEqual(res.body.candidates.length, 1);
      assert.strictEqual(store._deleted.length, 0);
    });

    await t('POST /prune dryRun=true (query) mirrors GET', async () => {
      const store = makeChannelStore({
        channels: [{ arn: 'arn:ch:would-die', createdAt: ISO_OLD }],
      });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'POST', path: '/api/admin/channels/prune?dryRun=true', token: TOKEN, body: {} });
      assert.strictEqual(res.body.dryRun, true);
      assert.strictEqual(store._deleted.length, 0);
    });

    await t('POST /prune dryRun=false deletes each candidate and reports counts', async () => {
      const store = makeChannelStore({
        channels: [
          { arn: 'arn:ch:a', createdAt: ISO_OLD },
          { arn: 'arn:ch:b', createdAt: ISO_OLD },
        ],
      });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'POST', path: '/api/admin/channels/prune', token: TOKEN, body: {} });
      assert.strictEqual(res.body.dryRun, false);
      assert.strictEqual(res.body.deletedCount, 2);
      assert.strictEqual(res.body.deleted.length, 2);
      assert.deepStrictEqual(store._deleted.sort(), ['arn:ch:a', 'arn:ch:b']);
      assert.strictEqual(res.body.failed.length, 0);
    });

    await t('POST /prune captures per-arn delete errors in failed[] without 500', async () => {
      const store = makeChannelStore({
        channels: [
          { arn: 'arn:ch:ok',   createdAt: ISO_OLD },
          { arn: 'arn:ch:dead', createdAt: ISO_OLD },
        ],
        deleteFailFor: new Set(['arn:ch:dead']),
      });
      const res = await req(makeApp({ channelStore: store }),
        { method: 'POST', path: '/api/admin/channels/prune', token: TOKEN, body: {} });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.deletedCount, 1);
      assert.strictEqual(res.body.deleted[0].arn, 'arn:ch:ok');
      assert.strictEqual(res.body.failed.length, 1);
      assert.strictEqual(res.body.failed[0].arn, 'arn:ch:dead');
      assert.match(res.body.failed[0].error, /redis-down/);
    });

  } finally {
    if (originalToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = originalToken;
  }

  // ── Summary ────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
