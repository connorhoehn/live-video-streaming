/**
 * Unit tests for src/api/endpoints.js
 *
 * Tests the GET /api/endpoints cluster member discovery endpoint. Used by browser
 * clients to discover healthy SFU nodes for WHIP/WHEP load balancing. Operator-visible
 * cluster topology surface.
 *
 * Validates:
 *   1. buildSelfUrl() with various headers (Host, x-forwarded-proto, protocol)
 *   2. Happy path: redisMesh connected, returns merged list with self + cluster nodes
 *   3. Fallback: no redisMesh → returns single self entry
 *   4. Fallback: redisMesh disconnected → returns single self entry
 *   5. Fallback: redisMesh returns empty nodes → returns single self entry
 *   6. Self-entry construction (connections from peerManager, cpu from metricsManager)
 *   7. Self-entry merge logic (self not in Redis, self already in Redis)
 *   8. Error handling: exception during redisMesh.getActiveNodes() returns 500
 *
 * hub#944
 */

const assert = require('assert');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeRes() {
  let body = null;
  let statusCode = 200;
  const res = {
    status(code) { statusCode = code; return this; },
    json(obj) { body = obj; return this; },
    getBody() { return body; },
    getStatus() { return statusCode; },
  };
  return res;
}

function makeReq({ protocol = 'http', headers = {}, host = 'localhost:3001' } = {}) {
  const defaultHeaders = { host, ...headers };
  return { protocol, headers: defaultHeaders };
}

function makeDeps({
  nodeId = 'sfu-test-1',
  redisMesh = null,
  peerManager = null,
  metricsManager = null
} = {}) {
  return { nodeId, redisMesh, peerManager, metricsManager };
}

function makeRedisMesh({ connected = true, nodes = [] } = {}) {
  return {
    connected,
    async getActiveNodes() {
      return nodes;
    }
  };
}

function makePeerManager({ activePeerCount = 0 } = {}) {
  return {
    getActivePeerCount() { return activePeerCount; }
  };
}

function makeMetricsManager({ cpuLoad = 0 } = {}) {
  return {
    getMetrics() {
      return { nodeStats: { load: cpuLoad } };
    }
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

const waitForAsync = () => new Promise(resolve => setImmediate(resolve));

async function run() {
  let endpointsHandler;

  console.log('  ✓ returns single self entry when no redisMesh');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({ nodeId: 'sfu-1' });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].nodeId, 'sfu-1');
    assert.strictEqual(body[0].url, 'http://localhost:3001');
    assert.strictEqual(body[0].self, true);
    assert.strictEqual(body[0].healthy, true);
  }

  console.log('  ✓ returns single self entry when redisMesh disconnected');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({
      nodeId: 'sfu-1',
      redisMesh: makeRedisMesh({ connected: false })
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].nodeId, 'sfu-1');
    assert.strictEqual(body[0].self, true);
  }

  console.log('  ✓ returns single self entry when redisMesh returns empty nodes');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({
      nodeId: 'sfu-1',
      redisMesh: makeRedisMesh({ connected: true, nodes: [] })
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].nodeId, 'sfu-1');
    assert.strictEqual(body[0].self, true);
  }

  console.log('  ✓ returns merged list when redisMesh returns nodes');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const nodes = [
      { id: 'sfu-1', host: '10.0.1.5', port: 3001, rooms: 2, participants: 3 },
      { id: 'sfu-2', host: '10.0.1.6', port: 3001, rooms: 1, participants: 5 }
    ];
    const deps = makeDeps({
      nodeId: 'sfu-1',
      redisMesh: makeRedisMesh({ connected: true, nodes })
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body.length, 2);
    // sfu-1 should use browser-reachable URL
    const sfu1 = body.find(n => n.nodeId === 'sfu-1');
    assert.strictEqual(sfu1.url, 'http://localhost:3001');
    assert.strictEqual(sfu1.self, true);
    assert.strictEqual(sfu1.connections, 5); // rooms + participants
    // sfu-2 should use direct URL
    const sfu2 = body.find(n => n.nodeId === 'sfu-2');
    assert.strictEqual(sfu2.url, 'http://10.0.1.6:3001');
    assert.strictEqual(sfu2.self, false);
    assert.strictEqual(sfu2.connections, 6);
  }

  console.log('  ✓ prepends self when not in Redis nodes list');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const nodes = [
      { id: 'sfu-2', host: '10.0.1.6', port: 3001, rooms: 0, participants: 0 },
      { id: 'sfu-3', host: '10.0.1.7', port: 3001, rooms: 0, participants: 0 }
    ];
    const deps = makeDeps({
      nodeId: 'sfu-1',
      redisMesh: makeRedisMesh({ connected: true, nodes })
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body.length, 3);
    assert.strictEqual(body[0].nodeId, 'sfu-1');
    assert.strictEqual(body[0].self, true);
    assert.strictEqual(body[1].nodeId, 'sfu-2');
    assert.strictEqual(body[2].nodeId, 'sfu-3');
  }

  console.log('  ✓ self entry includes connections from peerManager');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({
      nodeId: 'sfu-1',
      peerManager: makePeerManager({ activePeerCount: 42 })
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].connections, 42);
  }

  console.log('  ✓ self entry defaults connections to 0 when no peerManager');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({ nodeId: 'sfu-1' });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].connections, 0);
  }

  console.log('  ✓ self entry includes cpu from metricsManager');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({
      nodeId: 'sfu-1',
      metricsManager: makeMetricsManager({ cpuLoad: 35.5 })
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].cpu, 35.5);
  }

  console.log('  ✓ self entry defaults cpu to 0 when no metricsManager');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({ nodeId: 'sfu-1' });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].cpu, 0);
  }

  console.log('  ✓ self entry defaults cpu to 0 when metricsManager.getMetrics() throws');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({
      nodeId: 'sfu-1',
      metricsManager: {
        getMetrics() { throw new Error('metrics unavailable'); }
      }
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].cpu, 0);
  }

  console.log('  ✓ buildSelfUrl uses Host header');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({ nodeId: 'sfu-1' });
    const handler = endpointsHandler(deps);
    const req = makeReq({ headers: { host: 'my-cluster.example.com' } });
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].url, 'http://my-cluster.example.com');
  }

  console.log('  ✓ buildSelfUrl uses x-forwarded-proto header');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({ nodeId: 'sfu-1' });
    const handler = endpointsHandler(deps);
    const req = makeReq({
      protocol: 'http',
      headers: {
        host: 'my-cluster.example.com',
        'x-forwarded-proto': 'https'
      }
    });
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].url, 'https://my-cluster.example.com');
  }

  console.log('  ✓ buildSelfUrl handles x-forwarded-proto with comma-separated values');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({ nodeId: 'sfu-1' });
    const handler = endpointsHandler(deps);
    const req = makeReq({
      protocol: 'http',
      headers: {
        host: 'my-cluster.example.com',
        'x-forwarded-proto': 'https, http'
      }
    });
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].url, 'https://my-cluster.example.com');
  }

  console.log('  ✓ buildSelfUrl falls back to req.protocol');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({ nodeId: 'sfu-1' });
    const handler = endpointsHandler(deps);
    const req = makeReq({
      protocol: 'https',
      headers: { host: 'my-cluster.example.com' }
    });
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].url, 'https://my-cluster.example.com');
  }

  console.log('  ✓ buildSelfUrl defaults to http when no protocol');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({ nodeId: 'sfu-1' });
    const handler = endpointsHandler(deps);
    const req = { headers: { host: 'localhost:3001' } }; // no protocol field
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].url, 'http://localhost:3001');
  }

  console.log('  ✓ buildSelfUrl defaults Host to localhost when missing');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({ nodeId: 'sfu-1' });
    const handler = endpointsHandler(deps);
    const req = { protocol: 'http', headers: {} }; // no host header
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.strictEqual(body[0].url, 'http://localhost');
  }

  console.log('  ✓ returns 500 when redisMesh.getActiveNodes() throws');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const deps = makeDeps({
      nodeId: 'sfu-1',
      redisMesh: {
        connected: true,
        async getActiveNodes() {
          throw new Error('Redis connection lost');
        }
      }
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res.getStatus(), 500);
    const body = res.getBody();
    assert.strictEqual(body.error, 'Redis connection lost');
  }

  console.log('  ✓ cluster nodes have cpu:0 (placeholder for future load reporting)');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const nodes = [
      { id: 'sfu-2', host: '10.0.1.6', port: 3001, rooms: 0, participants: 0 }
    ];
    const deps = makeDeps({
      nodeId: 'sfu-1',
      redisMesh: makeRedisMesh({ connected: true, nodes })
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    const sfu2 = body.find(n => n.nodeId === 'sfu-2');
    assert.strictEqual(sfu2.cpu, 0);
  }

  console.log('  ✓ cluster nodes all have healthy:true');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const nodes = [
      { id: 'sfu-1', host: '10.0.1.5', port: 3001, rooms: 0, participants: 0 },
      { id: 'sfu-2', host: '10.0.1.6', port: 3001, rooms: 0, participants: 0 }
    ];
    const deps = makeDeps({
      nodeId: 'sfu-1',
      redisMesh: makeRedisMesh({ connected: true, nodes })
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    assert.ok(body.every(n => n.healthy === true));
  }

  console.log('  ✓ only one entry has self:true in merged list');
  {
    delete require.cache[require.resolve('../src/api/endpoints.js')];
    endpointsHandler = require('../src/api/endpoints.js');
    const nodes = [
      { id: 'sfu-1', host: '10.0.1.5', port: 3001, rooms: 0, participants: 0 },
      { id: 'sfu-2', host: '10.0.1.6', port: 3001, rooms: 0, participants: 0 }
    ];
    const deps = makeDeps({
      nodeId: 'sfu-1',
      redisMesh: makeRedisMesh({ connected: true, nodes })
    });
    const handler = endpointsHandler(deps);
    const req = makeReq();
    const res = makeRes();
    await handler(req, res);
    const body = res.getBody();
    const selfCount = body.filter(n => n.self === true).length;
    assert.strictEqual(selfCount, 1);
  }

  console.log('api/endpoints.js: passed');
}

run().then(() => {
  console.log('\n========================================');
  console.log('Results: 1/1 passed');
  console.log('========================================');
}).catch(err => {
  console.error('Test failed:', err);
  process.exit(1);
});
