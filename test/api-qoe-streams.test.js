/**
 * Unit tests for src/api/qoeStreams.js — QoE stream snapshot endpoint.
 *
 * Validates:
 *   1. Happy path: collector initialized → 200 + JSON with node/streams/pipedStreams
 *   2. Missing collector → 503 + error JSON
 *   3. Null collector → 503 + error JSON
 *   4. getNodeStats() throws → 500 + error JSON
 *   5. getStreamStats() throws → 500 + error JSON
 *   6. getPipeStats() throws → 500 + error JSON
 *   7. Response structure validation (node, streams, pipedStreams keys present)
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const makeQoeStreamsHandler = require('../src/api/qoeStreams');

// ── Test helpers ─────────────────────────────────────────────────────────────

function makeMockResponse() {
  let statusCode = 200;
  let body = null;

  return {
    status(code) {
      statusCode = code;
      return this;
    },
    json(data) {
      body = data;
      return this;
    },
    getStatus: () => statusCode,
    getBody: () => body
  };
}

function makeMockRequest() {
  return {};
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('src/api/qoeStreams.js', () => {
  it('returns 200 + JSON with node/streams/pipedStreams when collector initialized', () => {
    const mockCollector = {
      getNodeStats: () => ({ nodeId: 'test-node', uptime: 12345 }),
      getStreamStats: () => [{ producerId: 'p1', kind: 'video' }],
      getPipeStats: () => [{ pipeId: 'pipe-1', source: 'p1', target: 'c1' }]
    };
    const handler = makeQoeStreamsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    handler(req, res);

    assert.strictEqual(res.getStatus(), 200);
    const body = res.getBody();
    assert.strictEqual(typeof body, 'object');
    assert.deepStrictEqual(body.node, { nodeId: 'test-node', uptime: 12345 });
    assert.deepStrictEqual(body.streams, [{ producerId: 'p1', kind: 'video' }]);
    assert.deepStrictEqual(body.pipedStreams, [{ pipeId: 'pipe-1', source: 'p1', target: 'c1' }]);
  });

  it('returns 503 when qoeCollector not initialized', () => {
    const handler = makeQoeStreamsHandler({});
    const req = makeMockRequest();
    const res = makeMockResponse();

    handler(req, res);

    assert.strictEqual(res.getStatus(), 503);
    assert.deepStrictEqual(res.getBody(), { error: 'qoeCollector not initialized' });
  });

  it('returns 503 when qoeCollector is null', () => {
    const handler = makeQoeStreamsHandler({ qoeCollector: null });
    const req = makeMockRequest();
    const res = makeMockResponse();

    handler(req, res);

    assert.strictEqual(res.getStatus(), 503);
    assert.deepStrictEqual(res.getBody(), { error: 'qoeCollector not initialized' });
  });

  it('returns 500 when getNodeStats() throws', () => {
    const mockCollector = {
      getNodeStats: () => { throw new Error('node stats error'); },
      getStreamStats: () => [],
      getPipeStats: () => []
    };
    const handler = makeQoeStreamsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    handler(req, res);

    assert.strictEqual(res.getStatus(), 500);
    assert.deepStrictEqual(res.getBody(), { error: 'node stats error' });
  });

  it('returns 500 when getStreamStats() throws', () => {
    const mockCollector = {
      getNodeStats: () => ({ nodeId: 'test' }),
      getStreamStats: () => { throw new Error('stream stats error'); },
      getPipeStats: () => []
    };
    const handler = makeQoeStreamsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    handler(req, res);

    assert.strictEqual(res.getStatus(), 500);
    assert.deepStrictEqual(res.getBody(), { error: 'stream stats error' });
  });

  it('returns 500 when getPipeStats() throws', () => {
    const mockCollector = {
      getNodeStats: () => ({ nodeId: 'test' }),
      getStreamStats: () => [],
      getPipeStats: () => { throw new Error('pipe stats error'); }
    };
    const handler = makeQoeStreamsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    handler(req, res);

    assert.strictEqual(res.getStatus(), 500);
    assert.deepStrictEqual(res.getBody(), { error: 'pipe stats error' });
  });

  it('includes all three keys in response structure', () => {
    const mockCollector = {
      getNodeStats: () => ({}),
      getStreamStats: () => [],
      getPipeStats: () => []
    };
    const handler = makeQoeStreamsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    handler(req, res);

    assert.strictEqual(res.getStatus(), 200);
    const body = res.getBody();
    assert.ok('node' in body, 'Response should have "node" key');
    assert.ok('streams' in body, 'Response should have "streams" key');
    assert.ok('pipedStreams' in body, 'Response should have "pipedStreams" key');
  });

  it('handles empty arrays in collector response', () => {
    const mockCollector = {
      getNodeStats: () => ({ nodeId: 'empty-test' }),
      getStreamStats: () => [],
      getPipeStats: () => []
    };
    const handler = makeQoeStreamsHandler({ qoeCollector: mockCollector });
    const req = makeMockRequest();
    const res = makeMockResponse();

    handler(req, res);

    assert.strictEqual(res.getStatus(), 200);
    const body = res.getBody();
    assert.deepStrictEqual(body.streams, []);
    assert.deepStrictEqual(body.pipedStreams, []);
  });
});
