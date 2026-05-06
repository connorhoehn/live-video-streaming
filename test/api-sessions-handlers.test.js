'use strict';

/**
 * Unit tests for three zero-coverage session route handlers:
 *
 * src/api/sessions/viewers.js
 *   - 503 when sessionStore unavailable
 *   - 404 when session not found
 *   - returns fresh count from viewerTracker when not cached
 *   - returns 0 when no viewerTracker or no channelArn
 *   - returns cached count within TTL
 *   - 500 on unexpected error
 *
 * src/api/sessions/promoClick.js
 *   - 503 when redis unavailable
 *   - 400 when creativeId is missing
 *   - returns duplicate:true when within dedup window
 *   - persists click and returns ctaUrl on first click
 *   - ctaUrl defaults to '' when not provided
 *   - 500 on unexpected error
 *
 * src/api/sessions/transcript.js
 *   - 503 when sessionStore unavailable
 *   - 404 when session not found
 *   - 403 when private session and no auth
 *   - returns {status:'pending'} when no redis
 *   - returns {status:'pending'} when hash is empty
 *   - returns full segments + fullText when status is 'available'
 *   - returns error field when status is 'failed'
 *   - public session skips auth check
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
  const res = { _status: 200, _body: null, _headers: {} };
  res.status = (code) => { res._status = code; return res; };
  res.json   = (body)  => { res._body = body; return res; };
  res.set    = (k, v)  => { res._headers[k] = v; return res; };
  return res;
}

function makeReq({ auth = '', params = {}, query = {}, body = {} } = {}) {
  return { headers: { authorization: auth }, params, query, body };
}

// ============================================================
// src/api/sessions/viewers.js
// ============================================================

const { getViewers, _clearCache } = require('../src/api/sessions/viewers');

function makeViewersDeps({ session = null, viewerCount = 0, noStore = false } = {}) {
  const stored = session || { id: 'sess-V', claimedResources: { channelArn: 'arn:test' } };
  return {
    sessionStore: noStore ? null : { get: async (id) => id === stored.id ? stored : null },
    viewerTracker: { getViewerCount: async () => viewerCount },
  };
}

async function runViewersTests(results) {
  _clearCache();

  results.push(await run('viewers: 503 when sessionStore unavailable', async () => {
    _clearCache();
    const deps = makeViewersDeps({ noStore: true });
    const req = makeReq({ params: { id: 'sess-V' } });
    const res = makeRes();
    await getViewers(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('viewers: 404 when session not found', async () => {
    _clearCache();
    const deps = makeViewersDeps();
    const req = makeReq({ params: { id: 'sess-missing' } });
    const res = makeRes();
    await getViewers(deps)(req, res);
    assert.strictEqual(res._status, 404);
  }));

  results.push(await run('viewers: returns fresh count from viewerTracker', async () => {
    _clearCache();
    const deps = makeViewersDeps({ viewerCount: 42 });
    const req = makeReq({ params: { id: 'sess-V' } });
    const res = makeRes();
    await getViewers(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.count, 42);
    assert.strictEqual(res._headers['Cache-Control'], 'public, max-age=15');
  }));

  results.push(await run('viewers: returns 0 when session has no channelArn', async () => {
    _clearCache();
    const session = { id: 'sess-noarn', claimedResources: {} };
    const deps = {
      sessionStore: { get: async (id) => id === 'sess-noarn' ? session : null },
      viewerTracker: { getViewerCount: async () => 99 },
    };
    const req = makeReq({ params: { id: 'sess-noarn' } });
    const res = makeRes();
    await getViewers(deps)(req, res);
    assert.strictEqual(res._body.count, 0);
  }));

  results.push(await run('viewers: returns cached count within TTL', async () => {
    _clearCache();
    let callCount = 0;
    const session = { id: 'sess-cached', claimedResources: { channelArn: 'arn:x' } };
    const deps = {
      sessionStore: { get: async (id) => id === 'sess-cached' ? session : null },
      viewerTracker: { getViewerCount: async () => { callCount++; return 7; } },
    };
    const req = makeReq({ params: { id: 'sess-cached' } });
    // First call primes cache
    await getViewers(deps)(makeReq({ params: { id: 'sess-cached' } }), makeRes());
    const res2 = makeRes();
    // Second call should use cache
    await getViewers(deps)(req, res2);
    assert.strictEqual(res2._body.count, 7);
    assert.strictEqual(callCount, 1, 'viewerTracker should only be called once (cache hit on second)');
  }));

  results.push(await run('viewers: 500 on unexpected error', async () => {
    _clearCache();
    const deps = {
      sessionStore: { get: async () => { throw new Error('db crash'); } },
      viewerTracker: null,
    };
    const req = makeReq({ params: { id: 'sess-V' } });
    const res = makeRes();
    await getViewers(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));
}

// ============================================================
// src/api/sessions/promoClick.js
// ============================================================

const promoClickHandler = require('../src/api/sessions/promoClick');

function makePromoRedis({ existing = false } = {}) {
  const kv = {};
  const lists = {};
  if (existing) kv['promo:click:sess-P:creative-1:u-1'] = '1';
  return {
    get:   async (key) => kv[key] || null,
    set:   async (key, val) => { kv[key] = val; },
    rPush: async (key, val) => { (lists[key] = lists[key] || []).push(val); },
    _kv: kv,
    _lists: lists,
  };
}

async function runPromoTests(results) {
  results.push(await run('promoClick: 503 when redis unavailable', async () => {
    const deps = { redisMesh: null };
    const req = makeReq({ params: { id: 'sess-P' }, body: { creativeId: 'c-1' } });
    const res = makeRes();
    await promoClickHandler(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('promoClick: 503 when redisMesh.client is null', async () => {
    const deps = { redisMesh: { client: null } };
    const req = makeReq({ params: { id: 'sess-P' }, body: { creativeId: 'c-1' } });
    const res = makeRes();
    await promoClickHandler(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('promoClick: 400 when creativeId is missing', async () => {
    const deps = { redisMesh: { client: makePromoRedis() } };
    const req = makeReq({ params: { id: 'sess-P' }, body: {} });
    const res = makeRes();
    await promoClickHandler(deps)(req, res);
    assert.strictEqual(res._status, 400);
  }));

  results.push(await run('promoClick: 400 when creativeId is not a string', async () => {
    const deps = { redisMesh: { client: makePromoRedis() } };
    const req = makeReq({ params: { id: 'sess-P' }, body: { creativeId: 42 } });
    const res = makeRes();
    await promoClickHandler(deps)(req, res);
    assert.strictEqual(res._status, 400);
  }));

  results.push(await run('promoClick: returns duplicate:true when within dedup window', async () => {
    const redis = makePromoRedis({ existing: true });
    const deps = { redisMesh: { client: redis } };
    const req = makeReq({
      params: { id: 'sess-P' },
      body: { creativeId: 'creative-1', userId: 'u-1', ctaUrl: 'https://example.com' },
    });
    const res = makeRes();
    await promoClickHandler(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.duplicate, true);
    assert.strictEqual(res._body.ctaUrl, 'https://example.com');
  }));

  results.push(await run('promoClick: persists click and returns ctaUrl on first click', async () => {
    const redis = makePromoRedis();
    const deps = { redisMesh: { client: redis } };
    const req = makeReq({
      params: { id: 'sess-P' },
      body: { creativeId: 'c-new', userId: 'u-2', ctaUrl: 'https://shop.example.com' },
    });
    const res = makeRes();
    await promoClickHandler(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.ctaUrl, 'https://shop.example.com');
    assert.strictEqual(res._body.duplicate, undefined);
    // Click persisted to list
    const listKey = 'promo:sess-P:clicks';
    assert.ok(redis._lists[listKey] && redis._lists[listKey].length === 1);
    const event = JSON.parse(redis._lists[listKey][0]);
    assert.strictEqual(event.creativeId, 'c-new');
    assert.strictEqual(event.userId, 'u-2');
  }));

  results.push(await run('promoClick: ctaUrl defaults to "" when not provided', async () => {
    const redis = makePromoRedis();
    const deps = { redisMesh: { client: redis } };
    const req = makeReq({ params: { id: 'sess-P' }, body: { creativeId: 'c-3' } });
    const res = makeRes();
    await promoClickHandler(deps)(req, res);
    assert.strictEqual(res._body.ctaUrl, '');
  }));

  results.push(await run('promoClick: anon userId stored as null in click event', async () => {
    const redis = makePromoRedis();
    const deps = { redisMesh: { client: redis } };
    const req = makeReq({ params: { id: 'sess-P' }, body: { creativeId: 'c-anon' } });
    const res = makeRes();
    await promoClickHandler(deps)(req, res);
    const event = JSON.parse(redis._lists['promo:sess-P:clicks'][0]);
    assert.strictEqual(event.userId, null, 'missing userId should be stored as null');
    assert.ok(event.id, 'event should have an id');
    assert.ok(typeof event.ts === 'number', 'event should have a numeric ts');
  }));
}

// ============================================================
// src/api/sessions/transcript.js
// ============================================================

function makeTranscriptHandler() {
  // transcript.js requires ./auth which requires participantTokens.
  // For admin-token tests we don't need to mock participantTokens.
  const handlerPath = require.resolve('../src/api/sessions/transcript');
  delete require.cache[handlerPath];
  const { getTranscript } = require('../src/api/sessions/transcript');
  delete require.cache[handlerPath];
  return getTranscript;
}

function makeTranscriptDeps({ session = null, noStore = false, hash = null } = {}) {
  const stored = session || { id: 'sess-T', ownerId: 'owner-T', visibility: 'private' };
  return {
    sessionStore: noStore ? null : { get: async (id) => id === stored.id ? stored : null },
    redisMesh: hash !== undefined ? {
      client: { hGetAll: async () => hash || {} },
    } : null,
  };
}

async function runTranscriptTests(results) {
  results.push(await run('transcript: 503 when sessionStore unavailable', async () => {
    const handler = makeTranscriptHandler();
    const deps = makeTranscriptDeps({ noStore: true });
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-T' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('transcript: 404 when session not found', async () => {
    const handler = makeTranscriptHandler();
    const deps = makeTranscriptDeps();
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-missing' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 404);
  }));

  results.push(await run('transcript: 403 when private session and no auth', async () => {
    const handler = makeTranscriptHandler();
    const deps = makeTranscriptDeps({ hash: {} });
    const req = makeReq({ auth: '', params: { id: 'sess-T' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 403);
  }));

  results.push(await run('transcript: returns {status:pending} when no redis', async () => {
    const handler = makeTranscriptHandler();
    const deps = { ...makeTranscriptDeps({ hash: null }), redisMesh: null };
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-T' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.status, 'pending');
  }));

  results.push(await run('transcript: returns {status:pending} when hash has no status field', async () => {
    const handler = makeTranscriptHandler();
    const deps = makeTranscriptDeps({ hash: {} });
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-T' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._body.status, 'pending');
  }));

  results.push(await run('transcript: returns segments + fullText when status is available', async () => {
    const handler = makeTranscriptHandler();
    const segs = [{ start: 0, text: 'Hello world' }];
    const hash = { status: 'available', segments: JSON.stringify(segs), fullText: 'Hello world', updatedAt: '2026-01-01T00:00:00Z' };
    const deps = makeTranscriptDeps({ hash });
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-T' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._body.status, 'available');
    assert.deepStrictEqual(res._body.segments, segs);
    assert.strictEqual(res._body.fullText, 'Hello world');
    assert.strictEqual(res._body.updatedAt, '2026-01-01T00:00:00Z');
  }));

  results.push(await run('transcript: returns error field when status is failed', async () => {
    const handler = makeTranscriptHandler();
    const hash = { status: 'failed', error: 'transcribe job timed out', updatedAt: '2026-01-02T00:00:00Z' };
    const deps = makeTranscriptDeps({ hash });
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-T' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._body.status, 'failed');
    assert.strictEqual(res._body.error, 'transcribe job timed out');
  }));

  results.push(await run('transcript: public session skips auth check', async () => {
    const handler = makeTranscriptHandler();
    const session = { id: 'sess-pub', ownerId: 'o-1', visibility: 'public' };
    const hash = { status: 'available', segments: '[]', fullText: '' };
    const deps = {
      sessionStore: { get: async (id) => id === 'sess-pub' ? session : null },
      redisMesh: { client: { hGetAll: async () => hash } },
    };
    const req = makeReq({ auth: '', params: { id: 'sess-pub' } }); // no auth token
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.status, 'available');
  }));

  results.push(await run('transcript: 500 on unexpected error', async () => {
    const handler = makeTranscriptHandler();
    const deps = {
      sessionStore: { get: async () => { throw new Error('store crash'); } },
      redisMesh: null,
    };
    const req = makeReq({ auth: 'Bearer admin', params: { id: 'sess-T' } });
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
  await runViewersTests(results);
  await runPromoTests(results);
  await runTranscriptTests(results);

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
