'use strict';

/**
 * Unit tests for two zero-coverage route handlers:
 *
 * src/api/channels/chatHistory.js
 *   - returns {messages:[], nextCursor:null} when redis unavailable
 *   - returns all messages when no cursor
 *   - respects limit parameter
 *   - paginates correctly using before cursor (returns messages before that id)
 *   - sets nextCursor to oldest Id in page
 *   - returns nextCursor:null when page is empty
 *   - filters out invalid JSON entries silently
 *   - 500 on unexpected error
 *
 * src/api/sessions/report.js
 *   - 503 when sessionStore unavailable
 *   - 404 when session not found
 *   - 401 when no auth token provided
 *   - 400 when msgId is missing from body
 *   - 503 when redis unavailable
 *   - 201 on successful report creation with correct shape
 *   - stores report as hash and pushes to admin:reports queue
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

function makeReq({ params = {}, query = {}, body = {}, auth = '' } = {}) {
  return { headers: { authorization: auth }, params, query, body };
}

// ============================================================
// src/api/channels/chatHistory.js
// ============================================================

const { getChatHistory } = require('../src/api/channels/chatHistory');

function makeHistoryRedis(messages = []) {
  return {
    lRange: async () => messages.map(m => JSON.stringify(m)),
  };
}

function makeMsgs(n) {
  return Array.from({ length: n }, (_, i) => ({
    Id: `msg-${String(i).padStart(3, '0')}`,
    text: `message ${i}`,
  }));
}

async function runChatHistoryTests(results) {
  results.push(await run('chatHistory: returns empty list when redis unavailable', async () => {
    const deps = { redisMesh: null };
    const req = makeReq({ params: { arn: encodeURIComponent('arn:test') } });
    const res = makeRes();
    await getChatHistory(deps)(req, res);
    assert.deepStrictEqual(res._body, { messages: [], nextCursor: null });
  }));

  results.push(await run('chatHistory: returns all messages when no cursor and messages fit in limit', async () => {
    const msgs = makeMsgs(3);
    const deps = { redisMesh: { client: makeHistoryRedis(msgs) } };
    const req = makeReq({ params: { arn: encodeURIComponent('arn:test') }, query: { limit: '50' } });
    const res = makeRes();
    await getChatHistory(deps)(req, res);
    assert.strictEqual(res._body.messages.length, 3);
  }));

  results.push(await run('chatHistory: respects limit parameter (returns last N messages)', async () => {
    const msgs = makeMsgs(10);
    const deps = { redisMesh: { client: makeHistoryRedis(msgs) } };
    const req = makeReq({ params: { arn: encodeURIComponent('arn:test') }, query: { limit: '3' } });
    const res = makeRes();
    await getChatHistory(deps)(req, res);
    assert.strictEqual(res._body.messages.length, 3);
    // Should be the last 3 messages
    assert.strictEqual(res._body.messages[2].Id, 'msg-009');
  }));

  results.push(await run('chatHistory: paginates correctly using before cursor', async () => {
    const msgs = makeMsgs(10); // msg-000 .. msg-009
    const deps = { redisMesh: { client: makeHistoryRedis(msgs) } };
    // Request page before msg-005, limit 3 → should return msg-002, msg-003, msg-004
    const req = makeReq({ params: { arn: encodeURIComponent('arn:test') }, query: { limit: '3', before: 'msg-005' } });
    const res = makeRes();
    await getChatHistory(deps)(req, res);
    const ids = res._body.messages.map(m => m.Id);
    assert.deepStrictEqual(ids, ['msg-002', 'msg-003', 'msg-004']);
  }));

  results.push(await run('chatHistory: sets nextCursor to oldest message Id in page', async () => {
    const msgs = makeMsgs(5);
    const deps = { redisMesh: { client: makeHistoryRedis(msgs) } };
    const req = makeReq({ params: { arn: encodeURIComponent('arn:test') }, query: { limit: '3' } });
    const res = makeRes();
    await getChatHistory(deps)(req, res);
    // Page = msg-002, msg-003, msg-004 → nextCursor = oldest = msg-002
    assert.strictEqual(res._body.nextCursor, 'msg-002');
  }));

  results.push(await run('chatHistory: returns nextCursor:null when no messages in page', async () => {
    const deps = { redisMesh: { client: makeHistoryRedis([]) } };
    const req = makeReq({ params: { arn: encodeURIComponent('arn:test') } });
    const res = makeRes();
    await getChatHistory(deps)(req, res);
    assert.strictEqual(res._body.nextCursor, null);
  }));

  results.push(await run('chatHistory: filters out invalid JSON entries silently', async () => {
    const redis = {
      lRange: async () => [JSON.stringify({ Id: 'msg-valid', text: 'ok' }), 'not-json{{{', JSON.stringify({ Id: 'msg-also-valid', text: 'ok2' })],
    };
    const deps = { redisMesh: { client: redis } };
    const req = makeReq({ params: { arn: encodeURIComponent('arn:test') } });
    const res = makeRes();
    await getChatHistory(deps)(req, res);
    assert.strictEqual(res._body.messages.length, 2);
    assert.ok(res._body.messages.every(m => m.Id));
  }));

  results.push(await run('chatHistory: 500 on unexpected error', async () => {
    const redis = { lRange: async () => { throw new Error('redis crash'); } };
    const deps = { redisMesh: { client: redis } };
    const req = makeReq({ params: { arn: encodeURIComponent('arn:test') } });
    const res = makeRes();
    await getChatHistory(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));
}

// ============================================================
// src/api/sessions/report.js
// ============================================================

function makeReportHandler(resolvedId = null) {
  const authPath    = require.resolve('../src/api/sessions/auth');
  const handlerPath = require.resolve('../src/api/sessions/report');
  delete require.cache[authPath];
  delete require.cache[handlerPath];

  require.cache[authPath] = {
    id: authPath, filename: authPath, loaded: true,
    exports: {
      isAdminToken: () => false,
      resolveOwnerId: async () => resolvedId,
      requireOwner: async () => false,
    },
  };

  const { submitReport } = require('../src/api/sessions/report');
  delete require.cache[authPath];
  delete require.cache[handlerPath];
  return submitReport;
}

function makeReportRedis() {
  const hashes = {};
  const lists = {};
  return {
    hSet:   async (key, fields) => { hashes[key] = { ...(hashes[key] || {}), ...fields }; },
    expire: async () => {},
    lPush:  async (key, val) => { (lists[key] = lists[key] || []).unshift(val); },
    lTrim:  async () => {},
    _hashes: hashes,
    _lists: lists,
  };
}

async function runReportTests(results) {
  const fakeSession = { id: 'sess-R', ownerId: 'owner-R' };
  const fakeStore = { get: async (id) => id === 'sess-R' ? fakeSession : null };

  results.push(await run('report: 503 when sessionStore unavailable', async () => {
    const handler = makeReportHandler('u-reporter');
    const deps = { sessionStore: null, redisMesh: { client: makeReportRedis() } };
    const req = makeReq({ params: { id: 'sess-R' }, body: { msgId: 'm-1' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('report: 404 when session not found', async () => {
    const handler = makeReportHandler('u-reporter');
    const deps = { sessionStore: fakeStore, redisMesh: { client: makeReportRedis() } };
    const req = makeReq({ params: { id: 'sess-missing' }, body: { msgId: 'm-1' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 404);
  }));

  results.push(await run('report: 401 when no auth (resolveOwnerId returns null)', async () => {
    const handler = makeReportHandler(null); // null = not authenticated
    const deps = { sessionStore: fakeStore, redisMesh: { client: makeReportRedis() } };
    const req = makeReq({ params: { id: 'sess-R' }, body: { msgId: 'm-1' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 401);
  }));

  results.push(await run('report: 400 when msgId is missing', async () => {
    const handler = makeReportHandler('u-reporter');
    const deps = { sessionStore: fakeStore, redisMesh: { client: makeReportRedis() } };
    const req = makeReq({ params: { id: 'sess-R' }, body: {} });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 400);
  }));

  results.push(await run('report: 503 when redis unavailable', async () => {
    const handler = makeReportHandler('u-reporter');
    const deps = { sessionStore: fakeStore, redisMesh: null };
    const req = makeReq({ params: { id: 'sess-R' }, body: { msgId: 'm-1' } });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('report: 201 on successful report with correct response shape', async () => {
    const handler = makeReportHandler('u-reporter');
    const redis = makeReportRedis();
    const deps = { sessionStore: fakeStore, redisMesh: { client: redis } };
    const req = makeReq({
      params: { id: 'sess-R' },
      body: { msgId: 'msg-42', reportedUserId: 'u-bad', reason: 'spam' },
    });
    const res = makeRes();
    await handler(deps)(req, res);
    assert.strictEqual(res._status, 201);
    assert.ok(res._body.reportId, 'reportId should be set');
    assert.strictEqual(res._body.status, 'pending');
  }));

  results.push(await run('report: stores report hash and pushes to admin queue', async () => {
    const handler = makeReportHandler('u-reporter');
    const redis = makeReportRedis();
    const deps = { sessionStore: fakeStore, redisMesh: { client: redis } };
    const req = makeReq({
      params: { id: 'sess-R' },
      body: { msgId: 'msg-99', reportedUserId: 'u-bad' },
    });
    const res = makeRes();
    await handler(deps)(req, res);
    // Hash stored
    const reportId = res._body.reportId;
    const hashKey = `report:sess-R:${reportId}`;
    assert.ok(redis._hashes[hashKey], 'report hash should be stored');
    assert.strictEqual(redis._hashes[hashKey].msgId, 'msg-99');
    assert.strictEqual(redis._hashes[hashKey].reporterId, 'u-reporter');
    // Admin queue entry
    const queueEntry = JSON.parse(redis._lists['admin:reports'][0]);
    assert.strictEqual(queueEntry.sessionId, 'sess-R');
    assert.strictEqual(queueEntry.reportId, reportId);
  }));

  results.push(await run('report: 500 on unexpected error', async () => {
    const handler = makeReportHandler('u-reporter');
    const deps = {
      sessionStore: { get: async () => { throw new Error('store crash'); } },
      redisMesh: null,
    };
    const req = makeReq({ params: { id: 'sess-R' }, body: { msgId: 'm-1' } });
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
  await runChatHistoryTests(results);
  await runReportTests(results);

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
