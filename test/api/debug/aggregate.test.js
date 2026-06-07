/**
 * Unit tests for src/api/debug/aggregate.js — multi-source cross-pod
 * `/api/debug/state` aggregator.
 *
 * The handler enumerates nodes from three sources (clusterAdapter,
 * coordination, redisMesh), dedups by id, ensures the local pod is in
 * the set, then fans out a per-node fetch of `/api/debug/state` and
 * stitches the results. Operators hit this during cross-pod debugging
 * to compare what every pod thinks the cluster looks like, in one go.
 *
 * These tests pin:
 *   - Per-source enumeration + id/host/port fallbacks
 *   - Per-source try/catch isolation (one source erroring does not block
 *     the others)
 *   - Dedup precedence (first-seen wins) across sources
 *   - Self-inclusion when local nodeId is absent from every source
 *   - The Promise.allSettled fulfilled/rejected → {nodeId, self, ...} OR
 *     {nodeId, self, error} envelope
 *   - The remote http.request path: success JSON, invalid-JSON, timeout,
 *     transport error
 *
 * Self-fetch uses global.fetch — stubbed per test. Remote-fetch uses
 * a real localhost http.Server so the http.request path is exercised
 * end-to-end.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');

const handler = require('../../../src/api/debug/aggregate');

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

function makeReq() {
  return {};
}

function makeRes() {
  let statusCode = 200;
  let body = null;
  return {
    status(c) {
      statusCode = c;
      return this;
    },
    json(d) {
      body = d;
      return this;
    },
    get _status() {
      return statusCode;
    },
    get _body() {
      return body;
    },
  };
}

function startUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port, host: '127.0.0.1' });
    });
  });
}

function stopUpstream(server) {
  return new Promise((resolve) => server.close(() => resolve()));
}

// Stub global.fetch so the self-path doesn't actually hit the network.
// Returns { restore, calls } so tests can assert what was requested.
function stubFetch(fakeImpl) {
  const real = global.fetch;
  const calls = [];
  global.fetch = (url, opts) => {
    calls.push({ url, opts });
    return fakeImpl(url, opts);
  };
  return {
    calls,
    restore() {
      global.fetch = real;
    },
  };
}

// Open then immediately close a localhost server so we know its port is
// not bound — http.request to it gets ECONNREFUSED instantly rather than
// waiting for the 3s timeout. Tests that only care about node-enumeration
// logic (not the remote-fetch result) can point their fake remote hosts
// here to keep wall-clock down.
async function reserveClosedLocalhostPort() {
  const upstream = await startUpstream(() => {});
  const port = upstream.port;
  await stopUpstream(upstream.server);
  return port;
}

// ---------------------------------------------------------------
// Tests — node enumeration / dedup / self-inclusion (no network)
// ---------------------------------------------------------------

describe('GET /api/debug/aggregate — node enumeration & dedup', () => {
  let savedEnv;
  let fetchStub;
  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.NODE_ID = 'sfu-local';
    process.env.PORT = '8080';
    delete process.env.POD_IP;
  });
  afterEach(() => {
    if (fetchStub) {
      fetchStub.restore();
      fetchStub = null;
    }
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    for (const k of Object.keys(savedEnv)) {
      process.env[k] = savedEnv[k];
    }
  });

  it('clusterAdapter.getAliveNodes() — uses id, falls back to nodeId; host falls back to address; port defaults 3001', async () => {
    // Stub fetch to return immediately so we can inspect the urls.
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({ marker: 'self' }) }));
    // Closed port → ECONNREFUSED instantly for the non-self remote (we only
    // care about enumeration logic here, not the fetch result).
    const deadPort = await reserveClosedLocalhostPort();
    const deps = {
      clusterAdapter: {
        getAliveNodes: () => [
          { id: 'sfu-local', host: '127.0.0.1' }, // host present, port default
          { nodeId: 'sfu-x', address: '127.0.0.1', port: deadPort }, // nodeId + address fallbacks
        ],
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);

    // Self (sfu-local) was found in clusterAdapter → self-fetch via global.fetch.
    assert.equal(fetchStub.calls.length, 1);
    assert.match(fetchStub.calls[0].url, /^http:\/\/127\.0\.0\.1:8080\/api\/debug\/state$/);
    // Aggregate body lists both nodes (sfu-x is remote-unreachable so it errors).
    const ids = res._body.nodes.map((n) => n.nodeId).sort();
    assert.deepEqual(ids, ['sfu-local', 'sfu-x']);
  });

  it('coordination.getMembers() only queried when isConnected() is true', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    let queried = 0;
    const deps = {
      coordination: {
        isConnected: () => false,
        getMembers: async () => {
          queried += 1;
          return [{ id: 'sfu-coord' }];
        },
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);
    assert.equal(queried, 0, 'getMembers must not be called when not connected');
    // Only self ends up in the list.
    assert.deepEqual(
      res._body.nodes.map((n) => n.nodeId),
      ['sfu-local']
    );
  });

  it('coordination errors are swallowed silently — other sources still surveyed', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const deadPort = await reserveClosedLocalhostPort();
    const deps = {
      coordination: {
        isConnected: () => true,
        getMembers: async () => {
          throw new Error('coord blew up');
        },
      },
      redisMesh: {
        connected: true,
        getActiveNodes: async () => [{ id: 'sfu-redis', host: '127.0.0.1', port: deadPort }],
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);
    const ids = res._body.nodes.map((n) => n.nodeId).sort();
    assert.deepEqual(ids, ['sfu-local', 'sfu-redis']);
  });

  it('redisMesh errors are swallowed silently — other sources still surveyed', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const deadPort = await reserveClosedLocalhostPort();
    const deps = {
      coordination: {
        isConnected: () => true,
        getMembers: async () => [{ id: 'sfu-coord', host: '127.0.0.1', port: deadPort }],
      },
      redisMesh: {
        connected: true,
        getActiveNodes: async () => {
          throw new Error('redis blew up');
        },
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);
    const ids = res._body.nodes.map((n) => n.nodeId).sort();
    assert.deepEqual(ids, ['sfu-coord', 'sfu-local']);
  });

  it('redisMesh is skipped entirely when .connected is false', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    let queried = 0;
    const deps = {
      redisMesh: {
        connected: false,
        getActiveNodes: async () => {
          queried += 1;
          return [{ id: 'sfu-redis' }];
        },
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);
    assert.equal(queried, 0);
  });

  it('dedup across all three sources — first-seen id wins', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const deadPort = await reserveClosedLocalhostPort();
    const deps = {
      clusterAdapter: {
        getAliveNodes: () => [{ id: 'sfu-A', host: '127.0.0.1', port: deadPort }],
      },
      coordination: {
        isConnected: () => true,
        getMembers: async () => [
          { id: 'sfu-A', host: '127.0.0.1', port: deadPort }, // dup → skipped
          { id: 'sfu-B', host: '127.0.0.1', port: deadPort },
        ],
      },
      redisMesh: {
        connected: true,
        getActiveNodes: async () => [
          { id: 'sfu-A', host: '127.0.0.1', port: deadPort }, // dup → skipped
          { id: 'sfu-B', host: '127.0.0.1', port: deadPort }, // dup → skipped
          { id: 'sfu-C', host: '127.0.0.1', port: deadPort },
        ],
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);
    const ids = res._body.nodes.map((n) => n.nodeId).sort();
    assert.deepEqual(ids, ['sfu-A', 'sfu-B', 'sfu-C', 'sfu-local']);
  });

  it('drops node entries without id/nodeId', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const deps = {
      clusterAdapter: {
        getAliveNodes: () => [
          { id: 'sfu-A' },
          { host: 'no-id-here' }, // skipped
          { nodeId: 'sfu-B' }, // nodeId fallback survives
        ],
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);
    const ids = res._body.nodes.map((n) => n.nodeId).sort();
    assert.deepEqual(ids, ['sfu-A', 'sfu-B', 'sfu-local']);
  });

  it('self-inclusion: appends local nodeId when not in any source (uses POD_IP env)', async () => {
    process.env.POD_IP = '10.7.7.7';
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({ ok: true }) }));
    const res = makeRes();
    await handler({})(makeReq(), res);
    const self = res._body.nodes.find((n) => n.nodeId === 'sfu-local');
    assert.ok(self, 'local node must be included');
    assert.equal(self.self, true);
    assert.equal(self.ok, true, 'self entry spreads fetched data');
  });

  it('self-inclusion: when local nodeId is already in clusterAdapter, do not duplicate', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const deps = {
      clusterAdapter: {
        getAliveNodes: () => [{ id: 'sfu-local', host: '10.0.0.1' }],
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);
    const locals = res._body.nodes.filter((n) => n.nodeId === 'sfu-local');
    assert.equal(locals.length, 1, 'self must not be added twice');
    assert.equal(locals[0].self, true);
  });

  it('nodeId env fallback to deps.nodeId, then "unknown"', async () => {
    delete process.env.NODE_ID;
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const res1 = makeRes();
    await handler({ nodeId: 'sfu-via-deps' })(makeReq(), res1);
    assert.equal(res1._body.nodes[0].nodeId, 'sfu-via-deps');

    const res2 = makeRes();
    await handler({})(makeReq(), res2);
    assert.equal(res2._body.nodes[0].nodeId, 'unknown');
  });

  it('top-level envelope: ts is a number, nodes is an array', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const res = makeRes();
    await handler({})(makeReq(), res);
    assert.equal(typeof res._body.ts, 'number');
    assert.ok(Array.isArray(res._body.nodes));
  });
});

// ---------------------------------------------------------------
// Tests — fetched-state envelope shape
// ---------------------------------------------------------------

describe('GET /api/debug/aggregate — per-node fetch envelope', () => {
  let savedEnv;
  let fetchStub;
  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.NODE_ID = 'sfu-local';
    process.env.PORT = '8080';
    delete process.env.POD_IP;
  });
  afterEach(() => {
    if (fetchStub) {
      fetchStub.restore();
      fetchStub = null;
    }
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    for (const k of Object.keys(savedEnv)) {
      process.env[k] = savedEnv[k];
    }
  });

  it('successful self-fetch is spread onto the node entry with self:true', async () => {
    fetchStub = stubFetch(() =>
      Promise.resolve({
        json: () => Promise.resolve({ rooms: 3, producers: 7 }),
      })
    );
    const res = makeRes();
    await handler({})(makeReq(), res);
    const self = res._body.nodes.find((n) => n.self === true);
    assert.ok(self);
    assert.equal(self.rooms, 3);
    assert.equal(self.producers, 7);
  });

  it('rejected self-fetch yields {nodeId, self, error}', async () => {
    fetchStub = stubFetch(() => Promise.reject(new Error('fetch network error')));
    const res = makeRes();
    await handler({})(makeReq(), res);
    const self = res._body.nodes.find((n) => n.self === true);
    assert.equal(self.error, 'fetch network error');
    // The local id is still surfaced for the operator.
    assert.equal(self.nodeId, 'sfu-local');
  });

  it('rejected fetch with non-Error reason falls back to "unreachable"', async () => {
    // The source: `r.reason?.message || 'unreachable'`. A string rejection
    // has no .message, so the fallback fires.
    fetchStub = stubFetch(() => Promise.reject('no message here'));
    const res = makeRes();
    await handler({})(makeReq(), res);
    const self = res._body.nodes.find((n) => n.self === true);
    assert.equal(self.error, 'unreachable');
  });

  it('non-self successful remote → {nodeId, self:false, ...data}', async () => {
    // The "remote" node here actually points at a real local upstream
    // serving JSON. We rely on the helper's http.request path.
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const upstream = await startUpstream((req, res) => {
      assert.equal(req.method, 'GET');
      assert.equal(req.url, '/api/debug/state');
      assert.equal(req.headers['x-sfu-proxied'], '1');
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ rooms: 9, version: 'v0.42' }));
    });
    try {
      const deps = {
        clusterAdapter: {
          getAliveNodes: () => [{ id: 'sfu-remote', host: upstream.host, port: upstream.port }],
        },
      };
      const res = makeRes();
      await handler(deps)(makeReq(), res);
      const remote = res._body.nodes.find((n) => n.nodeId === 'sfu-remote');
      assert.equal(remote.self, false);
      assert.equal(remote.rooms, 9);
      assert.equal(remote.version, 'v0.42');
    } finally {
      await stopUpstream(upstream.server);
    }
  });

  it('remote upstream returns non-JSON → "invalid JSON from <id>" error', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const upstream = await startUpstream((req, res) => {
      res.statusCode = 200;
      res.end('definitely not json');
    });
    try {
      const deps = {
        clusterAdapter: {
          getAliveNodes: () => [{ id: 'sfu-junk', host: upstream.host, port: upstream.port }],
        },
      };
      const res = makeRes();
      await handler(deps)(makeReq(), res);
      const remote = res._body.nodes.find((n) => n.nodeId === 'sfu-junk');
      assert.equal(remote.error, 'invalid JSON from sfu-junk');
    } finally {
      await stopUpstream(upstream.server);
    }
  });

  it('remote upstream transport error → error message propagates', async () => {
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    // Point at a port we know is closed (use upstream's port AFTER closing).
    const upstream = await startUpstream(() => {});
    const port = upstream.port;
    await stopUpstream(upstream.server);

    const deps = {
      clusterAdapter: {
        getAliveNodes: () => [{ id: 'sfu-dead', host: '127.0.0.1', port }],
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);
    const remote = res._body.nodes.find((n) => n.nodeId === 'sfu-dead');
    assert.ok(remote.error, 'transport error must surface as .error');
    assert.match(remote.error, /ECONNREFUSED|connect/i);
  });

  it('remote upstream that never responds → "timeout"', async () => {
    // The handler sets req.timeout = 3000. Forcing the upstream to hang
    // longer than that would make the test slow. Instead, we use a tiny
    // monkey-patch: temporarily wrap http.request to set a much shorter
    // timeout. But that breaks isolation. The cleaner trick: bind a
    // server that accepts the connection but never writes a response.
    // To keep the test < ~3.5s, we wait the full 3s timeout once.
    fetchStub = stubFetch(() => Promise.resolve({ json: () => Promise.resolve({}) }));
    const upstream = await startUpstream(() => {
      // Never respond.
    });
    try {
      const deps = {
        clusterAdapter: {
          getAliveNodes: () => [{ id: 'sfu-stuck', host: upstream.host, port: upstream.port }],
        },
      };
      const res = makeRes();
      await handler(deps)(makeReq(), res);
      const remote = res._body.nodes.find((n) => n.nodeId === 'sfu-stuck');
      assert.equal(remote.error, 'timeout');
    } finally {
      await stopUpstream(upstream.server);
    }
  });
});

// ---------------------------------------------------------------
// Tests — top-level catch
// ---------------------------------------------------------------

describe('GET /api/debug/aggregate — error path', () => {
  let savedEnv;
  let fetchStub;
  beforeEach(() => {
    savedEnv = { ...process.env };
    process.env.NODE_ID = 'sfu-local';
  });
  afterEach(() => {
    if (fetchStub) {
      fetchStub.restore();
      fetchStub = null;
    }
    for (const k of Object.keys(process.env)) {
      if (!(k in savedEnv)) delete process.env[k];
    }
    for (const k of Object.keys(savedEnv)) {
      process.env[k] = savedEnv[k];
    }
  });

  it('500 with {error} when a node-enum source throws synchronously outside its inner try', async () => {
    // The inner try/catch only wraps the await for getMembers/getActiveNodes.
    // A sync throw from clusterAdapter.getAliveNodes() (which isn't wrapped)
    // surfaces to the top-level catch as a 500.
    const deps = {
      clusterAdapter: {
        getAliveNodes() {
          throw new Error('cluster adapter blew up');
        },
      },
    };
    const res = makeRes();
    await handler(deps)(makeReq(), res);
    assert.equal(res._status, 500);
    assert.equal(res._body.error, 'cluster adapter blew up');
  });
});
