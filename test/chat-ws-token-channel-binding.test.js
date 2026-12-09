/**
 * Chat WebSocket upgrade must bind the token to the channel in the URL.
 *
 * A chat token is minted for one channel (`arn` claim, see
 * src/auth/participantTokens.js signChat). The upgrade handler in
 * src/chat/chatWsServer.js must refuse a token whose `arn` does not match
 * the ARN in /api/channels/:arn/chat/socket — otherwise a token for
 * channel A can read, post and moderate in channel B.
 *
 * Real http server + real ws client + real RS256 tokens; ChatHub without
 * redis (single-pod mode).
 */

'use strict';

const assert = require('assert');
const http = require('http');
const { WebSocket } = require('ws');

const pt = require('../src/auth/participantTokens');
const chatWsServer = require('../src/chat/chatWsServer');
const ChatHub = require('../src/chat/ChatHub');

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

async function startServer(chatHub) {
  const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  chatWsServer.attach(httpServer, { chatHub });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return { httpServer, port: httpServer.address().port };
}

function socketPath(arn) {
  return `/api/channels/${encodeURIComponent(arn)}/chat/socket`;
}

/** Resolve with 'opened' or 'http:<status>' (or 'error:...'/'timeout'). */
function attemptConnect(port, arn, token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${socketPath(arn)}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve({ outcome: v, ws }); } };
    ws.once('open', () => finish('opened'));
    ws.once('unexpected-response', (_req, res) => finish(`http:${res.statusCode}`));
    ws.once('error', (err) => finish(`error:${err && err.message}`));
    setTimeout(() => finish('timeout'), 2000);
  });
}

async function testTokenForOtherChannelIsRejected() {
  const chatHub = new ChatHub({ redisMesh: null });
  const { httpServer, port } = await startServer(chatHub);
  try {
    const tokA = pt.signChat({
      arn: 'arn:chan:A', userId: 'mallory',
      capabilities: ['SEND_MESSAGE', 'DELETE_MESSAGE', 'DISCONNECT_USER'],
    });
    const { outcome, ws } = await attemptConnect(port, 'arn:chan:B', tokA);
    try { ws.terminate(); } catch (_) {}
    assert.strictEqual(outcome, 'http:403', `token for A on channel B should be 403, got ${outcome}`);
    assert.strictEqual(chatHub.channels.has('arn:chan:B'), false, 'no subscription may be created on B');
  } finally {
    chatHub.closeAll();
    await new Promise((r) => httpServer.close(r));
  }
}

async function testTokenForSameChannelIsAccepted() {
  const chatHub = new ChatHub({ redisMesh: null });
  const { httpServer, port } = await startServer(chatHub);
  try {
    const arn = 'arn:aws:ivschat:us-east-1:1:room/abc';
    const tok = pt.signChat({ arn, userId: 'alice', capabilities: ['SEND_MESSAGE'] });
    const { outcome, ws } = await attemptConnect(port, arn, tok);
    try { ws.close(); } catch (_) {}
    assert.strictEqual(outcome, 'opened', `matching token should connect, got ${outcome}`);
  } finally {
    chatHub.closeAll();
    await new Promise((r) => httpServer.close(r));
  }
}

async function testOverlongUserIdIsRefusedAtMintAndAtTheDoor() {
  // 128 characters is the chat user id limit everywhere (mint, socket, ban,
  // disconnect). signChat refuses longer; a token minted some other way with
  // a longer sub is refused by the socket.
  assert.throws(() => pt.signChat({ arn: 'arn:chan:long', userId: 'u'.repeat(129) }),
    (err) => err.code === 'INVALID_CHAT_USER_ID');
  assert.ok(pt.signChat({ arn: 'arn:chan:long', userId: 'u'.repeat(128) }));
  const jwt = require('jsonwebtoken');
  const { activeKey } = require('../src/auth/keys');
  const k = activeKey();
  const forged = jwt.sign(
    { arn: 'arn:chan:long', sub: 'u'.repeat(129), capabilities: ['VIEW_MESSAGES'], aud: 'chat', iss: 'live-video-streaming' },
    k.privateKey, { algorithm: 'RS256', expiresIn: 60, keyid: k.kid });
  const chatHub = new ChatHub({ redisMesh: null });
  const { httpServer, port } = await startServer(chatHub);
  try {
    const { outcome, ws } = await attemptConnect(port, 'arn:chan:long', forged);
    try { ws.terminate(); } catch (_) {}
    assert.strictEqual(outcome, 'http:403', `an overlong user id must be refused, got ${outcome}`);
  } finally {
    chatHub.closeAll();
    await new Promise((r) => httpServer.close(r));
  }
}

async function testStageTokenWithoutCapabilitiesStillRejected() {
  // Regression guard: a stage (participant) token for the right channel has
  // no chat capabilities and must remain 403.
  const chatHub = new ChatHub({ redisMesh: null });
  const { httpServer, port } = await startServer(chatHub);
  try {
    const arn = 'arn:chan:stage';
    const tok = pt.sign({ arn, role: 'publisher', userId: 'host' });
    const { outcome, ws } = await attemptConnect(port, arn, tok);
    try { ws.terminate(); } catch (_) {}
    assert.strictEqual(outcome, 'http:403');
  } finally {
    chatHub.closeAll();
    await new Promise((r) => httpServer.close(r));
  }
}

async function main() {
  console.log('\n=== chat WS: token must match the channel in the URL ===');
  const results = [];
  results.push(await runTest('chat token for channel A is refused on channel B (403)', testTokenForOtherChannelIsRejected));
  results.push(await runTest('chat token for the URL channel connects', testTokenForSameChannelIsAccepted));
  results.push(await runTest('stage token without chat capabilities is refused (403)', testStageTokenWithoutCapabilitiesStillRejected));
  results.push(await runTest('a chat user id over 128 characters is refused at mint and at the socket', testOverlongUserIdIsRefusedAtMintAndAtTheDoor));
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
