'use strict';

/**
 * Unit tests for src/handlers/api/signaling.js
 *
 *   - POST /register-sfu: calls addSfuNode and responds with success + nodeId
 *   - POST /select-sfu-node: returns 503 when no node is available
 *   - POST /select-sfu-node: returns 200 with node assignment
 *   - POST /select-sfu-node: increments connection count for selected node
 *   - POST /select-sfu-node: calls addStreamMapping when streamId is present
 *   - POST /select-sfu-node: returns 500 on unexpected error
 *   - GET  /sfu-nodes: returns all nodes as a mapped array
 *   - GET  /sfu-nodes: returns empty array when no nodes registered
 *   - GET  /stream-mappings: returns mapped stream assignments
 *   - GET  /health: reports sfuNodes, activeNodes, and streamMappings counts
 *   - POST /sfu-nodes/:nodeId/status: updates node status and connections
 *   - POST /sfu-nodes/:nodeId/status: returns 404 when node not found
 *   - DELETE /sfu-nodes/:nodeId: removes node and returns success
 *   - DELETE /sfu-nodes/:nodeId: returns 404 when node not found
 */

const assert = require('assert');

// The signaling module uses a module-level express.Router(), so calling the
// factory multiple times stacks route handlers on the same router instance.
// Clear the require cache before each factory call to get a clean router.
const SIGNALING_PATH = require.resolve('../../src/handlers/api/signaling');
function loadRouter(deps) {
  delete require.cache[SIGNALING_PATH];
  return require('../../src/handlers/api/signaling')(deps);
}

// --- Helpers ---

function makeRes() {
  let statusCode = 200;
  let body = null;
  const res = {
    status: (code) => { statusCode = code; return res; },
    json: (data) => { body = data; return res; },
    _status: () => statusCode,
    _body: () => body,
  };
  return res;
}

function dispatch(router, method, url, body = {}) {
  const res = makeRes();
  const req = { method, url, path: url, body, params: {}, query: {} };
  router.handle(req, res, () => {});
  return res;
}

function makeMetricsManager(nodeEntries = []) {
  const nodes = new Map(nodeEntries);
  return {
    addSfuNode: (nodeId, data) => { nodes.set(nodeId, data); },
    selectBestSfuNode: (excludeNodes = []) => {
      for (const [nodeId, node] of nodes) {
        if (!excludeNodes.includes(nodeId) && node.status === 'active') {
          return { nodeId, ...node };
        }
      }
      return null;
    },
    updateSfuNodeConnections: (nodeId, count) => {
      const n = nodes.get(nodeId);
      if (n) n.connections = count;
    },
    getAllSfuNodes: () => [...nodes.entries()],
    getSfuNode: (nodeId) => nodes.get(nodeId) || null,
    removeSfuNode: (nodeId) => {
      const n = nodes.get(nodeId) || null;
      nodes.delete(nodeId);
      return n;
    },
    _nodes: nodes,
  };
}

function makePeerManager(streamEntries = []) {
  const mappings = new Map(streamEntries);
  return {
    addStreamMapping: (streamId, data) => { mappings.set(streamId, data); },
    getAllStreamMappings: () => [...mappings.entries()],
    _mappings: mappings,
  };
}

async function run(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

async function main() {
  const results = [];

  // --- POST /register-sfu ---

  results.push(await run('POST /register-sfu: calls addSfuNode and responds with success', async () => {
    const mm = makeMetricsManager();
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: mm });
    const res = dispatch(router, 'POST', '/register-sfu',
      { nodeId: 'sfu-1', port: 3001, capabilities: ['vp8'] });
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().success, true);
    assert.strictEqual(res._body().nodeId, 'sfu-1');
    assert.ok(mm._nodes.has('sfu-1'), 'addSfuNode should have been called');
    assert.strictEqual(mm._nodes.get('sfu-1').port, 3001);
  }));

  // --- POST /select-sfu-node ---

  results.push(await run('POST /select-sfu-node: returns 503 when no node is available', async () => {
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: makeMetricsManager() });
    const res = dispatch(router, 'POST', '/select-sfu-node', { streamId: 's-1', operation: 'publish' });
    assert.strictEqual(res._status(), 503);
    assert.ok(res._body().error, 'error message should be present');
  }));

  results.push(await run('POST /select-sfu-node: returns 200 with node assignment', async () => {
    const mm = makeMetricsManager([['sfu-a', { port: 4000, connections: 0, status: 'active' }]]);
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: mm });
    const res = dispatch(router, 'POST', '/select-sfu-node', { operation: 'publish' });
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().success, true);
    assert.strictEqual(res._body().nodeId, 'sfu-a');
    assert.strictEqual(res._body().port, 4000);
  }));

  results.push(await run('POST /select-sfu-node: increments connection count for selected node', async () => {
    const mm = makeMetricsManager([['sfu-b', { port: 4001, connections: 3, status: 'active' }]]);
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: mm });
    dispatch(router, 'POST', '/select-sfu-node', {});
    assert.strictEqual(mm._nodes.get('sfu-b').connections, 4, 'connections should increment from 3 to 4');
  }));

  results.push(await run('POST /select-sfu-node: calls addStreamMapping when streamId present', async () => {
    const mm = makeMetricsManager([['sfu-c', { port: 4002, connections: 0, status: 'active' }]]);
    const pm = makePeerManager();
    const router = loadRouter({ peerManager: pm, metricsManager: mm });
    dispatch(router, 'POST', '/select-sfu-node', { streamId: 'stream-xyz', operation: 'subscribe' });
    assert.ok(pm._mappings.has('stream-xyz'), 'stream mapping should be created');
    assert.strictEqual(pm._mappings.get('stream-xyz').nodeId, 'sfu-c');
  }));

  results.push(await run('POST /select-sfu-node: returns 500 on unexpected error', async () => {
    const mm = makeMetricsManager();
    mm.selectBestSfuNode = () => { throw new Error('internal failure'); };
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: mm });
    const res = dispatch(router, 'POST', '/select-sfu-node', {});
    assert.strictEqual(res._status(), 500);
    assert.ok(res._body().error, 'error message should be present');
  }));

  // --- GET /sfu-nodes ---

  results.push(await run('GET /sfu-nodes: returns all nodes as a mapped array', async () => {
    const mm = makeMetricsManager([
      ['node-1', { port: 3001, connections: 1, status: 'active' }],
      ['node-2', { port: 3002, connections: 0, status: 'active' }],
    ]);
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: mm });
    const res = dispatch(router, 'GET', '/sfu-nodes');
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().length, 2);
    assert.strictEqual(res._body()[0].nodeId, 'node-1');
    assert.strictEqual(res._body()[1].nodeId, 'node-2');
  }));

  results.push(await run('GET /sfu-nodes: returns empty array when no nodes registered', async () => {
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: makeMetricsManager() });
    const res = dispatch(router, 'GET', '/sfu-nodes');
    assert.deepStrictEqual(res._body(), []);
  }));

  // --- GET /stream-mappings ---

  results.push(await run('GET /stream-mappings: returns mapped stream assignments', async () => {
    const pm = makePeerManager([['stream-1', { nodeId: 'n1', port: 3001, operation: 'publish' }]]);
    const router = loadRouter({ peerManager: pm, metricsManager: makeMetricsManager() });
    const res = dispatch(router, 'GET', '/stream-mappings');
    assert.strictEqual(res._body().length, 1);
    assert.strictEqual(res._body()[0].streamId, 'stream-1');
    assert.strictEqual(res._body()[0].nodeId, 'n1');
  }));

  // --- GET /health ---

  results.push(await run('GET /health: reports sfuNodes, activeNodes, and streamMappings', async () => {
    const mm = makeMetricsManager([
      ['n1', { port: 3001, connections: 1, status: 'active' }],
      ['n2', { port: 3002, connections: 0, status: 'draining' }],
    ]);
    const pm = makePeerManager([['s1', {}], ['s2', {}]]);
    const router = loadRouter({ peerManager: pm, metricsManager: mm });
    const res = dispatch(router, 'GET', '/health');
    assert.strictEqual(res._body().status, 'healthy');
    assert.strictEqual(res._body().sfuNodes, 2);
    assert.strictEqual(res._body().activeNodes, 1, 'only active-status nodes should be counted');
    assert.strictEqual(res._body().streamMappings, 2);
  }));

  // --- POST /sfu-nodes/:nodeId/status ---

  results.push(await run('POST /sfu-nodes/:nodeId/status: updates node status and connections', async () => {
    const mm = makeMetricsManager([['sfu-x', { port: 3001, connections: 2, status: 'active' }]]);
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: mm });
    const res = dispatch(router, 'POST', '/sfu-nodes/sfu-x/status', { status: 'draining', connections: 10 });
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().success, true);
    assert.strictEqual(mm._nodes.get('sfu-x').status, 'draining');
    assert.strictEqual(mm._nodes.get('sfu-x').connections, 10);
  }));

  results.push(await run('POST /sfu-nodes/:nodeId/status: returns 404 when node not found', async () => {
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: makeMetricsManager() });
    const res = dispatch(router, 'POST', '/sfu-nodes/missing/status', { status: 'active' });
    assert.strictEqual(res._status(), 404);
    assert.ok(res._body().error, 'error message should be present');
  }));

  // --- DELETE /sfu-nodes/:nodeId ---

  results.push(await run('DELETE /sfu-nodes/:nodeId: removes node and returns success', async () => {
    const mm = makeMetricsManager([['sfu-del', { port: 3005, connections: 0, status: 'active' }]]);
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: mm });
    const res = dispatch(router, 'DELETE', '/sfu-nodes/sfu-del');
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().success, true);
    assert.strictEqual(mm._nodes.has('sfu-del'), false, 'node should be removed from the map');
  }));

  results.push(await run('DELETE /sfu-nodes/:nodeId: returns 404 when node not found', async () => {
    const router = loadRouter({ peerManager: makePeerManager(), metricsManager: makeMetricsManager() });
    const res = dispatch(router, 'DELETE', '/sfu-nodes/ghost');
    assert.strictEqual(res._status(), 404);
    assert.ok(res._body().error, 'error message should be present');
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
