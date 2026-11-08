'use strict';
/**
 * INSECURE_DEV_MODE gates at the /api router: LVS_AUTH_BYPASS refuses to start
 * without the flag, /api/metrics needs a token unless the flag is on, and
 * /api/health reports the mode. The router module keeps one module-level
 * Router, so each case loads a fresh copy.
 *
 * Run: node --test test/api/insecure-dev-mode.test.js
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');

const KEYS = ['INSECURE_DEV_MODE', 'LVS_AUTH_BYPASS', 'NODE_ENV', 'ADMIN_TOKEN', 'OPS_TOKEN'];
const ADMIN = 'insecure-dev-admin-token';
let saved;

function freshRouter(deps = {}) {
  for (const k of Object.keys(require.cache)) {
    if (k.endsWith('/src/handlers/api/index.js')) delete require.cache[k];
  }
  return require('../../src/handlers/api/index')({
    channelStore: { get: async () => null, resolveByKey: async () => null },
    ...deps,
  });
}

async function withServer(router, fn) {
  const app = express();
  app.use('/api', router);
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  const get = (path, headers = {}) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }));
    }).on('error', reject);
  });
  try { await fn(get); } finally { await new Promise((r) => server.close(r)); }
}

describe('/api router and INSECURE_DEV_MODE', () => {
  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    process.env.NODE_ENV = 'development';
    process.env.ADMIN_TOKEN = ADMIN;
  });
  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k];
    }
  });

  it('refuses to start with LVS_AUTH_BYPASS=true and no INSECURE_DEV_MODE', () => {
    process.env.LVS_AUTH_BYPASS = 'true';
    assert.throws(() => freshRouter(), /LVS_AUTH_BYPASS=true requires INSECURE_DEV_MODE=true/);
  });

  it('refuses to start with the bypass in production even with the flag', () => {
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.INSECURE_DEV_MODE = 'true';
    process.env.NODE_ENV = 'production';
    assert.throws(() => freshRouter(), /not allowed in production/);
  });

  it('starts with the bypass and the flag', () => {
    process.env.LVS_AUTH_BYPASS = 'true';
    process.env.INSECURE_DEV_MODE = 'true';
    assert.doesNotThrow(() => freshRouter());
  });

  it('starts with neither set', () => {
    assert.doesNotThrow(() => freshRouter());
  });

  it('/api/metrics is 401 without a token and 200 with the admin token', async () => {
    await withServer(freshRouter(), async (get) => {
      assert.equal((await get('/api/metrics')).status, 401);
      assert.equal((await get('/api/metrics', { Authorization: 'Bearer wrong' })).status, 401);
      assert.equal((await get('/api/metrics', { Authorization: `Bearer ${ADMIN}` })).status, 200);
    });
  });

  it('/api/metrics is open under INSECURE_DEV_MODE', async () => {
    process.env.INSECURE_DEV_MODE = 'true';
    await withServer(freshRouter(), async (get) => {
      assert.equal((await get('/api/metrics')).status, 200);
    });
  });

  it('/api/health reports insecureDevMode', async () => {
    await withServer(freshRouter(), async (get) => {
      assert.equal(JSON.parse((await get('/api/health')).text).insecureDevMode, false);
    });
    process.env.INSECURE_DEV_MODE = 'true';
    await withServer(freshRouter(), async (get) => {
      assert.equal(JSON.parse((await get('/api/health')).text).insecureDevMode, true);
    });
  });
});
