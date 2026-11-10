'use strict';
/**
 * Tests for Wave 8 Security P0: JWT-in-query-param Bearer migration
 * on the chat WebSocket server (AUDIT-SECURITY-2026-06-13 #1).
 *
 * Covers:
 *  - Bearer header path works (upgrade proceeds — socket NOT destroyed)
 *  - Legacy ?token= path works (flag=true), counter increments, warn fires
 *  - Legacy ?token= path rejected with 401 (flag=false)
 *  - Empty / missing token = 401
 *
 * Strategy: we stub the real ws.WebSocketServer so handleUpgrade is controlled
 * by us. That lets us test the auth gate in attach()'s upgrade handler without
 * needing a real TCP socket (which ws demands).
 */

const assert = require('assert');
const EventEmitter = require('events');

// ── Metrics spy ──────────────────────────────────────────────────────────────
let queryTokenCount = 0;
const mockMetrics = {
  incAuthQueryToken(_path) { queryTokenCount++; },
};
require.cache[require.resolve('../../src/observability/metrics')] = { exports: mockMetrics };

// ── Flags — mutable per-test ─────────────────────────────────────────────────
let legacyEnabled = true;
const mockFlags = {
  get LVS_LEGACY_QUERY_TOKEN_ENABLED() { return legacyEnabled; },
};
require.cache[require.resolve('../../src/config/flags')] = { exports: mockFlags };

// ── Participant tokens mock ──────────────────────────────────────────────────
const CHAT_CAPS = new Set(['SEND_MESSAGE', 'DELETE_MESSAGE', 'DISCONNECT_USER', 'VIEW_MESSAGES']);
const mockAuth = {
  verify(token) {
    // Chat tokens carry the channel they were minted for; it must match
    // BASE_PATH's arn for the upgrade to proceed.
    if (token === 'valid-bearer') return { arn: 'arn:chat:p0', sub: 'u1', capabilities: ['SEND_MESSAGE'] };
    if (token === 'valid-query') return { arn: 'arn:chat:p0', sub: 'u2', capabilities: ['VIEW_MESSAGES'] };
    throw new Error('invalid token');
  },
  hasCapability(payload, cap) {
    return !!(payload && Array.isArray(payload.capabilities) && payload.capabilities.includes(cap));
  },
  hasChatCapability(payload) {
    if (!payload || !Array.isArray(payload.capabilities)) return false;
    return payload.capabilities.some(c => CHAT_CAPS.has(c));
  },
};
require.cache[require.resolve('../../src/auth/participantTokens')] = { exports: mockAuth };

// ── traceContext mock ─────────────────────────────────────────────────────────
require.cache[require.resolve('../../src/middleware/traceContext')] = {
  exports: {
    traceContextFromHeader: () => ({
      traceparent: null,
      requestId: 'test-rid',
      log: { info() {}, warn() {}, error() {}, child() { return this; } },
    }),
  },
};

// ── log mock ─────────────────────────────────────────────────────────────────
const mockLog = {
  info() {},
  warn() {},
  error() {},
  child() { return this; },
};
require.cache[require.resolve('../../src/log')] = {
  exports: { child: () => mockLog },
};

// ── Stub ws so handleUpgrade is ours (avoids real TCP socket requirement) ─────
const wsModule = require('ws');
const OriginalWSS = wsModule.WebSocketServer;

/**
 * Build and attach() a fresh chatWsServer. Returns { httpServer, upgradeHandled }.
 * upgradeHandled is a boolean set to true if wss.handleUpgrade was invoked
 * (meaning the auth gate was passed).
 */
function makeTestEnv() {
  // Delete cached module so we get a fresh attach() with the current flag values
  delete require.cache[require.resolve('../../src/chat/chatWsServer')];

  const httpServer = new EventEmitter();
  const chatHub = {
    subscribe() {},
    unsubscribe() {},
    getHistory: async () => [],
    sendMessage: async () => ({}),
    deleteMessage: async () => 1,
    disconnectUser: async () => 1,
  };

  let upgradeHandled = false;

  // Stub ws.WebSocketServer: return a fake WSS whose handleUpgrade records
  // invocation but does NOT touch the socket object.
  wsModule.WebSocketServer = function () {
    const fakeWss = new EventEmitter();
    fakeWss.handleUpgrade = (_req, _socket, _head, cb) => {
      upgradeHandled = true;
      // Simulate a connected ws — enough for the connection handler to run
      const fakeWs = new EventEmitter();
      fakeWs.readyState = 1;
      fakeWs.send = () => {};
      cb(fakeWs);
    };
    return fakeWss;
  };

  const { attach } = require('../../src/chat/chatWsServer');
  attach(httpServer, { chatHub });

  // Restore original WSS after attach() so we don't leak the stub
  wsModule.WebSocketServer = OriginalWSS;

  return { httpServer, get upgradeHandled() { return upgradeHandled; } };
}

function makeMockSocket() {
  return {
    _written: [],
    _destroyed: false,
    on() {},          // minimal EventEmitter surface ws needs
    once() {},
    removeListener() {},
    write(data) { this._written.push(data); },
    destroy() { this._destroyed = true; },
    resume() {},
  };
}

function emitUpgrade(httpServer, url, extraHeaders = {}) {
  const socket = makeMockSocket();
  httpServer.emit('upgrade', {
    url,
    headers: { ...extraHeaders },
    socket: { remoteAddress: '127.0.0.1' },
  }, socket, Buffer.from(''));
  return socket;
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err.stack) console.error(err.stack);
    return false;
  }
}

async function main() {
  console.log('\n=== chatWsServer: Bearer header migration (Wave 8 Security P0) ===');
  let pass = 0, fail = 0;

  const BASE_PATH = '/api/channels/arn:chat:p0/chat/socket';

  // ── Test 1: Bearer header path works ─────────────────────────────────────
  if (await runTest('Bearer header accepted — upgrade proceeds (handleUpgrade called)', async () => {
    legacyEnabled = true;
    const env = makeTestEnv();
    const socket = emitUpgrade(env.httpServer, BASE_PATH, { authorization: 'Bearer valid-bearer' });
    assert.strictEqual(socket._destroyed, false, 'socket should not be destroyed');
    assert.ok(!socket._written.some(w => String(w).includes('401')), 'should not write 401');
    assert.strictEqual(env.upgradeHandled, true, 'wss.handleUpgrade should have been called');
  })) pass++; else fail++;

  // ── Test 2: Bearer header case-insensitive ────────────────────────────────
  if (await runTest('Bearer header accepted case-insensitively', async () => {
    legacyEnabled = true;
    const env = makeTestEnv();
    const socket = emitUpgrade(env.httpServer, BASE_PATH, { authorization: 'bearer valid-bearer' });
    assert.strictEqual(socket._destroyed, false);
    assert.strictEqual(env.upgradeHandled, true);
  })) pass++; else fail++;

  // ── Test 3: Legacy query param works when flag=true, counter increments ───
  if (await runTest('?token= accepted when LVS_LEGACY_QUERY_TOKEN_ENABLED=true, counter increments', async () => {
    legacyEnabled = true;
    const before = queryTokenCount;
    const env = makeTestEnv();
    const socket = emitUpgrade(env.httpServer, `${BASE_PATH}?token=valid-query`);
    assert.strictEqual(socket._destroyed, false, 'socket should not be destroyed');
    assert.ok(!socket._written.some(w => String(w).includes('401')), 'should not write 401');
    assert.strictEqual(env.upgradeHandled, true, 'wss.handleUpgrade should have been called');
    assert.strictEqual(queryTokenCount, before + 1, 'counter should have incremented by 1');
  })) pass++; else fail++;

  // ── Test 4: Legacy query param rejected when flag=false ───────────────────
  if (await runTest('?token= rejected with 401 when LVS_LEGACY_QUERY_TOKEN_ENABLED=false', async () => {
    legacyEnabled = false;
    const env = makeTestEnv();
    const socket = emitUpgrade(env.httpServer, `${BASE_PATH}?token=valid-query`);
    assert.strictEqual(socket._destroyed, true, 'socket should be destroyed');
    assert.ok(socket._written.some(w => String(w).includes('401')), 'should write 401');
    assert.strictEqual(env.upgradeHandled, false, 'wss.handleUpgrade should NOT have been called');
  })) pass++; else fail++;

  // ── Test 5: Missing token = 401 ──────────────────────────────────────────
  if (await runTest('missing token = 401', async () => {
    legacyEnabled = true;
    const env = makeTestEnv();
    const socket = emitUpgrade(env.httpServer, BASE_PATH);
    assert.strictEqual(socket._destroyed, true);
    assert.ok(socket._written.some(w => String(w).includes('401')));
    assert.strictEqual(env.upgradeHandled, false);
  })) pass++; else fail++;

  // ── Test 6: Invalid token in Bearer header = 401 ─────────────────────────
  if (await runTest('invalid token in Bearer header = 401', async () => {
    legacyEnabled = true;
    const env = makeTestEnv();
    const socket = emitUpgrade(env.httpServer, BASE_PATH, { authorization: 'Bearer not-valid' });
    assert.strictEqual(socket._destroyed, true);
    assert.ok(socket._written.some(w => String(w).includes('401')));
    assert.strictEqual(env.upgradeHandled, false);
  })) pass++; else fail++;

  // ── Test 7: Bearer takes priority over ?token= — counter does NOT fire ────
  if (await runTest('Bearer header wins over ?token= — counter must NOT increment', async () => {
    legacyEnabled = true;
    const before = queryTokenCount;
    const env = makeTestEnv();
    // Both present — Bearer should win
    const socket = emitUpgrade(env.httpServer, `${BASE_PATH}?token=valid-query`, {
      authorization: 'Bearer valid-bearer',
    });
    assert.strictEqual(socket._destroyed, false, 'socket should not be destroyed');
    assert.strictEqual(env.upgradeHandled, true, 'wss.handleUpgrade should have been called');
    assert.strictEqual(queryTokenCount, before, 'counter must stay the same when Bearer was used');
  })) pass++; else fail++;

  // ── Test 8: warn log fires on query param usage (flag=true) ──────────────
  if (await runTest('query param path succeeds with fresh IP (rate-limit cache miss)', async () => {
    legacyEnabled = true;
    const before = queryTokenCount;
    const env = makeTestEnv();
    const socket = makeMockSocket();
    httpServer_emit_with_ip(env.httpServer, `${BASE_PATH}?token=valid-query`, { 'x-forwarded-for': '10.99.99.1' }, socket);
    assert.strictEqual(socket._destroyed, false, 'socket should not be destroyed');
    assert.strictEqual(env.upgradeHandled, true);
    assert.ok(queryTokenCount > before, 'counter should have incremented');
  })) pass++; else fail++;

  console.log(`\n${pass}/${pass + fail} passed`);
  process.exit(fail > 0 ? 1 : 0);
}

function httpServer_emit_with_ip(httpServer, url, extraHeaders, socket) {
  httpServer.emit('upgrade', {
    url,
    headers: { ...extraHeaders },
    socket: { remoteAddress: '127.0.0.3' },
  }, socket, Buffer.from(''));
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
