/**
 * Unit tests for GET /api/streams (QoE snapshot endpoint).
 *
 * Validates:
 *   1. Happy path: collector initialized → 200 + JSON with node/streams/pipedStreams
 *   2. Missing collector → 503 + error JSON
 *   3. getNodeStats()/getStreamStats()/getPipeStats() throws → 500 + error JSON
 *   4. Response structure validation (node, streams, pipedStreams keys present)
 */

const assert = require('assert');
const qoeStreamsHandler = require('../src/api/qoeStreams');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.headersSent = true; return this; },
  };
  return res;
}

function makeReq() {
  return { method: 'GET', url: '/api/streams' };
}

function mockCollector({ nodeStats = {}, streamStats = {}, pipeStats = {} } = {}) {
  return {
    getNodeStats() { return nodeStats; },
    getStreamStats() { return streamStats; },
    getPipeStats() { return pipeStats; },
  };
}

function mockCollectorThrows(method) {
  const collector = mockCollector();
  collector[method] = () => { throw new Error(`${method} threw`); };
  return collector;
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function run() {
  console.log('  ✓ returns 200 + JSON with node/streams/pipedStreams when collector initialized');
  {
    const collector = mockCollector({
      nodeStats: { cpu: 50, memory: 1024 },
      streamStats: { active: 10, total: 50 },
      pipeStats: { piped: 5, dropped: 0 },
    });
    const handler = qoeStreamsHandler({ qoeCollector: collector });
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.headersSent, 'response should be sent');
    assert.ok(res.body, 'response body should exist');
    assert.deepStrictEqual(res.body.node, { cpu: 50, memory: 1024 });
    assert.deepStrictEqual(res.body.streams, { active: 10, total: 50 });
    assert.deepStrictEqual(res.body.pipedStreams, { piped: 5, dropped: 0 });
  }

  console.log('  ✓ returns 503 when qoeCollector is null');
  {
    const handler = qoeStreamsHandler({ qoeCollector: null });
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res.statusCode, 503);
    assert.ok(res.headersSent, 'response should be sent');
    assert.strictEqual(res.body.error, 'qoeCollector not initialized');
  }

  console.log('  ✓ returns 503 when qoeCollector is undefined');
  {
    const handler = qoeStreamsHandler({});
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res.statusCode, 503);
    assert.ok(res.headersSent, 'response should be sent');
    assert.strictEqual(res.body.error, 'qoeCollector not initialized');
  }

  console.log('  ✓ returns 500 when getNodeStats() throws');
  {
    const collector = mockCollectorThrows('getNodeStats');
    const handler = qoeStreamsHandler({ qoeCollector: collector });
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.headersSent, 'response should be sent');
    assert.strictEqual(res.body.error, 'getNodeStats threw');
  }

  console.log('  ✓ returns 500 when getStreamStats() throws');
  {
    const collector = mockCollectorThrows('getStreamStats');
    const handler = qoeStreamsHandler({ qoeCollector: collector });
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.headersSent, 'response should be sent');
    assert.strictEqual(res.body.error, 'getStreamStats threw');
  }

  console.log('  ✓ returns 500 when getPipeStats() throws');
  {
    const collector = mockCollectorThrows('getPipeStats');
    const handler = qoeStreamsHandler({ qoeCollector: collector });
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res.statusCode, 500);
    assert.ok(res.headersSent, 'response should be sent');
    assert.strictEqual(res.body.error, 'getPipeStats threw');
  }

  console.log('  ✓ response contains all expected keys (node, streams, pipedStreams)');
  {
    const collector = mockCollector({
      nodeStats: { uptime: 3600 },
      streamStats: { count: 42 },
      pipeStats: { total: 7 },
    });
    const handler = qoeStreamsHandler({ qoeCollector: collector });
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.body.hasOwnProperty('node'), 'response should have node key');
    assert.ok(res.body.hasOwnProperty('streams'), 'response should have streams key');
    assert.ok(res.body.hasOwnProperty('pipedStreams'), 'response should have pipedStreams key');
    assert.strictEqual(Object.keys(res.body).length, 3, 'response should have exactly 3 keys');
  }

  console.log('  ✓ returns empty objects when collector returns empty stats');
  {
    const collector = mockCollector({
      nodeStats: {},
      streamStats: {},
      pipeStats: {},
    });
    const handler = qoeStreamsHandler({ qoeCollector: collector });
    const req = makeReq();
    const res = makeRes();

    handler(req, res);

    assert.strictEqual(res.statusCode, 200);
    assert.ok(res.headersSent, 'response should be sent');
    assert.deepStrictEqual(res.body.node, {});
    assert.deepStrictEqual(res.body.streams, {});
    assert.deepStrictEqual(res.body.pipedStreams, {});
  }

  console.log('api-qoe-streams.test.js: passed');
  console.log('\n========================================');
  console.log('Results: 1/1 passed');
  console.log('========================================');
}

run().catch(err => {
  console.error('api-qoe-streams.test.js: FAILED');
  console.error(err);
  process.exit(1);
});
