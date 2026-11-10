/**
 * The chat socket's connection lifecycle against the real server code, in
 * process: close reasons that cannot fit in a close frame, frames sent and
 * closes that happen while the history is being replayed, token delivery
 * by WebSocket subprotocol, and the pod-drain notice and close.
 *
 * Run: node --test test/chat-ws-connection.test.js
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { WebSocket } = require('ws');

const pt = require('../src/auth/participantTokens');
const chatWsServer = require('../src/chat/chatWsServer');
const ChatHub = require('../src/chat/ChatHub');
const { readChatLimits } = require('../src/chat/chatLimits');
const { closeChatSocket, truncateCloseReason, MAX_CLOSE_REASON_BYTES } = require('../src/chat/wsClose');
const { makeStore, makeMesh } = require('./helpers/fake-chat-redis');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One "pod": a ChatHub and the chat socket on a real http server. */
async function startPod({ store, hubOptions = {} } = {}) {
  const mesh = makeMesh(store);
  const hub = new ChatHub({ redisMesh: mesh, limits: readChatLimits({}), ...hubOptions });
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = chatWsServer.attach(server, { chatHub: hub });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const sockets = [];
  return {
    hub,
    mesh,
    wss,
    port,
    url(arn) { return `ws://127.0.0.1:${port}/api/channels/${encodeURIComponent(arn)}/chat/socket`; },
    /** Open a socket. `auth`: 'header' (default) or 'subprotocol' or a custom protocols array. */
    open(arn, userId, capabilities = ['SEND_MESSAGE'], { auth = 'header', token } = {}) {
      const tok = token || pt.signChat({ arn, userId, capabilities });
      let ws;
      if (auth === 'header') ws = new WebSocket(this.url(arn), { headers: { Authorization: `Bearer ${tok}` } });
      else if (auth === 'subprotocol') ws = new WebSocket(this.url(arn), [chatWsServer.CHAT_SUBPROTOCOL, `${chatWsServer.CHAT_TOKEN_SUBPROTOCOL_PREFIX}${tok}`]);
      else ws = new WebSocket(this.url(arn), auth(tok));
      sockets.push(ws);
      const frames = [];
      ws.on('message', (d) => frames.push(JSON.parse(d.toString())));
      ws.frames = frames;
      return ws;
    },
    async close() {
      for (const ws of sockets) { try { ws.terminate(); } catch (_) { /* gone */ } }
      hub.closeAll();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function opened(ws) {
  return new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
}

function closed(ws, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('socket did not close')), timeoutMs);
    ws.once('close', (code, reason) => { clearTimeout(t); resolve({ code, reason: reason.toString() }); });
  });
}

function refusedStatus(ws) {
  return new Promise((resolve) => {
    ws.once('unexpected-response', (_req, res) => resolve(res.statusCode));
    ws.once('error', (e) => {
      const m = /Unexpected server response: (\d+)/.exec(e.message);
      resolve(m ? Number(m[1]) : e.message);
    });
    ws.once('open', () => resolve('open'));
  });
}

async function waitFor(pred, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(5);
  }
  throw new Error('condition not met in time');
}

// ── Close reasons ──────────────────────────────────────────────────────

test('truncateCloseReason keeps at most 123 bytes and never splits a character', () => {
  assert.equal(MAX_CLOSE_REASON_BYTES, 123);
  assert.equal(truncateCloseReason('short'), 'short');
  assert.equal(truncateCloseReason(''), '');
  assert.equal(truncateCloseReason(undefined), '');
  assert.equal(truncateCloseReason(42), '');
  assert.equal(Buffer.byteLength(truncateCloseReason('x'.repeat(500))), 123);
  for (const ch of ['é', '😀', '中']) {
    const out = truncateCloseReason(ch.repeat(200));
    assert.ok(Buffer.byteLength(out) <= 123, `${ch}: ${Buffer.byteLength(out)} bytes`);
    assert.equal(out, ch.repeat([...out].length), `${ch}: whole characters only`);
    assert.ok(Buffer.byteLength(out) > 123 - Buffer.byteLength(ch), `${ch}: uses the room it has`);
  }
  // A lone surrogate is not valid UTF-8 text; it is dropped rather than sent.
  assert.equal(truncateCloseReason(`ok\uD83D`), 'ok');
});

test('closeChatSocket terminates a socket whose close() throws', () => {
  const calls = [];
  const ws = {
    close() { calls.push('close'); throw new RangeError('boom'); },
    terminate() { calls.push('terminate'); },
  };
  closeChatSocket(ws, 4001, 'x');
  assert.deepEqual(calls, ['close', 'terminate']);
});

test('a cross-pod disconnect with a long multi-byte reason closes the user on the other pod with 4001', async () => {
  const store = makeStore();
  const podA = await startPod({ store });
  const podB = await startPod({ store });
  try {
    const arn = 'arn:conn:cross-pod-reason';
    const mod = podA.open(arn, 'mod', ['DISCONNECT_USER']);
    const bob = podB.open(arn, 'bob', ['SEND_MESSAGE']);
    await Promise.all([opened(mod), opened(bob)]);
    // Both pods have subscribed to the channel's bus.
    await waitFor(() => podA.hub._busSubArns.has(arn) && podB.hub._busSubArns.has(arn));
    const bobClosed = closed(bob);
    const reason = '😀'.repeat(200); // 200 code points, 800 bytes: within CHAT_MAX_REASON_LENGTH
    mod.send(JSON.stringify({ Action: 'DISCONNECT_USER', UserId: 'bob', Reason: reason }));
    const c = await bobClosed;
    assert.equal(c.code, 4001);
    assert.ok(Buffer.byteLength(c.reason) <= 123);
    assert.ok(reason.startsWith(c.reason) && c.reason.length > 0, 'the close reason is a prefix of the moderator\'s reason');
    assert.equal(podB.hub.channels.has(arn), false, 'bob is no longer subscribed on pod B');
  } finally {
    await podA.close();
    await podB.close();
  }
});

// ── History replay ─────────────────────────────────────────────────────

function slowHistory(hub, ms) {
  const real = hub.getHistory.bind(hub);
  hub.getHistory = async (...args) => { await sleep(ms); return real(...args); };
}

test('a frame sent while the history is being replayed is processed after it, in order', async () => {
  const pod = await startPod();
  try {
    const arn = 'arn:conn:early-frame';
    await pod.hub.sendMessage({ arn, userInfo: { userId: 'old' }, content: 'from history' });
    slowHistory(pod.hub, 150);
    const ws = pod.open(arn, 'alice');
    await opened(ws);
    ws.send(JSON.stringify({ Action: 'SEND_MESSAGE', RequestId: 'r1', Content: 'first' }));
    ws.send(JSON.stringify({ Action: 'SEND_MESSAGE', RequestId: 'r2', Content: 'second' }));
    ws.send('not json');
    await waitFor(() => ws.frames.length >= 4);
    // Held frames are handled exactly as live ones would be, in arrival
    // order: the messages are delivered in send order, and the malformed
    // frame (answered without an await, as on a live socket) gets its error.
    assert.deepEqual(ws.frames.filter((f) => f.Type === 'MESSAGE').map((f) => f.Content), ['from history', 'first', 'second']);
    assert.equal(ws.frames[0].Content, 'from history', 'the replay comes first');
    assert.deepEqual(ws.frames.filter((f) => f.Type === 'ERROR').map((f) => f.ErrorCode), [400]);
  } finally {
    await pod.close();
  }
});

test('past the cap of held frames, each extra frame is answered with ERROR 429 and dropped', async () => {
  const pod = await startPod({ hubOptions: { limits: { ...readChatLimits({}), sendBurst: Infinity } } });
  try {
    const arn = 'arn:conn:held-cap';
    slowHistory(pod.hub, 150);
    const ws = pod.open(arn, 'alice');
    await opened(ws);
    const cap = chatWsServer.MAX_FRAMES_BEFORE_READY;
    for (let i = 0; i < cap + 2; i++) ws.send(JSON.stringify({ Action: 'SEND_MESSAGE', RequestId: `r${i}`, Content: `m${i}` }));
    await waitFor(() => ws.frames.filter((f) => f.Type === 'MESSAGE').length >= cap);
    await sleep(50);
    const errors = ws.frames.filter((f) => f.Type === 'ERROR');
    assert.equal(errors.length, 2);
    for (const e of errors) {
      assert.equal(e.ErrorCode, 429);
      assert.match(e.ErrorMessage, /history replay/);
    }
    assert.deepEqual(ws.frames.filter((f) => f.Type === 'MESSAGE').map((f) => f.Content), Array.from({ length: cap }, (_, i) => `m${i}`));
  } finally {
    await pod.close();
  }
});

test('a socket that closes during the history replay leaves no subscription behind', async () => {
  const pod = await startPod();
  try {
    const arn = 'arn:conn:close-during-replay';
    slowHistory(pod.hub, 150);
    const ws = pod.open(arn, 'alice');
    await opened(ws);
    await waitFor(() => pod.hub.channels.has(arn));
    ws.close();
    await sleep(250);
    assert.equal(pod.hub.channels.has(arn), false);
  } finally {
    await pod.close();
  }
});

// ── Token delivery ─────────────────────────────────────────────────────

test('a token in the subprotocol opens the socket; the server echoes only the fixed protocol name', async () => {
  const pod = await startPod();
  try {
    const arn = 'arn:conn:subprotocol';
    const ws = pod.open(arn, 'alice', ['SEND_MESSAGE'], { auth: 'subprotocol' });
    let responseProtocol;
    ws.once('upgrade', (res) => { responseProtocol = res.headers['sec-websocket-protocol']; });
    await opened(ws);
    assert.equal(ws.protocol, chatWsServer.CHAT_SUBPROTOCOL);
    assert.equal(responseProtocol, chatWsServer.CHAT_SUBPROTOCOL);
    ws.send(JSON.stringify({ Action: 'SEND_MESSAGE', RequestId: 'r1', Content: 'hi' }));
    await waitFor(() => ws.frames.some((f) => f.Type === 'MESSAGE' && f.Content === 'hi'));
    assert.equal(ws.frames.find((f) => f.Type === 'MESSAGE').Sender.UserId, 'alice');
  } finally {
    await pod.close();
  }
});

test('subprotocol auth: a bad token is 401, a token entry without the protocol name is 400, a stage token is 403', async () => {
  const pod = await startPod();
  try {
    const arn = 'arn:conn:subprotocol-refusals';
    const P = chatWsServer.CHAT_SUBPROTOCOL;
    const T = chatWsServer.CHAT_TOKEN_SUBPROTOCOL_PREFIX;
    const good = pt.signChat({ arn, userId: 'eve' });
    const parts = good.split('.');
    const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -4)}AAAA`;
    assert.equal(await refusedStatus(pod.open(arn, 'eve', [], { auth: () => [P, `${T}${tampered}`] })), 401);
    assert.equal(await refusedStatus(pod.open(arn, 'eve', [], { auth: () => [`${T}${good}`] })), 400);
    assert.equal(await refusedStatus(pod.open(arn, 'eve', [], { auth: () => [P] })), 401, 'the protocol name alone carries no token');
    const stage = pt.sign({ arn, role: 'publisher', participantId: 'p1' });
    assert.equal(await refusedStatus(pod.open(arn, 'eve', [], { auth: () => [P, `${T}${stage}`] })), 403);
  } finally {
    await pod.close();
  }
});

test('a verified chat-typed token without any chat capability is refused with 401', async () => {
  const pod = await startPod();
  try {
    const arn = 'arn:conn:no-capability';
    const jwt = require('jsonwebtoken');
    // signChat always adds VIEW_MESSAGES; sign the claims directly instead.
    const k = require('../src/auth/keys').activeKey();
    const tok = jwt.sign({ arn, sub: 'x', capabilities: [], aud: 'chat', iss: pt.TOKEN_ISSUER }, k.privateKey, { algorithm: 'RS256', keyid: k.kid });
    assert.equal(await refusedStatus(pod.open(arn, 'x', [], { token: tok })), 401);
  } finally {
    await pod.close();
  }
});

// ── Pod drain ──────────────────────────────────────────────────────────

test('drain: every chat socket gets a going-away EVENT, then a 1001 close', async () => {
  const pod = await startPod();
  try {
    const arn = 'arn:conn:drain';
    const a = pod.open(arn, 'alice');
    const b = pod.open(arn, 'bob', [], { auth: 'subprotocol' });
    await Promise.all([opened(a), opened(b)]);
    await waitFor(() => pod.hub.channels.get(arn) && pod.hub.channels.get(arn).size === 2);
    const notified = chatWsServer.notifyGoingAway({ retryAfterMs: 750 });
    assert.ok(notified >= 2);
    await waitFor(() => a.frames.length >= 1 && b.frames.length >= 1);
    for (const ws of [a, b]) {
      const f = ws.frames[ws.frames.length - 1];
      assert.equal(f.Type, 'EVENT');
      assert.equal(f.EventName, chatWsServer.EVENT_GOING_AWAY);
      assert.deepEqual(f.Attributes, { Reason: 'draining', Reconnect: 'true', RetryAfterMs: '750' });
      assert.match(f.Id, /^[0-9a-f]{24}$/);
      assert.ok(!Number.isNaN(Date.parse(f.SendTime)));
    }
    const closes = [closed(a), closed(b)];
    assert.ok(chatWsServer.closeAllForDrain() >= 2);
    for (const c of await Promise.all(closes)) assert.equal(c.code, 1001);
    await waitFor(() => !pod.hub.channels.has(arn));
  } finally {
    await pod.close();
  }
});
