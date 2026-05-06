'use strict';

/**
 * Unit tests for three small zero-coverage route handlers:
 *
 * src/api/admin/auditLog.js
 *   - 403 when admin token is absent or wrong
 *   - 503 when redisMesh has no client
 *   - returns query results on success
 *   - passes query params (actorId, sessionId, actionType, cursor, limit) to query()
 *   - 500 on unexpected error
 *
 * src/api/admin/pool.js
 *   - 401 when admin token is absent or wrong
 *   - 503 when poolService is unavailable
 *   - uses poolReplenishWorker.run() when worker is present
 *   - falls back to poolService.allDepths() when no worker
 *   - 500 on unexpected error
 *
 * src/api/sessions/analytics.js
 *   - 503 when sessionStore is unavailable
 *   - 404 when session is not found
 *   - 403 when caller is not owner and not admin
 *   - 503 when redis is unavailable
 *   - returns summary when admin token is used
 *   - returns summary when userId matches session.ownerId
 *   - 500 on unexpected error
 */

const assert = require('assert');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function makeRes() {
  const res = { _status: 200, _body: null };
  res.status = (code) => { res._status = code; return res; };
  res.json   = (body)  => { res._body = body; return res; };
  return res;
}

function makeReq({ auth = '', query = {}, params = {} } = {}) {
  return { headers: { authorization: auth }, query, params };
}

// ============================================================
// src/api/admin/auditLog.js
// ============================================================

const auditLogHandler = require('../src/api/admin/auditLog');

function makeAuditDeps(queryResult = { entries: [], nextCursor: null }, { noRedis = false } = {}) {
  const redis = noRedis ? null : {
    xRevRange: async () => [],
  };
  const redisMesh = { client: redis };
  const deps = { redisMesh };
  // Inject a mock auditLog.query into require.cache so the handler uses it
  deps._queryResult = queryResult;
  return deps;
}

// We need to mock the auditLog service that the handler requires at load time.
// Inject via require.cache before requiring the handler.
function makeAuditHandler(queryResult, opts = {}) {
  const auditLogPath = require.resolve('../src/services/auditLog');
  const handlerPath  = require.resolve('../src/api/admin/auditLog');
  delete require.cache[auditLogPath];
  delete require.cache[handlerPath];

  require.cache[auditLogPath] = {
    id: auditLogPath, filename: auditLogPath, loaded: true,
    exports: {
      query:      async (_redis, params) => { return { ...queryResult, _params: params }; },
      STREAM_KEY: 'audit-log',
    },
  };

  const handler = require('../src/api/admin/auditLog');
  delete require.cache[auditLogPath];
  delete require.cache[handlerPath];
  return handler;
}

async function runAuditTests(results) {
  const fakeResult = { entries: [{ id: '1-1', actorId: 'u-1', actionType: 'kick' }], nextCursor: null };

  results.push(await run('auditLog: 403 when no Authorization header', async () => {
    const handler = makeAuditHandler(fakeResult);
    const deps = { redisMesh: { client: {} } };
    const req = makeReq({ auth: '' });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 403);
  }));

  results.push(await run('auditLog: 403 when wrong admin token', async () => {
    const handler = makeAuditHandler(fakeResult);
    const deps = { redisMesh: { client: {} } };
    const req = makeReq({ auth: 'Bearer wrong-token' });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 403);
  }));

  results.push(await run('auditLog: 503 when redisMesh has no client', async () => {
    const handler = makeAuditHandler(fakeResult);
    const deps = { redisMesh: { client: null } };
    const req = makeReq({ auth: 'Bearer admin' });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('auditLog: 503 when redisMesh is null', async () => {
    const handler = makeAuditHandler(fakeResult);
    const deps = { redisMesh: null };
    const req = makeReq({ auth: 'Bearer admin' });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('auditLog: returns query results on success', async () => {
    const handler = makeAuditHandler(fakeResult);
    const deps = { redisMesh: { client: {} } };
    const req = makeReq({ auth: 'Bearer admin' });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.ok(Array.isArray(res._body.entries));
  }));

  results.push(await run('auditLog: passes query params to query()', async () => {
    const handler = makeAuditHandler(fakeResult);
    const deps = { redisMesh: { client: {} } };
    const req = makeReq({ auth: 'Bearer admin', query: { actorId: 'u-X', limit: '5' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._body._params.actorId, 'u-X');
    assert.strictEqual(res._body._params.limit, '5');
  }));

  results.push(await run('auditLog: 500 on unexpected error', async () => {
    const auditLogPath = require.resolve('../src/services/auditLog');
    const handlerPath  = require.resolve('../src/api/admin/auditLog');
    delete require.cache[auditLogPath];
    delete require.cache[handlerPath];
    require.cache[auditLogPath] = {
      id: auditLogPath, filename: auditLogPath, loaded: true,
      exports: { query: async () => { throw new Error('boom'); }, STREAM_KEY: 'audit-log' },
    };
    const handler = require('../src/api/admin/auditLog');
    delete require.cache[auditLogPath];
    delete require.cache[handlerPath];

    const deps = { redisMesh: { client: {} } };
    const req = makeReq({ auth: 'Bearer admin' });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));
}

// ============================================================
// src/api/admin/pool.js
// ============================================================

const poolAdminHandler = require('../src/api/admin/pool');

async function runPoolTests(results) {
  results.push(await run('pool admin: 401 when no Authorization header', async () => {
    const deps = { poolService: {}, poolReplenishWorker: null };
    const req = makeReq({ auth: '' });
    const res = makeRes();
    await poolAdminHandler(deps)(req, res);
    assert.strictEqual(res._status, 401);
  }));

  results.push(await run('pool admin: 401 when wrong admin token', async () => {
    const deps = { poolService: {}, poolReplenishWorker: null };
    const req = makeReq({ auth: 'Bearer wrong' });
    const res = makeRes();
    await poolAdminHandler(deps)(req, res);
    assert.strictEqual(res._status, 401);
  }));

  results.push(await run('pool admin: 503 when poolService is null', async () => {
    const deps = { poolService: null, poolReplenishWorker: null };
    const req = makeReq({ auth: 'Bearer admin' });
    const res = makeRes();
    await poolAdminHandler(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('pool admin: uses poolReplenishWorker.run() when worker present', async () => {
    const worker = { run: async () => ({ depths: { CHANNEL: 2 } }) };
    const deps = { poolService: { allDepths: async () => ({}) }, poolReplenishWorker: worker };
    const req = makeReq({ auth: 'Bearer admin' });
    const res = makeRes();
    await poolAdminHandler(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.ok(res._body.ok);
    assert.deepStrictEqual(res._body.depths, { CHANNEL: 2 });
  }));

  results.push(await run('pool admin: falls back to poolService.allDepths() when no worker', async () => {
    const deps = {
      poolService: { allDepths: async () => ({ CHANNEL: 1, STAGE: 2, ROOM: 3 }) },
      poolReplenishWorker: null,
    };
    const req = makeReq({ auth: 'Bearer admin' });
    const res = makeRes();
    await poolAdminHandler(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.ok(res._body.ok);
    assert.deepStrictEqual(res._body.depths, { CHANNEL: 1, STAGE: 2, ROOM: 3 });
  }));

  results.push(await run('pool admin: 500 on unexpected error', async () => {
    const deps = {
      poolService: { allDepths: async () => { throw new Error('pool error'); } },
      poolReplenishWorker: null,
    };
    const req = makeReq({ auth: 'Bearer admin' });
    const res = makeRes();
    await poolAdminHandler(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));
}

// ============================================================
// src/api/sessions/analytics.js
// ============================================================

function makeAnalyticsHandler(computeResult) {
  const collectorPath = require.resolve('../src/services/analyticsCollector');
  const authPath      = require.resolve('../src/api/sessions/auth');
  const handlerPath   = require.resolve('../src/api/sessions/analytics');
  delete require.cache[collectorPath];
  delete require.cache[authPath];
  delete require.cache[handlerPath];

  require.cache[collectorPath] = {
    id: collectorPath, filename: collectorPath, loaded: true,
    exports: {
      computeSummary: async (_redis, sessionId) => ({ sessionId, ...computeResult }),
    },
  };

  const handler = require('../src/api/sessions/analytics');
  delete require.cache[collectorPath];
  delete require.cache[handlerPath];
  return handler;
}

async function runAnalyticsTests(results) {
  const fakeSession = { id: 'sess-A', ownerId: 'owner-1' };
  const fakeSessionStore = { get: async (id) => id === 'sess-A' ? fakeSession : null };
  const fakeRedis = {};
  const fakeDeps = (overrides = {}) => ({
    sessionStore: fakeSessionStore,
    redisMesh: { client: fakeRedis },
    ...overrides,
  });

  results.push(await run('sessions/analytics: 503 when sessionStore is unavailable', async () => {
    const handler = makeAnalyticsHandler({ peak: 0 });
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-A' } });
    const res = makeRes();
    await handler(fakeDeps({ sessionStore: null }))(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('sessions/analytics: 404 when session not found', async () => {
    const handler = makeAnalyticsHandler({ peak: 0 });
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-missing' } });
    const res = makeRes();
    await handler(fakeDeps())(req, res);
    assert.strictEqual(res._status, 404);
  }));

  results.push(await run('sessions/analytics: 403 when caller is not owner and not admin', async () => {
    const handler = makeAnalyticsHandler({ peak: 0 });
    const req = makeReq({ auth: '', params: { id: 'sess-A' }, query: { userId: 'not-owner' } });
    const res = makeRes();
    await handler(fakeDeps())(req, res);
    assert.strictEqual(res._status, 403);
  }));

  results.push(await run('sessions/analytics: 503 when redisMesh has no client', async () => {
    const handler = makeAnalyticsHandler({ peak: 0 });
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-A' } });
    const res = makeRes();
    await handler(fakeDeps({ redisMesh: { client: null } }))(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('sessions/analytics: returns summary when admin token used', async () => {
    const handler = makeAnalyticsHandler({ peak: 7, totalUnique: 3 });
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-A' } });
    const res = makeRes();
    await handler(fakeDeps())(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.sessionId, 'sess-A');
    assert.strictEqual(res._body.peak, 7);
  }));

  results.push(await run('sessions/analytics: returns summary when userId matches ownerId', async () => {
    const handler = makeAnalyticsHandler({ peak: 2 });
    const req = makeReq({ auth: '', params: { id: 'sess-A' }, query: { userId: 'owner-1' } });
    const res = makeRes();
    await handler(fakeDeps())(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.sessionId, 'sess-A');
  }));

  results.push(await run('sessions/analytics: 500 on unexpected error', async () => {
    const collectorPath = require.resolve('../src/services/analyticsCollector');
    const handlerPath   = require.resolve('../src/api/sessions/analytics');
    delete require.cache[collectorPath];
    delete require.cache[handlerPath];
    require.cache[collectorPath] = {
      id: collectorPath, filename: collectorPath, loaded: true,
      exports: { computeSummary: async () => { throw new Error('db error'); } },
    };
    const handler = require('../src/api/sessions/analytics');
    delete require.cache[collectorPath];
    delete require.cache[handlerPath];

    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-A' } });
    const res = makeRes();
    await handler(fakeDeps())(req, res);
    assert.strictEqual(res._status, 500);
  }));
}

// ============================================================
// Main
// ============================================================

async function main() {
  const results = [];
  await runAuditTests(results);
  await runPoolTests(results);
  await runAnalyticsTests(results);

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
