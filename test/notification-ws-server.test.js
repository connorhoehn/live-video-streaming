'use strict';

/**
 * Unit tests for src/websocket/notificationWsServer.js
 *   - upgrade: ignores wrong paths
 *   - upgrade: rejects bad JWT with 401 + socket.destroy
 *   - connection: closes with 4001 when userId missing from payload
 *   - connection: subscribes to Redis channel for valid user
 *   - connection: quits subscriber on ws close
 */

const assert = require('assert');
const { EventEmitter } = require('events');
const path = require('path');

// --- helpers -----------------------------------------------------------------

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

// Patch require.cache so that participantTokens.verify is controllable.
// Force-load the module first so its cache entry exists before we patch.
const ptPath = require.resolve('../src/auth/participantTokens');
require(ptPath); // populate cache
const realPtExports = { ...require.cache[ptPath].exports };

function patchVerify(impl) {
  require.cache[ptPath].exports.verify = impl;
}

function restoreVerify() {
  require.cache[ptPath].exports.verify = realPtExports.verify;
}

function loadServer() {
  const key = require.resolve('../src/websocket/notificationWsServer');
  delete require.cache[key];
  return require('../src/websocket/notificationWsServer');
}

function mockSocket() {
  const written = [];
  let destroyed = false;
  return {
    written,
    destroyed: () => destroyed,
    write: (data) => written.push(data),
    destroy: () => { destroyed = true; },
  };
}

function mockWs(userId) {
  const emitter = new EventEmitter();
  const closed = [];
  emitter.readyState = 1;
  emitter.close = (code, reason) => closed.push({ code, reason });
  emitter._closed = closed;
  emitter.send = () => {};
  return emitter;
}

function makeReq(pathname, token) {
  return { url: `${pathname}${token ? `?token=${token}` : ''}`, headers: {} };
}

function mockRedisMesh() {
  const subscribed = [];
  let quitCalled = false;
  const subClient = {
    isOpen: false,
    connect: async () => {},
    subscribe: async (ch, fn) => { subscribed.push(ch); },
    quit: () => { quitCalled = true; },
    _subscribed: subscribed,
    _quitCalled: () => quitCalled,
  };
  return {
    connected: true,
    duplicateForPubSub: () => subClient,
    _subClient: subClient,
  };
}

// Flush async microtasks so async connection handlers settle.
function flush() { return new Promise(resolve => setImmediate(resolve)); }

// --- tests -------------------------------------------------------------------

async function main() {
  const results = [];

  results.push(await run('upgrade: ignores requests to wrong path', () => {
    patchVerify(() => ({ sub: 'u1' }));
    const { attach } = loadServer();
    const httpServer = new EventEmitter();
    attach(httpServer, { redisMesh: null });
    const socket = mockSocket();
    httpServer.emit('upgrade', makeReq('/other/path', 'tok'), socket, Buffer.alloc(0));
    assert.strictEqual(socket.written.length, 0, 'should not write for wrong path');
    assert.ok(!socket.destroyed(), 'should not destroy for wrong path');
    restoreVerify();
  }));

  results.push(await run('upgrade: bad JWT sends 401 and destroys socket', () => {
    patchVerify(() => { throw new Error('invalid'); });
    const { attach } = loadServer();
    const httpServer = new EventEmitter();
    attach(httpServer, { redisMesh: null });
    const socket = mockSocket();
    httpServer.emit('upgrade', makeReq('/api/me/notifications/ws', 'bad-token'), socket, Buffer.alloc(0));
    assert.ok(socket.written.some(w => w.includes('401')), `401 not sent; wrote: ${JSON.stringify(socket.written)}`);
    assert.ok(socket.destroyed(), 'socket should be destroyed after 401');
    restoreVerify();
  }));

  results.push(await run('connection: closes ws with 4001 when payload has no userId', async () => {
    patchVerify(() => ({}));
    const { attach } = loadServer();
    const httpServer = new EventEmitter();
    const wss = attach(httpServer, { redisMesh: null });
    const ws = mockWs();
    wss.emit('connection', ws, {}, { payload: {} }); // no sub/userId
    await flush();
    assert.ok(ws._closed.some(c => c.code === 4001), `expected close 4001; got: ${JSON.stringify(ws._closed)}`);
    restoreVerify();
  }));

  results.push(await run('connection: subscribes to Redis channel for valid user', async () => {
    patchVerify(() => ({ sub: 'user-42' }));
    const { attach } = loadServer();
    const httpServer = new EventEmitter();
    const mesh = mockRedisMesh();
    const wss = attach(httpServer, { redisMesh: mesh });
    const ws = mockWs();
    wss.emit('connection', ws, {}, { payload: { sub: 'user-42' } });
    await flush();
    assert.ok(
      mesh._subClient._subscribed.some(ch => ch.includes('user-42')),
      `expected subscription for user-42; got: ${JSON.stringify(mesh._subClient._subscribed)}`
    );
    restoreVerify();
  }));

  results.push(await run('connection: quits subscriber on ws close', async () => {
    patchVerify(() => ({ sub: 'user-99' }));
    const { attach } = loadServer();
    const httpServer = new EventEmitter();
    const mesh = mockRedisMesh();
    const wss = attach(httpServer, { redisMesh: mesh });
    const ws = mockWs();
    wss.emit('connection', ws, {}, { payload: { sub: 'user-99' } });
    await flush();
    // Now simulate the ws close
    ws.emit('close');
    await flush();
    assert.ok(mesh._subClient._quitCalled(), 'subClient.quit should be called on ws close');
    restoreVerify();
  }));

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\n${passed}/${results.length} passed${failed ? ` — ${failed} FAILED` : ''}`);
  if (failed > 0) process.exit(1);
}

main().catch(err => { console.error(err); process.exit(1); });
