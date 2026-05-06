'use strict';

/**
 * Unit tests for src/handlers/api/coordinator.js
 *
 *   - POST /nodes/register: delegates to coordinator.registerNode and returns result
 *   - POST /nodes/:nodeId/stats: delegates to coordinator.updateNodeStats and returns result
 *   - GET  /nodes: returns coordinator.getNodes() result
 *   - POST /rooms/assign: delegates to coordinator.assignRoom and returns result
 *   - GET  /rooms/:roomId/node: delegates to coordinator.getRoomNode and returns result
 *   - DELETE /rooms/:roomId: delegates to coordinator.deleteRoom and returns result
 *   - GET  /visualization: returns coordinator.getVisualizationData() result
 *   - GET  /routers: returns coordinator.getAllRouters() result
 *   - GET  /streams: returns coordinator.getAllStreamRoutes() result
 *   - GET  /pipes: returns coordinator.getAllPipeConnections() result
 *   - GET  /health: returns coordinator.getHealthStatus() result
 */

const assert = require('assert');

// The handler uses a module-level express.Router() singleton.
// Clear require.cache before each factory call to get an isolated router.
const COORDINATOR_PATH = require.resolve('../../src/handlers/api/coordinator');
function loadRouter(coordinator) {
  delete require.cache[COORDINATOR_PATH];
  return require('../../src/handlers/api/coordinator')(coordinator);
}

// --- Helpers ---

function makeRes() {
  let body = null;
  const res = {
    json: (data) => { body = data; return res; },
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

function makeCoordinator(overrides = {}) {
  return {
    registerNode: (nodeId, data) => ({ nodeId, ...data, registered: true }),
    updateNodeStats: (nodeId, stats) => ({ nodeId, ...stats, updated: true }),
    getNodes: () => [{ nodeId: 'n1' }],
    assignRoom: (roomId) => ({ roomId, nodeId: 'n1', assigned: true }),
    getRoomNode: (roomId) => ({ roomId, nodeId: 'n1' }),
    deleteRoom: (roomId) => ({ roomId, deleted: true }),
    getVisualizationData: () => ({ nodes: [], edges: [] }),
    getAllRouters: () => [{ id: 'router-1' }],
    getAllStreamRoutes: () => [{ streamId: 's-1' }],
    getAllPipeConnections: () => [{ pipeId: 'pipe-1' }],
    getHealthStatus: () => ({ status: 'healthy', nodeCount: 1 }),
    ...overrides,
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

  results.push(await run('POST /nodes/register: delegates to registerNode and returns result', async () => {
    const coord = makeCoordinator();
    const router = loadRouter(coord);
    const res = dispatch(router, 'POST', '/nodes/register', { nodeId: 'sfu-1', host: '10.0.0.1', port: 3001, capacity: 100 });
    assert.strictEqual(res._body().nodeId, 'sfu-1');
    assert.strictEqual(res._body().registered, true);
    assert.strictEqual(res._body().host, '10.0.0.1');
  }));

  results.push(await run('POST /nodes/:nodeId/stats: delegates to updateNodeStats and returns result', async () => {
    const coord = makeCoordinator();
    const router = loadRouter(coord);
    const res = dispatch(router, 'POST', '/nodes/sfu-1/stats', { roomCount: 5, cpuUsage: 0.3 });
    assert.strictEqual(res._body().nodeId, 'sfu-1');
    assert.strictEqual(res._body().updated, true);
    assert.strictEqual(res._body().roomCount, 5);
  }));

  results.push(await run('GET /nodes: returns coordinator.getNodes() result', async () => {
    const coord = makeCoordinator({ getNodes: () => [{ nodeId: 'a' }, { nodeId: 'b' }] });
    const router = loadRouter(coord);
    const res = dispatch(router, 'GET', '/nodes');
    assert.strictEqual(res._body().length, 2);
    assert.strictEqual(res._body()[0].nodeId, 'a');
  }));

  results.push(await run('POST /rooms/assign: delegates to assignRoom and returns result', async () => {
    const coord = makeCoordinator({ assignRoom: (roomId) => ({ roomId, nodeId: 'best-node', port: 4000 }) });
    const router = loadRouter(coord);
    const res = dispatch(router, 'POST', '/rooms/assign', { roomId: 'room-99' });
    assert.strictEqual(res._body().roomId, 'room-99');
    assert.strictEqual(res._body().nodeId, 'best-node');
  }));

  results.push(await run('GET /rooms/:roomId/node: delegates to getRoomNode and returns result', async () => {
    const coord = makeCoordinator({ getRoomNode: (roomId) => ({ roomId, nodeId: 'node-for-room', port: 3001 }) });
    const router = loadRouter(coord);
    const res = dispatch(router, 'GET', '/rooms/room-42/node');
    assert.strictEqual(res._body().roomId, 'room-42');
    assert.strictEqual(res._body().nodeId, 'node-for-room');
  }));

  results.push(await run('DELETE /rooms/:roomId: delegates to deleteRoom and returns result', async () => {
    const deleted = [];
    const coord = makeCoordinator({ deleteRoom: (roomId) => { deleted.push(roomId); return { roomId, deleted: true }; } });
    const router = loadRouter(coord);
    const res = dispatch(router, 'DELETE', '/rooms/room-del');
    assert.strictEqual(res._body().deleted, true);
    assert.deepStrictEqual(deleted, ['room-del']);
  }));

  results.push(await run('GET /visualization: returns coordinator.getVisualizationData() result', async () => {
    const vizData = { nodes: [{ id: 'n1' }], edges: [{ from: 'n1', to: 'n2' }] };
    const coord = makeCoordinator({ getVisualizationData: () => vizData });
    const router = loadRouter(coord);
    const res = dispatch(router, 'GET', '/visualization');
    assert.deepStrictEqual(res._body(), vizData);
  }));

  results.push(await run('GET /routers: returns coordinator.getAllRouters() result', async () => {
    const routerList = [{ id: 'r1', rtpCapabilities: {} }, { id: 'r2', rtpCapabilities: {} }];
    const coord = makeCoordinator({ getAllRouters: () => routerList });
    const router = loadRouter(coord);
    const res = dispatch(router, 'GET', '/routers');
    assert.strictEqual(res._body().length, 2);
    assert.strictEqual(res._body()[0].id, 'r1');
  }));

  results.push(await run('GET /streams: returns coordinator.getAllStreamRoutes() result', async () => {
    const streams = [{ streamId: 's-1', producerNodeId: 'n1' }];
    const coord = makeCoordinator({ getAllStreamRoutes: () => streams });
    const router = loadRouter(coord);
    const res = dispatch(router, 'GET', '/streams');
    assert.deepStrictEqual(res._body(), streams);
  }));

  results.push(await run('GET /pipes: returns coordinator.getAllPipeConnections() result', async () => {
    const pipes = [{ fromNodeId: 'n1', toNodeId: 'n2', status: 'active' }];
    const coord = makeCoordinator({ getAllPipeConnections: () => pipes });
    const router = loadRouter(coord);
    const res = dispatch(router, 'GET', '/pipes');
    assert.deepStrictEqual(res._body(), pipes);
  }));

  results.push(await run('GET /health: returns coordinator.getHealthStatus() result', async () => {
    const health = { status: 'healthy', nodeCount: 3, roomCount: 12, uptime: 86400 };
    const coord = makeCoordinator({ getHealthStatus: () => health });
    const router = loadRouter(coord);
    const res = dispatch(router, 'GET', '/health');
    assert.deepStrictEqual(res._body(), health);
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
