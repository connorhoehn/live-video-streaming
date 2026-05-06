'use strict';

/**
 * Unit tests for src/api/channels/timedMetadata.js (the route handler).
 * (The HLS queue logic is separately tested in test/hls/timed-metadata.test.js.)
 *
 *   - 401 when no Authorization header
 *   - 401 when wrong token
 *   - 404 when channel not found
 *   - 503 when timedMetadataQueue is not wired
 *   - 400 when queue.enqueue() throws a validation error
 *   - 202 with {ok, id, startMs, channelArn} on success
 *   - decodes URI-encoded ARN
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
  const res = { _status: 200, _body: null, _text: null, _type: null };
  res.status = (code) => { res._status = code; return res; };
  res.json   = (body) => { res._body = body; return res; };
  res.type   = (t)    => { res._type = t; return res; };
  res.send   = (text) => { res._text = text; return res; };
  return res;
}

function makeReq({ auth = '', params = {}, body = {} } = {}) {
  return { headers: { authorization: auth }, params, body };
}

const { post } = require('../src/api/channels/timedMetadata');

function makeDeps({ channelFound = true, queueWired = true, enqueueResult = null, enqueueThrows = null } = {}) {
  const entry = enqueueResult || { id: 'tm-1', startMs: Date.now() };
  return {
    channelStore: {
      get: async (arn) => channelFound ? { arn, name: 'test' } : null,
    },
    timedMetadataQueue: queueWired ? {
      enqueue: (arn, body) => {
        if (enqueueThrows) throw new Error(enqueueThrows);
        return entry;
      },
    } : null,
  };
}

const ARN = 'arn:aws:ivs:us-east-1:123456789:channel/testChannel';
const ENCODED_ARN = encodeURIComponent(ARN);

async function main() {
  const results = [];

  results.push(await run('timedMetadata handler: 401 when no Authorization header', async () => {
    const deps = makeDeps();
    const req = makeReq({ params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await post(deps)(req, res);
    assert.strictEqual(res._status, 401);
  }));

  results.push(await run('timedMetadata handler: 401 when wrong token', async () => {
    const deps = makeDeps();
    const req = makeReq({ auth: 'Bearer wrong-token', params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await post(deps)(req, res);
    assert.strictEqual(res._status, 401);
  }));

  results.push(await run('timedMetadata handler: 404 when channel not found', async () => {
    const deps = makeDeps({ channelFound: false });
    const req = makeReq({ auth: 'Bearer admin', params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await post(deps)(req, res);
    assert.strictEqual(res._status, 404);
  }));

  results.push(await run('timedMetadata handler: 503 when timedMetadataQueue not wired', async () => {
    const deps = makeDeps({ queueWired: false });
    const req = makeReq({ auth: 'Bearer admin', params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await post(deps)(req, res);
    assert.strictEqual(res._status, 503);
  }));

  results.push(await run('timedMetadata handler: 400 when queue.enqueue() throws', async () => {
    const deps = makeDeps({ enqueueThrows: 'payload must be a string' });
    const req = makeReq({ auth: 'Bearer admin', params: { arn: ENCODED_ARN }, body: { payload: 42 } });
    const res = makeRes();
    await post(deps)(req, res);
    assert.strictEqual(res._status, 400);
    assert.ok(res._text && res._text.includes('payload must be a string'));
  }));

  results.push(await run('timedMetadata handler: 202 with correct shape on success', async () => {
    const entry = { id: 'tm-abc', startMs: 1700000000000 };
    const deps = makeDeps({ enqueueResult: entry });
    const req = makeReq({ auth: 'Bearer admin', params: { arn: ENCODED_ARN }, body: { payload: 'hello' } });
    const res = makeRes();
    await post(deps)(req, res);
    assert.strictEqual(res._status, 202);
    assert.ok(res._body.ok);
    assert.strictEqual(res._body.id, 'tm-abc');
    assert.strictEqual(res._body.startMs, 1700000000000);
    assert.strictEqual(res._body.channelArn, ARN);
  }));

  results.push(await run('timedMetadata handler: decodes URI-encoded ARN in response', async () => {
    const entry = { id: 'tm-2', startMs: 1 };
    const deps = makeDeps({ enqueueResult: entry });
    const req = makeReq({ auth: 'Bearer admin', params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await post(deps)(req, res);
    assert.strictEqual(res._body.channelArn, ARN, 'channelArn in response should be decoded');
  }));

  results.push(await run('timedMetadata handler: 500 on unexpected error', async () => {
    const deps = {
      channelStore: { get: async () => { throw new Error('store crash'); } },
      timedMetadataQueue: null,
    };
    const req = makeReq({ auth: 'Bearer admin', params: { arn: ENCODED_ARN } });
    const res = makeRes();
    await post(deps)(req, res);
    assert.strictEqual(res._status, 500);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
