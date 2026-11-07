/**
 * Unit tests for the IVS Chat WS shim (hub#140).
 *
 * Covers:
 *   - participantTokens.signChat + verify roundtrip with capabilities
 *   - hasCapability / hasChatCapability gates
 *   - WebSocket round-trip: 2 clients connect, one SEND_MESSAGEs,
 *     the other receives the MESSAGE broadcast.
 */

'use strict';

const assert = require('assert');
const http = require('http');
const { WebSocket } = require('ws');

async function runTest(name, fn) {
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

// ── Token helpers ─────────────────────────────────────────────────────

async function testSignChatRoundTrip() {
  delete require.cache[require.resolve('../src/auth/keys')];
  delete require.cache[require.resolve('../src/auth/participantTokens')];
  const pt = require('../src/auth/participantTokens');

  const tok = pt.signChat({
    arn: 'arn:test',
    userId: 'alice',
    capabilities: ['SEND_MESSAGE', 'DELETE_MESSAGE'],
    attributes: { name: 'Alice' },
  });
  const decoded = pt.verify(tok);
  assert.strictEqual(decoded.arn, 'arn:test');
  assert.strictEqual(decoded.sub, 'alice');
  assert.deepStrictEqual(
    decoded.capabilities.sort(),
    ['DELETE_MESSAGE', 'SEND_MESSAGE', 'VIEW_MESSAGES']
  );
  assert.deepStrictEqual(decoded.attributes, { name: 'Alice' });
}

async function testCapabilityHelpers() {
  const pt = require('../src/auth/participantTokens');
  assert.strictEqual(pt.hasCapability(null, 'SEND_MESSAGE'), false);
  assert.strictEqual(pt.hasCapability({}, 'SEND_MESSAGE'), false);
  assert.strictEqual(
    pt.hasCapability({ capabilities: ['SEND_MESSAGE'] }, 'SEND_MESSAGE'),
    true
  );
  assert.strictEqual(
    pt.hasCapability({ capabilities: ['VIEW_MESSAGES'] }, 'SEND_MESSAGE'),
    false
  );
  assert.strictEqual(
    pt.hasChatCapability({ capabilities: ['VIEW_MESSAGES'] }),
    true
  );
  assert.strictEqual(
    pt.hasChatCapability({ capabilities: ['publisher'] }),
    false
  );
  assert.strictEqual(pt.hasChatCapability(null), false);
}

async function testUnknownCapabilityFiltered() {
  const pt = require('../src/auth/participantTokens');
  const tok = pt.signChat({
    arn: 'arn:test',
    userId: 'bob',
    capabilities: ['SEND_MESSAGE', 'WTFBBQ'], // unknown caps must be dropped
  });
  const decoded = pt.verify(tok);
  assert.strictEqual(decoded.capabilities.includes('WTFBBQ'), false);
  assert.strictEqual(decoded.capabilities.includes('SEND_MESSAGE'), true);
}

// ── End-to-end WS round-trip ──────────────────────────────────────────

async function testWsRoundTripBroadcast() {
  const pt = require('../src/auth/participantTokens');
  const chatWsServer = require('../src/chat/chatWsServer');
  const ChatHub = require('../src/chat/ChatHub');

  const arn = 'arn:test:room';
  const aliceTok = pt.signChat({
    arn, userId: 'alice', capabilities: ['SEND_MESSAGE'],
  });
  const bobTok = pt.signChat({
    arn, userId: 'bob', capabilities: [], // VIEW_MESSAGES is implicit
  });

  // ChatHub w/o redis — exercises in-process pub/sub only.
  const chatHub = new ChatHub({ redisMesh: null });

  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404); res.end();
  });
  chatWsServer.attach(httpServer, { chatHub });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const path = `/api/channels/${encodeURIComponent(arn)}/chat/socket`;

  // Connect Bob first (will be the receiver). The node ws client can send
  // the Bearer header (?token= is off by default since 2026-11-07).
  const bob = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${bobTok}` } });
  await new Promise((resolve, reject) => {
    bob.once('open', resolve);
    bob.once('error', reject);
  });

  const received = [];
  bob.on('message', (raw) => {
    try { received.push(JSON.parse(raw.toString())); } catch (_) {}
  });

  // Alice connects + sends.
  const alice = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers: { Authorization: `Bearer ${aliceTok}` } });
  await new Promise((resolve, reject) => {
    alice.once('open', resolve);
    alice.once('error', reject);
  });

  alice.send(JSON.stringify({
    Action: 'SEND_MESSAGE',
    Content: 'hello, room',
    RequestId: 'req-1',
  }));

  // Wait for Bob to see the broadcast.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (received.find((m) => m.Type === 'MESSAGE' && m.Content === 'hello, room')) break;
    await new Promise((r) => setTimeout(r, 25));
  }

  alice.close();
  bob.close();
  await new Promise((r) => httpServer.close(r));

  const msg = received.find((m) => m.Type === 'MESSAGE' && m.Content === 'hello, room');
  assert.ok(msg, `Bob should have received the broadcast; got ${JSON.stringify(received)}`);
  assert.strictEqual(msg.Sender.UserId, 'alice');
  assert.strictEqual(msg.RequestId, 'req-1');
}

async function testUnauthorizedConnectIsRejected() {
  const chatWsServer = require('../src/chat/chatWsServer');
  const ChatHub = require('../src/chat/ChatHub');
  const chatHub = new ChatHub({ redisMesh: null });

  const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  chatWsServer.attach(httpServer, { chatHub });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const port = httpServer.address().port;
  const path = `/api/channels/arn:reject/chat/socket`;

  // No token → server should respond 401 + close.
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  let resolvedAs;
  await new Promise((resolve) => {
    ws.once('open', () => { resolvedAs = 'opened'; resolve(); });
    ws.once('error', (err) => { resolvedAs = `error:${(err && err.message) || ''}`; resolve(); });
    ws.once('unexpected-response', (_req, res) => { resolvedAs = `http:${res.statusCode}`; resolve(); });
    ws.once('close', () => { if (!resolvedAs) { resolvedAs = 'closed'; resolve(); } });
    setTimeout(() => { if (!resolvedAs) { resolvedAs = 'timeout'; resolve(); } }, 1000);
  });
  await new Promise((r) => httpServer.close(r));
  assert.notStrictEqual(resolvedAs, 'opened',
    'expected server to refuse the unauthenticated upgrade');
}

async function main() {
  console.log('\n=== chat WS + chat-tokens (hub#140) ===');
  const results = [];
  results.push(await runTest('signChat + verify roundtrip carries capabilities', testSignChatRoundTrip));
  results.push(await runTest('hasCapability / hasChatCapability semantics', testCapabilityHelpers));
  results.push(await runTest('unknown capabilities are filtered', testUnknownCapabilityFiltered));
  results.push(await runTest('WS round-trip: SEND_MESSAGE broadcasts to other clients', testWsRoundTripBroadcast));
  results.push(await runTest('unauthenticated WS upgrade is refused', testUnauthorizedConnectIsRejected));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
