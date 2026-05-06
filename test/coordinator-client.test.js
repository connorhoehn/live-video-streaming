'use strict';

/**
 * Unit tests for src/services/coordinator-client.js
 *
 *   - constructor: applies default values
 *   - constructor: applies custom options
 *   - register: success sets isRegistered and starts heartbeat timer
 *   - register: failure records lastError, schedules retry, returns false
 *   - register: schedules retry that re-calls register after retryInterval
 *   - sendStats: returns false immediately when not registered
 *   - sendStats: success returns true
 *   - sendStats: failure clears isRegistered and schedules retry
 *   - stop: clears heartbeat and retry timers
 *   - stop: is a no-op when no timers are running
 *   - startHeartbeat: replaces existing interval on second call
 *   - getNodeInfo: success returns parsed JSON
 *   - getNodeInfo: failure throws
 *   - getAllNodes: success returns parsed JSON array
 *   - getAllNodes: failure throws
 *   - findBestNodeForRoom: success returns parsed JSON
 *   - findBestNodeForRoom: failure throws
 *   - scheduleRetry: replaces existing timeout on second call
 */

const assert = require('assert');

// --- Module loading with mocked http-utils ---

function loadClient(httpMockFn) {
  const clientPath = require.resolve('../src/services/coordinator-client');
  const httpPath = require.resolve('../src/services/http-utils');
  delete require.cache[clientPath];
  delete require.cache[httpPath];
  require.cache[httpPath] = {
    id: httpPath, filename: httpPath, loaded: true,
    exports: { makeHttpRequest: httpMockFn },
  };
  const CoordinatorClient = require('../src/services/coordinator-client');
  delete require.cache[httpPath];
  return CoordinatorClient;
}

function httpMock(perUrl = {}) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, method: (opts && opts.method) || 'GET' });
    // Longest-match first to avoid /api/nodes matching /api/nodes/register
    const sorted = Object.entries(perUrl).sort((a, b) => b[0].length - a[0].length);
    for (const [pattern, val] of sorted) {
      if (url.includes(pattern)) {
        if (val instanceof Error) throw val;
        return typeof val === 'string' ? val : JSON.stringify(val);
      }
    }
    return '{}';
  };
  fn.calls = calls;
  return fn;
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

const tick = () => new Promise(r => setImmediate(r));

async function main() {
  const results = [];

  // --- constructor ---

  results.push(await run('constructor: applies default values', async () => {
    const Client = loadClient(async () => '{}');
    const c = new Client();
    assert.strictEqual(c.capacity, 100);
    assert.strictEqual(c.isRegistered, false);
    assert.strictEqual(c.lastError, null);
    assert.strictEqual(c.heartbeatTimer, null);
    assert.strictEqual(c.retryTimer, null);
    assert.ok(c.coordinatorUrl, 'coordinatorUrl should have a default');
    assert.ok(c.nodeId, 'nodeId should have a default');
  }));

  results.push(await run('constructor: applies custom options', async () => {
    const Client = loadClient(async () => '{}');
    const c = new Client({
      coordinatorUrl: 'http://coord:9000',
      nodeId: 'my-node',
      port: 4001,
      host: '192.168.1.1',
      capacity: 250,
      retryInterval: 30000,
      heartbeatInterval: 20000,
    });
    assert.strictEqual(c.coordinatorUrl, 'http://coord:9000');
    assert.strictEqual(c.nodeId, 'my-node');
    assert.strictEqual(c.port, 4001);
    assert.strictEqual(c.host, '192.168.1.1');
    assert.strictEqual(c.capacity, 250);
    assert.strictEqual(c.retryInterval, 30000);
    assert.strictEqual(c.heartbeatInterval, 20000);
  }));

  // --- register() ---

  results.push(await run('register: success sets isRegistered and starts heartbeat timer', async () => {
    const mock = httpMock({ '/api/nodes/register': { nodeId: 'node-1' } });
    const Client = loadClient(mock);
    const c = new Client({ heartbeatInterval: 60000, retryInterval: 60000 });
    const result = await c.register();
    assert.strictEqual(result, true);
    assert.strictEqual(c.isRegistered, true);
    assert.ok(c.heartbeatTimer, 'heartbeatTimer should be set');
    c.stop();
  }));

  results.push(await run('register: sends correct payload to coordinator', async () => {
    const mock = httpMock({ '/api/nodes/register': { nodeId: 'n1' } });
    const Client = loadClient(mock);
    const c = new Client({
      nodeId: 'sfu-test', host: '10.0.0.1', port: 3001, capacity: 50,
      heartbeatInterval: 60000, retryInterval: 60000,
    });
    await c.register();
    assert.strictEqual(mock.calls.length, 1);
    assert.strictEqual(mock.calls[0].method, 'POST');
    assert.ok(mock.calls[0].url.includes('/api/nodes/register'));
    c.stop();
  }));

  results.push(await run('register: failure records lastError and returns false', async () => {
    const err = new Error('ECONNREFUSED');
    const mock = httpMock({ '/api/nodes/register': err });
    const Client = loadClient(mock);
    const c = new Client({ heartbeatInterval: 60000, retryInterval: 60000 });
    const result = await c.register();
    assert.strictEqual(result, false);
    assert.strictEqual(c.isRegistered, false);
    assert.strictEqual(c.lastError, err);
    assert.ok(c.retryTimer, 'retryTimer should be set after failure');
    c.stop();
  }));

  results.push(await run('register: failure schedules retry that re-invokes register', async () => {
    let callCount = 0;
    const Client = loadClient(async (url) => {
      callCount++;
      if (callCount === 1) throw new Error('first attempt fails');
      return JSON.stringify({ nodeId: 'n1' });
    });
    const c = new Client({ retryInterval: 10, heartbeatInterval: 60000 });
    await c.register();
    assert.strictEqual(c.isRegistered, false);
    await new Promise(r => setTimeout(r, 60));
    assert.strictEqual(c.isRegistered, true, 'retry should have succeeded');
    c.stop();
  }));

  // --- sendStats() ---

  results.push(await run('sendStats: returns false immediately when not registered', async () => {
    const mock = httpMock({});
    const Client = loadClient(mock);
    const c = new Client();
    const result = await c.sendStats({ roomCount: 3 });
    assert.strictEqual(result, false);
    assert.strictEqual(mock.calls.length, 0, 'no HTTP call should be made');
  }));

  results.push(await run('sendStats: success returns true', async () => {
    const mock = httpMock({ '/stats': '{}' });
    const Client = loadClient(mock);
    const c = new Client({ heartbeatInterval: 60000, retryInterval: 60000 });
    c.isRegistered = true;
    const result = await c.sendStats({ roomCount: 7 });
    assert.strictEqual(result, true);
    assert.strictEqual(mock.calls.length, 1);
    assert.strictEqual(mock.calls[0].method, 'POST');
    c.stop();
  }));

  results.push(await run('sendStats: failure clears isRegistered and schedules retry', async () => {
    const mock = httpMock({ '/stats': new Error('stats timeout') });
    const Client = loadClient(mock);
    const c = new Client({ heartbeatInterval: 60000, retryInterval: 60000 });
    c.isRegistered = true;
    const result = await c.sendStats({});
    assert.strictEqual(result, false);
    assert.strictEqual(c.isRegistered, false);
    assert.ok(c.retryTimer, 'retryTimer should be set after stats failure');
    c.stop();
  }));

  // --- stop() ---

  results.push(await run('stop: clears heartbeat and retry timers', async () => {
    const mock = httpMock({ '/api/nodes/register': { nodeId: 'n1' } });
    const Client = loadClient(mock);
    const c = new Client({ heartbeatInterval: 60000, retryInterval: 60000 });
    await c.register();
    assert.ok(c.heartbeatTimer, 'heartbeatTimer should be set before stop');
    c.stop();
    assert.strictEqual(c.heartbeatTimer, null);
    assert.strictEqual(c.retryTimer, null);
  }));

  results.push(await run('stop: is a no-op when no timers are running', async () => {
    const Client = loadClient(async () => '{}');
    const c = new Client();
    c.stop();
    assert.strictEqual(c.heartbeatTimer, null);
    assert.strictEqual(c.retryTimer, null);
  }));

  // --- startHeartbeat() ---

  results.push(await run('startHeartbeat: replaces existing interval on second call', async () => {
    const Client = loadClient(async () => '{}');
    const c = new Client({ heartbeatInterval: 60000 });
    c.startHeartbeat();
    const first = c.heartbeatTimer;
    c.startHeartbeat();
    const second = c.heartbeatTimer;
    assert.ok(first, 'first timer should be set');
    assert.notStrictEqual(first, second, 'second call should replace the interval');
    c.stop();
  }));

  // --- getNodeInfo() ---

  results.push(await run('getNodeInfo: success returns parsed JSON', async () => {
    const nodeData = { nodeId: 'node-42', host: '10.0.0.2', capacity: 50 };
    const mock = httpMock({ '/api/nodes/node-42': nodeData });
    const Client = loadClient(mock);
    const c = new Client();
    const result = await c.getNodeInfo('node-42');
    assert.deepStrictEqual(result, nodeData);
  }));

  results.push(await run('getNodeInfo: failure throws', async () => {
    const mock = httpMock({ '/api/nodes/bad': new Error('node not found') });
    const Client = loadClient(mock);
    const c = new Client();
    await assert.rejects(() => c.getNodeInfo('bad'), /node not found/);
  }));

  // --- getAllNodes() ---

  results.push(await run('getAllNodes: success returns parsed JSON', async () => {
    const nodes = [{ nodeId: 'n1' }, { nodeId: 'n2' }];
    const Client = loadClient(async (url) => {
      if (url.endsWith('/api/nodes')) return JSON.stringify(nodes);
      return '{}';
    });
    const c = new Client();
    const result = await c.getAllNodes();
    assert.deepStrictEqual(result, nodes);
  }));

  results.push(await run('getAllNodes: failure throws', async () => {
    const Client = loadClient(async (url) => {
      if (url.endsWith('/api/nodes')) throw new Error('cluster unreachable');
      return '{}';
    });
    const c = new Client();
    await assert.rejects(() => c.getAllNodes(), /cluster unreachable/);
  }));

  // --- findBestNodeForRoom() ---

  results.push(await run('findBestNodeForRoom: success returns parsed JSON', async () => {
    const assignment = { nodeId: 'node-best', host: 'sfu-1.internal' };
    const mock = httpMock({ '/api/rooms/assign': assignment });
    const Client = loadClient(mock);
    const c = new Client();
    const result = await c.findBestNodeForRoom({ roomId: 'room-123' });
    assert.deepStrictEqual(result, assignment);
    assert.strictEqual(mock.calls[0].method, 'POST');
  }));

  results.push(await run('findBestNodeForRoom: failure throws', async () => {
    const mock = httpMock({ '/api/rooms/assign': new Error('no capacity') });
    const Client = loadClient(mock);
    const c = new Client();
    await assert.rejects(() => c.findBestNodeForRoom({}), /no capacity/);
  }));

  // --- scheduleRetry() idempotency ---

  results.push(await run('scheduleRetry: replaces existing timeout on second call', async () => {
    const Client = loadClient(async () => '{}');
    const c = new Client({ retryInterval: 60000, heartbeatInterval: 60000 });
    c.scheduleRetry();
    const first = c.retryTimer;
    c.scheduleRetry();
    const second = c.retryTimer;
    assert.ok(first, 'first timer should be set');
    assert.notStrictEqual(first, second, 'second scheduleRetry should replace the timeout');
    c.stop();
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
