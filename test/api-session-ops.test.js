'use strict';

/**
 * Unit tests for four zero-coverage route handlers:
 *
 * src/api/admin/quotas.js
 *   - getQuotas: 503 / 200 with usage / 500
 *   - setQuotas: 503 / 400 missing body / 200 ok / 500
 *
 * src/api/sessions/bounce.js
 *   - 503 sessionStore unavailable
 *   - 404 session not found
 *   - 403 not owner
 *   - 400 userId missing
 *   - 200 ok — Redis ban records and chatHub system message emitted
 *   - 200 ok — no-op when no redis/chatHub (deps absent)
 *   - 500 on unexpected error
 *
 * src/api/sessions/lock.js
 *   - 503 sessionStore unavailable
 *   - 404 session not found
 *   - 403 not owner
 *   - 400 when locked is not a boolean
 *   - 200 ok lock=true — sets Redis gate key
 *   - 200 ok lock=false — deletes Redis gate key
 *   - isSessionLocked() returns false when redisMesh is null
 *   - isSessionLocked() returns false when not connected
 *   - isSessionLocked() returns true when gate key exists
 *   - 500 on unexpected error
 *
 * src/api/sessions/ics.js
 *   - 503 sessionStore unavailable
 *   - 404 session not found
 *   - 403 for private session with no auth
 *   - 200 ICS file for public session (no auth required)
 *   - 200 ICS file when admin token used
 *   - Content-Type and Content-Disposition headers set correctly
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
  const res = { _status: 200, _body: null, _headers: {}, _sent: null };
  res.status    = (code) => { res._status = code; return res; };
  res.json      = (body) => { res._body = body; return res; };
  res.setHeader = (k, v) => { res._headers[k] = v; return res; };
  res.send      = (data) => { res._sent = data; return res; };
  return res;
}

function makeReq({ params = {}, query = {}, body = {}, auth = '' } = {}) {
  return { headers: { authorization: auth }, params, query, body };
}

// ============================================================
// src/api/admin/quotas.js
// ============================================================

const { getQuotas, setQuotas } = require('../src/api/admin/quotas');

async function runQuotasTests(results) {
  results.push(await run('getQuotas: 503 when quotaEnforcer unavailable', async () => {
    const deps = { quotaEnforcer: null };
    const req = makeReq({ query: { account: 'acme' } });
    const res = makeRes();
    await getQuotas(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('getQuotas: 200 with usage from quotaEnforcer', async () => {
    const usage = { streams: 2, viewers: 45 };
    const deps = { quotaEnforcer: { getUsage: async () => usage } };
    const req = makeReq({ query: { account: 'acme' } });
    const res = makeRes();
    await getQuotas(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.deepStrictEqual(res._body, usage);
  }));

  results.push(await run('getQuotas: defaults account to "default" when query param absent', async () => {
    let capturedAccount;
    const deps = { quotaEnforcer: { getUsage: async (acc) => { capturedAccount = acc; return {}; } } };
    const req = makeReq();
    const res = makeRes();
    await getQuotas(deps)(req, res);
    assert.strictEqual(capturedAccount, 'default');
  }));

  results.push(await run('getQuotas: 500 on unexpected error', async () => {
    const deps = { quotaEnforcer: { getUsage: async () => { throw new Error('quota db fail'); } } };
    const req = makeReq();
    const res = makeRes();
    await getQuotas(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));

  results.push(await run('setQuotas: 503 when quotaEnforcer unavailable', async () => {
    const deps = { quotaEnforcer: null };
    const req = makeReq({ body: { account: 'acme', limits: { MAX_CONCURRENT_STREAMS: 5 } } });
    const res = makeRes();
    await setQuotas(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('setQuotas: 400 when account is missing', async () => {
    const deps = { quotaEnforcer: { setAccountQuota: () => {} } };
    const req = makeReq({ body: { limits: { MAX_CONCURRENT_STREAMS: 5 } } });
    const res = makeRes();
    await setQuotas(deps)(req, res);
    assert.strictEqual(res._status, 400);
  }));

  results.push(await run('setQuotas: 400 when limits is missing', async () => {
    const deps = { quotaEnforcer: { setAccountQuota: () => {} } };
    const req = makeReq({ body: { account: 'acme' } });
    const res = makeRes();
    await setQuotas(deps)(req, res);
    assert.strictEqual(res._status, 400);
  }));

  results.push(await run('setQuotas: 200 and calls setAccountQuota with correct args', async () => {
    let capturedArgs;
    const deps = { quotaEnforcer: { setAccountQuota: (acc, lim) => { capturedArgs = [acc, lim]; } } };
    const limits = { MAX_CONCURRENT_STREAMS: 10 };
    const req = makeReq({ body: { account: 'acme', limits } });
    const res = makeRes();
    await setQuotas(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.ok(res._body.ok);
    assert.strictEqual(res._body.account, 'acme');
    assert.deepStrictEqual(capturedArgs, ['acme', limits]);
  }));

  results.push(await run('setQuotas: 500 on unexpected error', async () => {
    const deps = { quotaEnforcer: { setAccountQuota: () => { throw new Error('fail'); } } };
    const req = makeReq({ body: { account: 'a', limits: {} } });
    const res = makeRes();
    await setQuotas(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));
}

// ============================================================
// src/api/sessions/bounce.js  and  src/api/sessions/lock.js
// Both require ./auth (requireOwner). Inject via require.cache.
// ============================================================

function makeOwnerHandler(isOwner) {
  const authPath   = require.resolve('../src/api/sessions/auth');
  const bouncePath = require.resolve('../src/api/sessions/bounce');
  const lockPath   = require.resolve('../src/api/sessions/lock');
  delete require.cache[authPath];
  delete require.cache[bouncePath];
  delete require.cache[lockPath];

  require.cache[authPath] = {
    id: authPath, filename: authPath, loaded: true,
    exports: {
      isAdminToken: (req) => (req.headers.authorization || '').includes('admin'),
      resolveOwnerId: async () => null,
      requireOwner: async () => isOwner,
    },
  };

  const { bounceUser } = require('../src/api/sessions/bounce');
  const { setLock, isSessionLocked } = require('../src/api/sessions/lock');
  delete require.cache[authPath];
  delete require.cache[bouncePath];
  delete require.cache[lockPath];
  return { bounceUser, setLock, isSessionLocked };
}

async function runBounceTests(results) {
  const fakeSession = { id: 'sess-B', ownerId: 'owner-B' };
  const fakeStore = { get: async (id) => id === 'sess-B' ? fakeSession : null };

  results.push(await run('bounce: 503 when sessionStore unavailable', async () => {
    const { bounceUser } = makeOwnerHandler(true);
    const deps = { sessionStore: null };
    const req = makeReq({ params: { id: 'sess-B' }, body: { userId: 'u-1' } });
    const res = makeRes();
    await bounceUser(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('bounce: 404 when session not found', async () => {
    const { bounceUser } = makeOwnerHandler(true);
    const deps = { sessionStore: fakeStore };
    const req = makeReq({ params: { id: 'sess-missing' }, body: { userId: 'u-1' } });
    const res = makeRes();
    await bounceUser(deps)(req, res);
    assert.strictEqual(res._status, 404);
  }));

  results.push(await run('bounce: 403 when not owner', async () => {
    const { bounceUser } = makeOwnerHandler(false);
    const deps = { sessionStore: fakeStore };
    const req = makeReq({ params: { id: 'sess-B' }, body: { userId: 'u-1' } });
    const res = makeRes();
    await bounceUser(deps)(req, res);
    assert.strictEqual(res._status, 403);
  }));

  results.push(await run('bounce: 400 when userId is missing', async () => {
    const { bounceUser } = makeOwnerHandler(true);
    const deps = { sessionStore: fakeStore };
    const req = makeReq({ params: { id: 'sess-B' }, body: {} });
    const res = makeRes();
    await bounceUser(deps)(req, res);
    assert.strictEqual(res._status, 400);
  }));

  results.push(await run('bounce: 200 ok — writes ban records and emits chatHub message', async () => {
    const { bounceUser } = makeOwnerHandler(true);
    const kv = {};
    const sets = {};
    const redis = {
      sAdd:  async (key, val) => { (sets[key] = sets[key] || new Set()).add(val); },
      hSet:  async (key, fields) => { kv[key] = { ...(kv[key] || {}), ...fields }; },
    };
    let systemMsg = null;
    const chatHub = { sendSystemMessage: async (_id, msg) => { systemMsg = msg; return null; } };
    const deps = { sessionStore: fakeStore, redisMesh: { client: redis }, chatHub };
    const req = makeReq({ params: { id: 'sess-B' }, body: { userId: 'u-kicked', reason: 'spam' } });
    const res = makeRes();
    await bounceUser(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.ok(res._body.ok);
    assert.strictEqual(res._body.userId, 'u-kicked');
    assert.ok(sets['chatbans:sess-B'] && sets['chatbans:sess-B'].has('u-kicked'));
    assert.strictEqual(kv['chatban:sess-B:u-kicked'].reason, 'spam');
    assert.strictEqual(systemMsg.type, 'user_kicked');
  }));

  results.push(await run('bounce: 200 ok — no-op when redis and chatHub absent', async () => {
    const { bounceUser } = makeOwnerHandler(true);
    const deps = { sessionStore: fakeStore, redisMesh: null, chatHub: null };
    const req = makeReq({ params: { id: 'sess-B' }, body: { userId: 'u-2' } });
    const res = makeRes();
    await bounceUser(deps)(req, res);
    assert.strictEqual(res._status, 200);
  }));

  results.push(await run('bounce: 500 on unexpected error', async () => {
    const { bounceUser } = makeOwnerHandler(true);
    const deps = { sessionStore: { get: async () => { throw new Error('crash'); } } };
    const req = makeReq({ params: { id: 'sess-B' }, body: { userId: 'u-1' } });
    const res = makeRes();
    await bounceUser(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));
}

async function runLockTests(results) {
  const fakeSession = { id: 'sess-L', ownerId: 'owner-L' };
  const fakeStore = { get: async (id) => id === 'sess-L' ? fakeSession : null };

  results.push(await run('lock: 503 when sessionStore unavailable', async () => {
    const { setLock } = makeOwnerHandler(true);
    const req = makeReq({ params: { id: 'sess-L' }, body: { locked: true } });
    const res = makeRes();
    await setLock({ sessionStore: null })(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('lock: 404 when session not found', async () => {
    const { setLock } = makeOwnerHandler(true);
    const req = makeReq({ params: { id: 'sess-missing' }, body: { locked: true } });
    const res = makeRes();
    await setLock({ sessionStore: fakeStore })(req, res);
    assert.strictEqual(res._status, 404);
  }));

  results.push(await run('lock: 403 when not owner', async () => {
    const { setLock } = makeOwnerHandler(false);
    const req = makeReq({ params: { id: 'sess-L' }, body: { locked: true } });
    const res = makeRes();
    await setLock({ sessionStore: fakeStore })(req, res);
    assert.strictEqual(res._status, 403);
  }));

  results.push(await run('lock: 400 when locked is not a boolean', async () => {
    const { setLock } = makeOwnerHandler(true);
    const req = makeReq({ params: { id: 'sess-L' }, body: { locked: 'yes' } });
    const res = makeRes();
    await setLock({ sessionStore: fakeStore })(req, res);
    assert.strictEqual(res._status, 400);
  }));

  results.push(await run('lock: 200 ok lock=true — sets Redis gate key', async () => {
    const { setLock } = makeOwnerHandler(true);
    const kv = {};
    const hashes = {};
    const redis = {
      hSet: async (key, fields) => { hashes[key] = { ...(hashes[key] || {}), ...fields }; },
      set:  async (key, val) => { kv[key] = val; },
      del:  async (key) => { delete kv[key]; },
    };
    const chatHub = { sendSystemMessage: async () => {} };
    const deps = { sessionStore: fakeStore, redisMesh: { client: redis }, chatHub };
    const req = makeReq({ params: { id: 'sess-L' }, body: { locked: true } });
    const res = makeRes();
    await setLock(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.locked, true);
    assert.strictEqual(kv['session:sess-L:locked'], '1', 'gate key should be set');
    assert.strictEqual(hashes['session:sess-L'].locked, 'true');
  }));

  results.push(await run('lock: 200 ok lock=false — deletes Redis gate key', async () => {
    const { setLock } = makeOwnerHandler(true);
    const kv = { 'session:sess-L:locked': '1' };
    const redis = {
      hSet: async () => {},
      set:  async (k, v) => { kv[k] = v; },
      del:  async (k) => { delete kv[k]; },
    };
    const deps = { sessionStore: fakeStore, redisMesh: { client: redis }, chatHub: null };
    const req = makeReq({ params: { id: 'sess-L' }, body: { locked: false } });
    const res = makeRes();
    await setLock(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.locked, false);
    assert.strictEqual(kv['session:sess-L:locked'], undefined, 'gate key should be deleted');
  }));

  results.push(await run('isSessionLocked() returns false when redisMesh is null', async () => {
    const { isSessionLocked } = makeOwnerHandler(true);
    const result = await isSessionLocked('sess-L', null);
    assert.strictEqual(result, false);
  }));

  results.push(await run('isSessionLocked() returns false when not connected', async () => {
    const { isSessionLocked } = makeOwnerHandler(true);
    const result = await isSessionLocked('sess-L', { connected: false, client: null });
    assert.strictEqual(result, false);
  }));

  results.push(await run('isSessionLocked() returns true when gate key exists in Redis', async () => {
    const { isSessionLocked } = makeOwnerHandler(true);
    const redis = { get: async () => '1' };
    const result = await isSessionLocked('sess-L', { connected: true, client: redis });
    assert.strictEqual(result, true);
  }));

  results.push(await run('isSessionLocked() returns false when gate key absent', async () => {
    const { isSessionLocked } = makeOwnerHandler(true);
    const redis = { get: async () => null };
    const result = await isSessionLocked('sess-L', { connected: true, client: redis });
    assert.strictEqual(result, false);
  }));

  results.push(await run('lock: 500 on unexpected error', async () => {
    const { setLock } = makeOwnerHandler(true);
    const deps = { sessionStore: { get: async () => { throw new Error('crash'); } } };
    const req = makeReq({ params: { id: 'sess-L' }, body: { locked: true } });
    const res = makeRes();
    await setLock(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));
}

// ============================================================
// src/api/sessions/ics.js
// ============================================================

function makeIcsHandler() {
  const authPath = require.resolve('../src/api/sessions/auth');
  const icsBuilderPath = require.resolve('../src/utils/icsBuilder');
  const handlerPath = require.resolve('../src/api/sessions/ics');
  delete require.cache[authPath];
  delete require.cache[icsBuilderPath];
  delete require.cache[handlerPath];

  require.cache[authPath] = {
    id: authPath, filename: authPath, loaded: true,
    exports: {
      isAdminToken: (req) => (req.headers.authorization || '').includes('admin'),
      resolveOwnerId: async (req) => {
        const m = (req.headers.authorization || '').match(/^Bearer\s+owner:(.+)$/);
        return m ? m[1] : null;
      },
      requireOwner: async () => false,
    },
  };

  require.cache[icsBuilderPath] = {
    id: icsBuilderPath, filename: icsBuilderPath, loaded: true,
    exports: { buildIcs: (opts) => `BEGIN:VCALENDAR\nUID:${opts.sessionId}\nEND:VCALENDAR` },
  };

  const { getIcs } = require('../src/api/sessions/ics');
  delete require.cache[authPath];
  delete require.cache[icsBuilderPath];
  delete require.cache[handlerPath];
  return getIcs;
}

async function runIcsTests(results) {
  const publicSession = { id: 'sess-pub', ownerId: 'owner-pub', visibility: 'public', title: 'Pub Session' };
  const privateSession = { id: 'sess-priv', ownerId: 'owner-priv', visibility: 'private', title: 'Private Session' };

  function makeIcsDeps(session) {
    return { sessionStore: { get: async (id) => id === session.id ? session : null } };
  }

  results.push(await run('ics: 503 when sessionStore unavailable', async () => {
    const handler = makeIcsHandler();
    const req = makeReq({ params: { id: 'sess-pub' } });
    const res = makeRes();
    await handler({ sessionStore: null })(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('ics: 404 when session not found', async () => {
    const handler = makeIcsHandler();
    const req = makeReq({ params: { id: 'sess-missing' } });
    const res = makeRes();
    await handler(makeIcsDeps(publicSession))(req, res);
    assert.strictEqual(res._status, 404);
  }));

  results.push(await run('ics: 403 for private session with no auth', async () => {
    const handler = makeIcsHandler();
    const req = makeReq({ params: { id: 'sess-priv' }, auth: '' });
    const res = makeRes();
    await handler(makeIcsDeps(privateSession))(req, res);
    assert.strictEqual(res._status, 403);
  }));

  results.push(await run('ics: 200 ICS file for public session (no auth required)', async () => {
    const handler = makeIcsHandler();
    const req = makeReq({ params: { id: 'sess-pub' }, auth: '' });
    const res = makeRes();
    await handler(makeIcsDeps(publicSession))(req, res);
    assert.strictEqual(res._status, 200);
    assert.ok(res._sent && res._sent.includes('BEGIN:VCALENDAR'), 'should send ICS content');
    assert.ok(res._sent.includes('sess-pub'), 'should include session id in ICS');
  }));

  results.push(await run('ics: 200 ICS file when admin token is used for private session', async () => {
    const handler = makeIcsHandler();
    const req = makeReq({ params: { id: 'sess-priv' }, auth: 'Bearer admin' });
    const res = makeRes();
    await handler(makeIcsDeps(privateSession))(req, res);
    assert.strictEqual(res._status, 200);
    assert.ok(res._sent && res._sent.includes('BEGIN:VCALENDAR'));
  }));

  results.push(await run('ics: Content-Type and Content-Disposition headers set correctly', async () => {
    const handler = makeIcsHandler();
    const req = makeReq({ params: { id: 'sess-pub' } });
    const res = makeRes();
    await handler(makeIcsDeps(publicSession))(req, res);
    assert.strictEqual(res._headers['Content-Type'], 'text/calendar; charset=utf-8');
    assert.ok(res._headers['Content-Disposition'].includes('sess-pub.ics'));
  }));

  results.push(await run('ics: 500 on unexpected error', async () => {
    const handler = makeIcsHandler();
    const deps = { sessionStore: { get: async () => { throw new Error('store crash'); } } };
    const req = makeReq({ params: { id: 'sess-pub' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));
}

// ============================================================
// Main
// ============================================================

async function main() {
  const results = [];
  await runQuotasTests(results);
  await runBounceTests(results);
  await runLockTests(results);
  await runIcsTests(results);

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
