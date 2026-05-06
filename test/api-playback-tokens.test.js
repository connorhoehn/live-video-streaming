'use strict';

/**
 * Unit tests for src/api/channels/playbackTokens.js
 *   - returns 404 when channel not found in channelStore
 *   - returns { token, expiresAt } for a valid channel
 *   - caps ttlSeconds at 86400 (24 hours)
 *   - auto-generates viewerSession when not provided
 *   - uses provided viewerSession in token payload
 *   - returns 500 on unexpected error
 */

const assert = require('assert');
const jwt = require('jsonwebtoken');
const playbackTokensFactory = require('../src/api/channels/playbackTokens');

async function run(name, fn) {
  try { await fn(); console.log(`PASS  ${name}`); return true; }
  catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function mockRes() {
  const res = { _status: 200, _body: null };
  res.status = (c) => { res._status = c; return res; };
  res.json = (b) => { res._body = b; return res; };
  return res;
}

function makeChannelStore(channel) {
  return { get: async () => channel };
}

function makeReq(arn, body = {}) {
  return { params: { arn: encodeURIComponent(arn) }, body };
}

// Get the actual handler (index 1) — skip the auth middleware (index 0).
function getHandler(channelStore) {
  const deps = { channelStore };
  const route = playbackTokensFactory(deps);
  return route[1]; // async (req, res) => { ... }
}

async function main() {
  const results = [];

  results.push(await run('returns 404 when channel not found', async () => {
    const handler = getHandler(makeChannelStore(null));
    const res = mockRes();
    await handler(makeReq('arn:aws:ivs:us-east-1:123:channel/missing'), res);
    assert.strictEqual(res._status, 404);
    assert.ok(res._body.error.includes('not found'));
  }));

  results.push(await run('returns token and expiresAt for a valid channel', async () => {
    const handler = getHandler(makeChannelStore({ arn: 'ch-1' }));
    const res = mockRes();
    await handler(makeReq('ch-1', { ttlSeconds: 3600 }), res);
    assert.strictEqual(res._status, 200);
    assert.ok(typeof res._body.token === 'string' && res._body.token.length > 0);
    assert.ok(typeof res._body.expiresAt === 'string');
    assert.ok(!isNaN(Date.parse(res._body.expiresAt)), 'expiresAt should be a valid ISO date');
  }));

  results.push(await run('token contains correct channelArn claim', async () => {
    const arn = 'arn:aws:ivs:us-east-1:000:channel/test';
    const handler = getHandler(makeChannelStore({ arn }));
    const res = mockRes();
    await handler(makeReq(arn, { ttlSeconds: 60 }), res);
    const decoded = jwt.decode(res._body.token);
    assert.strictEqual(decoded.channelArn, arn);
  }));

  results.push(await run('caps ttlSeconds at 86400 (24 hours)', async () => {
    const handler = getHandler(makeChannelStore({ arn: 'ch-cap' }));
    const res = mockRes();
    const before = Date.now();
    await handler(makeReq('ch-cap', { ttlSeconds: 999999 }), res);
    const expiresAt = new Date(res._body.expiresAt).getTime();
    const maxExpected = before + 86400 * 1000 + 2000; // +2s for execution time
    const minExpected = before + 86400 * 1000 - 1000;
    assert.ok(expiresAt <= maxExpected, `expiresAt should be capped at 24h: ${res._body.expiresAt}`);
    assert.ok(expiresAt >= minExpected, `expiresAt should be close to 24h from now`);
  }));

  results.push(await run('auto-generates viewerSession when not in body', async () => {
    const handler = getHandler(makeChannelStore({ arn: 'ch-vs' }));
    const res = mockRes();
    await handler(makeReq('ch-vs', {}), res);
    const decoded = jwt.decode(res._body.token);
    assert.ok(decoded.viewerSession, 'token should have viewerSession');
    assert.ok(decoded.viewerSession.startsWith('viewer-'), `expected viewer- prefix, got: ${decoded.viewerSession}`);
  }));

  results.push(await run('uses provided viewerSession in token', async () => {
    const handler = getHandler(makeChannelStore({ arn: 'ch-vs2' }));
    const res = mockRes();
    await handler(makeReq('ch-vs2', { viewerSession: 'my-viewer-abc' }), res);
    const decoded = jwt.decode(res._body.token);
    assert.strictEqual(decoded.viewerSession, 'my-viewer-abc');
  }));

  results.push(await run('returns 500 when channelStore.get throws', async () => {
    const errStore = { get: async () => { throw new Error('Redis down'); } };
    const handler = getHandler(errStore);
    const res = mockRes();
    await handler(makeReq('ch-err'), res);
    assert.strictEqual(res._status, 500);
    assert.ok(res._body.error.includes('Redis down'));
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
