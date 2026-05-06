'use strict';

/**
 * Unit tests for src/api/streams/createStream.js
 *   - creates a stream entry in the streams Map
 *   - uses streamName from request body when provided
 *   - auto-names the stream when streamName is absent
 *   - generates a unique streamId prefixed with 'stream_'
 *   - calls metricsManager.trackStreamActivity with action='create'
 *   - returns { streamId, name } in the response
 *   - returns 500 on unexpected error
 */

const assert = require('assert');
const createStreamHandler = require('../src/api/streams/createStream');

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

function mockMetrics() {
  const calls = [];
  return {
    nodeId: 'node-1',
    trackStreamActivity: (id, action, meta) => calls.push({ id, action, meta }),
    _calls: calls,
  };
}

async function main() {
  const results = [];

  results.push(await run('creates stream and adds it to the streams Map', async () => {
    const streams = new Map();
    const metrics = mockMetrics();
    const handler = createStreamHandler(streams, metrics);
    const req = { body: { streamName: 'test-stream' }, ip: '127.0.0.1' };
    const res = mockRes();
    await handler(req, res);
    assert.strictEqual(streams.size, 1, 'should have one stream in Map');
    const [, stream] = [...streams.entries()][0];
    assert.strictEqual(stream.name, 'test-stream');
    assert.ok(stream.active);
    assert.ok(stream.producers instanceof Map);
  }));

  results.push(await run('uses streamName from request body', async () => {
    const streams = new Map();
    const handler = createStreamHandler(streams, mockMetrics());
    const res = mockRes();
    await handler({ body: { streamName: 'My Live Show' }, ip: '10.0.0.1' }, res);
    assert.strictEqual(res._body.name, 'My Live Show');
  }));

  results.push(await run('auto-names stream when streamName absent', async () => {
    const streams = new Map();
    const handler = createStreamHandler(streams, mockMetrics());
    const res = mockRes();
    await handler({ body: {}, ip: '10.0.0.1' }, res);
    assert.ok(res._body.name.startsWith('Stream '), `expected "Stream N", got "${res._body.name}"`);
  }));

  results.push(await run('auto-names using stream count when multiple streams exist', async () => {
    const streams = new Map();
    streams.set('existing-1', {});
    streams.set('existing-2', {});
    const handler = createStreamHandler(streams, mockMetrics());
    const res = mockRes();
    await handler({ body: {}, ip: '10.0.0.1' }, res);
    assert.strictEqual(res._body.name, 'Stream 3');
  }));

  results.push(await run('streamId is prefixed with stream_ and is unique', async () => {
    const streams = new Map();
    const metrics = mockMetrics();
    const handler = createStreamHandler(streams, metrics);
    const res1 = mockRes();
    const res2 = mockRes();
    await handler({ body: {}, ip: '127.0.0.1' }, res1);
    await handler({ body: {}, ip: '127.0.0.1' }, res2);
    assert.ok(res1._body.streamId.startsWith('stream_'));
    assert.ok(res2._body.streamId.startsWith('stream_'));
    assert.notStrictEqual(res1._body.streamId, res2._body.streamId, 'IDs should be unique');
  }));

  results.push(await run('calls metricsManager.trackStreamActivity with action=create', async () => {
    const streams = new Map();
    const metrics = mockMetrics();
    const handler = createStreamHandler(streams, metrics);
    const res = mockRes();
    await handler({ body: { streamName: 'track-test' }, ip: '1.2.3.4' }, res);
    assert.strictEqual(metrics._calls.length, 1);
    assert.strictEqual(metrics._calls[0].action, 'create');
    assert.strictEqual(metrics._calls[0].id, res._body.streamId);
    assert.strictEqual(metrics._calls[0].meta.clientIp, '1.2.3.4');
  }));

  results.push(await run('falls back to connection.remoteAddress when req.ip absent', async () => {
    const streams = new Map();
    const metrics = mockMetrics();
    const handler = createStreamHandler(streams, metrics);
    const res = mockRes();
    await handler({ body: {}, connection: { remoteAddress: '5.6.7.8' } }, res);
    assert.strictEqual(metrics._calls[0].meta.clientIp, '5.6.7.8');
  }));

  results.push(await run('returns 200 with streamId and name', async () => {
    const streams = new Map();
    const handler = createStreamHandler(streams, mockMetrics());
    const res = mockRes();
    await handler({ body: { streamName: 'resp-test' }, ip: '127.0.0.1' }, res);
    assert.strictEqual(res._status, 200);
    assert.ok(res._body.streamId, 'response should include streamId');
    assert.strictEqual(res._body.name, 'resp-test');
  }));

  results.push(await run('returns 500 when metricsManager throws', async () => {
    const streams = new Map();
    const badMetrics = {
      nodeId: 'node-x',
      trackStreamActivity: () => { throw new Error('metrics down'); },
    };
    const handler = createStreamHandler(streams, badMetrics);
    const res = mockRes();
    await handler({ body: {}, ip: '127.0.0.1' }, res);
    assert.strictEqual(res._status, 500);
    assert.ok(res._body.error.includes('metrics down'));
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
