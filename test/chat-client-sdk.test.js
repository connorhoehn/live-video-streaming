/**
 * @connorhoehn/lvs-client's LvsChatClient against the real chat server
 * code, in process: src/chat/chatWsServer.js on a real http server, a real
 * ChatHub, real RS256 chat tokens, and the in-memory Redis stand-in the
 * other chat tests use (history, pins, bans, slow mode). Proves the SDK's
 * wire format and close-code handling against what the server actually
 * sends, not against a description of it.
 *
 * Run: node --test test/chat-client-sdk.test.js
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { WebSocket: WsPackage } = require('ws');

const pt = require('../src/auth/participantTokens');
const chatWsServer = require('../src/chat/chatWsServer');
const ChatHub = require('../src/chat/ChatHub');
const { readChatLimits } = require('../src/chat/chatLimits');
const { readReviewLimits } = require('../src/chat/messageReview');
const { makeMesh } = require('./helpers/fake-chat-redis');

let sdk;
test.before(async () => {
  sdk = await import('../packages/lvs-client/src/index.js');
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const REVIEW_HOST = 'review.test';

async function startServer({ limits = {}, review } = {}) {
  const mesh = makeMesh();
  const hub = new ChatHub({
    redisMesh: mesh,
    limits: { ...readChatLimits({}), ...limits },
    ...(review ? {
      review: {
        lookup: async () => [{ address: '127.0.0.1', family: 4 }],
        allowedHosts: [REVIEW_HOST],
        getSecret: () => 'review-secret',
        targetCacheMs: 0,
        reviewLimits: readReviewLimits({}),
        httpPost: review,
      },
    } : {}),
  });
  const server = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  const wss = chatWsServer.attach(server, { chatHub: hub });
  // The headers of every upgrade request, to see how the token arrived.
  const upgrades = [];
  server.on('upgrade', (req) => upgrades.push({ url: req.url, headers: { ...req.headers } }));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const clients = [];
  return {
    hub,
    mesh,
    endpoint,
    upgrades,
    /** A chat client for `userId` on `arn` (defaults: ws package, the default token transport, fast reconnect). */
    client(arn, userId, capabilities = ['SEND_MESSAGE'], opts = {}) {
      const c = new sdk.LvsChatClient({
        endpoint,
        token: pt.signChat({ arn, userId, capabilities, attributes: { displayName: userId } }),
        WebSocketImpl: WsPackage,
        reconnect: { baseDelayMs: 20, maxDelayMs: 50, maxAttempts: 5 },
        ...opts,
      });
      clients.push(c);
      return c;
    },
    async close() {
      for (const c of clients) c.disconnect();
      hub.closeAll();
      wss.close();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

/** Resolve with the first `event` payload matching `pred`. */
function next(emitter, event, pred = () => true, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { emitter.off(event, on); reject(new Error(`timed out waiting for ${event}`)); }, timeoutMs);
    function on(v) {
      if (!pred(v)) return;
      clearTimeout(timer);
      emitter.off(event, on);
      resolve(v);
    }
    emitter.on(event, on);
  });
}

function collect(emitter, event) {
  const out = [];
  emitter.on(event, (v) => out.push(v));
  return out;
}

test('a message with attributes reaches every client, and the sender\'s promise resolves with it', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:send';
    const alice = s.client(arn, 'alice');
    const bob = s.client(arn, 'bob', []);
    await alice.connect();
    await bob.connect();
    const atBob = next(bob, 'message');
    const sent = await alice.sendMessage('hello 😀', { attributes: { color: 'red', n: 3 } });
    const got = await atBob;
    for (const m of [sent, got]) {
      assert.match(m.id, /^[0-9a-f]{24}$/);
      assert.equal(m.content, 'hello 😀');
      assert.deepEqual(m.attributes, { color: 'red', n: 3 });
      assert.equal(m.sender.userId, 'alice');
      assert.deepEqual(m.sender.attributes, { displayName: 'alice' });
      assert.ok(!Number.isNaN(Date.parse(m.sendTime)));
    }
    assert.equal(got.id, sent.id);
    assert.equal(got.requestId, sent.requestId, 'the server echoes RequestId to everyone');
  } finally {
    await s.close();
  }
});

test('by default the token travels as a subprotocol, which the server accepts, echoing only lvs.chat.v1', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:subprotocol';
    // Both the ws package and Node's built-in (browser-shaped) WebSocket.
    for (const [userId, WebSocketImpl] of [['alice', WsPackage], ['bob', globalThis.WebSocket]]) {
      const c = s.client(arn, userId, ['SEND_MESSAGE'], { WebSocketImpl });
      await c.connect();
      const m = await c.sendMessage(`hi from ${userId}`);
      assert.equal(m.sender.userId, userId);
      const up = s.upgrades[s.upgrades.length - 1];
      assert.equal(up.headers.authorization, undefined, 'no Authorization header');
      assert.ok(!up.url.includes('token'), 'no token in the URL');
      assert.match(up.headers['sec-websocket-protocol'], /^lvs\.chat\.v1, ?lvs\.bearer\.ey/);
      const entry = [...s.hub.channels.get(arn)].find((e) => e.userInfo.userId === userId);
      assert.equal(entry.ws.protocol, sdk.CHAT_SUBPROTOCOL, 'the server selected the fixed protocol name');
    }
  } finally {
    await s.close();
  }
});

test('tokenTransport header: Node\'s built-in WebSocket carries the Bearer header', async () => {
  const s = await startServer();
  try {
    const c = s.client('arn:sdk:global-ws', 'alice', ['SEND_MESSAGE'], { WebSocketImpl: globalThis.WebSocket, tokenTransport: 'header' });
    await c.connect();
    const m = await c.sendMessage('via undici');
    assert.equal(m.content, 'via undici');
    const up = s.upgrades[s.upgrades.length - 1];
    assert.match(up.headers.authorization, /^Bearer ey/);
    assert.equal(up.headers['sec-websocket-protocol'], undefined);
  } finally {
    await s.close();
  }
});

test('history and the current pin are replayed on connect, and pins / deletes arrive live', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:history';
    const alice = s.client(arn, 'alice');
    await alice.connect();
    const first = await alice.sendMessage('first', { attributes: { k: 'v' } });
    const second = await alice.sendMessage('second');
    await s.hub.pinMessage(arn, first.id, { actor: { userId: 'server', credential: 'admin' } });

    const carol = s.client(arn, 'carol', []);
    const replayed = collect(carol, 'message');
    const pinned = next(carol, 'pinned');
    await carol.connect();
    const pin = await pinned;
    assert.deepEqual(replayed.map((m) => m.content), ['first', 'second'], 'history oldest first, before the pin');
    assert.equal(replayed[1].id, second.id);
    assert.equal(pin.messageId, first.id);
    assert.equal(pin.message.content, 'first');
    assert.deepEqual(pin.message.attributes, { k: 'v' });
    assert.deepEqual(pin.message.sender, { userId: 'alice', attributes: { displayName: 'alice' } });
    assert.equal(carol.pinnedMessage.messageId, first.id);

    // A moderator deletes the pinned message over the socket: everyone gets
    // MESSAGE_DELETED, then chat:unpinned with reason MESSAGE_DELETED.
    const mod = s.client(arn, 'mod', ['DELETE_MESSAGE']);
    await mod.connect();
    const deletedAtCarol = next(carol, 'messageDeleted');
    const unpinnedAtCarol = next(carol, 'unpinned');
    const ack = await mod.deleteMessage(first.id, { reason: 'spoiler' });
    assert.equal(ack.id, first.id);
    assert.deepEqual(await deletedAtCarol, { id: first.id, reason: 'spoiler', deleteTime: ack.deleteTime });
    assert.deepEqual(await unpinnedAtCarol, { messageId: first.id, reason: 'MESSAGE_DELETED' });
    assert.equal(carol.pinnedMessage, null);

    // A late joiner no longer gets the deleted message.
    const dave = s.client(arn, 'dave', []);
    const daveMsgs = collect(dave, 'message');
    await dave.connect();
    await sleep(50);
    assert.deepEqual(daveMsgs.map((m) => m.content), ['second']);
    assert.equal(dave.pinnedMessage, null);
  } finally {
    await s.close();
  }
});

test('pin and unpin over HTTP-shaped helpers reach clients as chat:pinned / chat:unpinned', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:pin-events';
    const alice = s.client(arn, 'alice');
    const bob = s.client(arn, 'bob', []);
    await alice.connect();
    await bob.connect();
    const m = await alice.sendMessage('pin this');
    const pinnedAtBob = next(bob, 'pinned');
    await s.hub.pinMessage(arn, m.id, { actor: { userId: 'mod', credential: 'chatToken' } });
    assert.equal((await pinnedAtBob).message.content, 'pin this');
    const unpinnedAtBob = next(bob, 'unpinned');
    await s.hub.unpinMessage(arn, { actor: { userId: 'mod', credential: 'chatToken' } });
    assert.deepEqual(await unpinnedAtBob, { messageId: m.id, reason: 'UNPINNED' });
    assert.equal(bob.pinnedMessage, null);
  } finally {
    await s.close();
  }
});

test('the send bucket answers 429 with RetryAfterMs; the next send is held back locally', async () => {
  const s = await startServer({ limits: { sendBurst: 2, sendRefillMs: 60000 } });
  try {
    const alice = s.client('arn:sdk:rate', 'alice');
    await alice.connect();
    await alice.sendMessage('1');
    await alice.sendMessage('2');
    const err = await alice.sendMessage('3').catch((e) => e);
    assert.ok(err instanceof sdk.LvsChatError);
    assert.equal(err.code, 'RATE_LIMITED');
    assert.equal(err.errorCode, 429);
    assert.equal(err.local, false);
    assert.ok(err.retryAfterMs > 59000 && err.retryAfterMs <= 60000, `retryAfterMs ${err.retryAfterMs}`);
    const local = await alice.sendMessage('4').catch((e) => e);
    assert.equal(local.code, 'RATE_LIMITED');
    assert.equal(local.local, true);
    assert.ok(local.retryAfterMs > 0);
  } finally {
    await s.close();
  }
});

test('slow mode refuses a viewer with SLOW_MODE and the time left; a moderator is exempt', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:slow';
    await s.hub.setSlowMode(arn, 30);
    const viewer = s.client(arn, 'viewer');
    const mod = s.client(arn, 'mod', ['SEND_MESSAGE', 'DELETE_MESSAGE']);
    await viewer.connect();
    await mod.connect();
    const slow = next(viewer, 'slowModeChanged');
    await viewer.sendMessage('one');
    const err = await viewer.sendMessage('two').catch((e) => e);
    assert.equal(err.code, 'SLOW_MODE');
    assert.equal(err.errorCode, 429);
    assert.ok(err.retryAfterMs > 29000 && err.retryAfterMs <= 30000, `retryAfterMs ${err.retryAfterMs}`);
    const state = await slow;
    assert.ok(state.cooldownUntil > Date.now() + 29000);
    assert.equal(state.exempt, false);
    assert.equal(mod.slowMode.exempt, true);
    await mod.sendMessage('a');
    await mod.sendMessage('b');
  } finally {
    await s.close();
  }
});

test('a message the review handler denies rejects with REVIEW_DENIED and reaches nobody', async () => {
  const s = await startServer({ review: async () => ({ status: 200, body: JSON.stringify({ ReviewResult: 'DENY' }) }) });
  try {
    const arn = 'arn:sdk:review';
    await s.hub.setReviewHandler(arn, { uri: `http://${REVIEW_HOST}/review`, fallbackResult: 'ALLOW' });
    const alice = s.client(arn, 'alice');
    const bob = s.client(arn, 'bob', []);
    await alice.connect();
    await bob.connect();
    const atBob = collect(bob, 'message');
    const err = await alice.sendMessage('bad words').catch((e) => e);
    assert.equal(err.code, 'REVIEW_DENIED');
    assert.equal(err.errorCode, 406);
    await sleep(50);
    assert.equal(atBob.length, 0);
  } finally {
    await s.close();
  }
});

test('the server\'s field checks agree with the client\'s: what the client allows, the server accepts', async () => {
  const s = await startServer();
  try {
    const alice = s.client('arn:sdk:limits', 'alice');
    await alice.connect();
    const longest = '😀'.repeat(500);
    const attrs = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, 'v'.repeat(100)])); // 10 x (2 + 100) = 1020 bytes
    const m = await alice.sendMessage(longest, { attributes: attrs });
    assert.equal(m.content, longest);
    await assert.rejects(alice.sendMessage(`${longest}x`), (e) => e.code === 'CONTENT_TOO_LONG' && e.local);
    await assert.rejects(alice.sendMessage('x', { attributes: { ...attrs, extra: '' } }), (e) => e.code === 'TOO_MANY_ATTRIBUTES');
    await assert.rejects(alice.sendMessage('x', { attributes: { k: 'v'.repeat(1024) } }), (e) => e.code === 'ATTRIBUTES_TOO_LARGE');
    assert.equal(alice.state, 'connected');
  } finally {
    await s.close();
  }
});

test('frame size: the client refuses an over-limit frame; a server with a lower limit closes 1009 and the client reconnects', async () => {
  const s = await startServer({ limits: { maxPayloadBytes: 300 } });
  try {
    const arn = 'arn:sdk:frame';
    const careful = s.client(arn, 'careful', ['SEND_MESSAGE'], { limits: { maxPayloadBytes: 300 } });
    await careful.connect();
    await careful.sendMessage('x'.repeat(150));
    await assert.rejects(careful.sendMessage('x'.repeat(300)), (e) => e.code === 'FRAME_TOO_LARGE');
    assert.equal(careful.state, 'connected');

    // A client that does not know about the lower limit: the server closes
    // the socket before parsing, the pending send rejects, the client comes back.
    const unaware = s.client(arn, 'unaware');
    await unaware.connect();
    const reconnecting = next(unaware, 'reconnecting');
    const err = await unaware.sendMessage('x'.repeat(400)).catch((e) => e);
    assert.equal(err.code, 'CONNECTION_CLOSED');
    const ev = await reconnecting;
    assert.equal(ev.close.code, 1009);
    assert.equal(ev.close.outcome, 'frame_too_large');
    await next(unaware, 'connected', (e) => e.reconnected);
  } finally {
    await s.close();
  }
});

test('DISCONNECT_USER closes the target with 4001: outcome kicked with the reason, no reconnect', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:kick';
    const mod = s.client(arn, 'mod', ['DISCONNECT_USER']);
    const bob = s.client(arn, 'bob', ['SEND_MESSAGE']);
    await mod.connect();
    await bob.connect();
    const closed = next(bob, 'closed');
    const reconnects = collect(bob, 'reconnecting');
    const ack = await mod.disconnectUser('bob', { reason: 'cool off' });
    assert.equal(ack.userId, 'bob');
    assert.equal(ack.self, false);
    const info = await closed;
    assert.equal(info.outcome, 'kicked');
    assert.equal(info.code, 4001);
    assert.equal(info.reason, 'cool off');
    assert.equal(info.willReconnect, false);
    await sleep(120);
    assert.equal(reconnects.length, 0);
    assert.equal(bob.state, 'disconnected');
    assert.equal(mod.state, 'connected');
  } finally {
    await s.close();
  }
});

test('a ban closes a live socket with 4003 and refuses the next connect; neither reconnects', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:ban';
    const bob = s.client(arn, 'bob');
    await bob.connect();
    const closed = next(bob, 'closed');
    await s.mesh.client.sAdd(`chatbans:${arn}`, 'bob');
    s.hub.kickBannedUser(arn, 'bob');
    const info = await closed;
    assert.equal(info.outcome, 'banned');
    assert.equal(info.code, 4003);

    // The server completes the upgrade and checks the ban afterwards, so
    // connect() resolves and the 4003 close follows straight after.
    const again = s.client(arn, 'bob');
    const reconnects = collect(again, 'reconnecting');
    const closedAgain = next(again, 'closed');
    await again.connect();
    const info2 = await closedAgain;
    assert.equal(info2.outcome, 'banned');
    assert.equal(info2.code, 4003);
    assert.equal(again.lastClose.outcome, 'banned');
    await sleep(120);
    assert.equal(reconnects.length, 0);
  } finally {
    await s.close();
  }
});

test('past the connection cap the oldest socket gets the 429 notice and 4029: outcome replaced', async () => {
  const s = await startServer({ limits: { maxConnectionsPerUser: 1 } });
  try {
    const arn = 'arn:sdk:cap';
    const tab1 = s.client(arn, 'alice');
    await tab1.connect();
    const notice = next(tab1, 'serverError');
    const closed = next(tab1, 'closed');
    const tab2 = s.client(arn, 'alice');
    await tab2.connect();
    assert.equal((await notice).code, 'CONNECTION_LIMIT');
    const info = await closed;
    assert.equal(info.outcome, 'replaced');
    assert.equal(info.code, 4029);
    await sleep(100);
    assert.equal(tab2.state, 'connected');
    assert.equal(tab1.state, 'disconnected');
  } finally {
    await s.close();
  }
});

test('an upgrade refused with 401 (bad signature, or ?token= with the legacy flag off) is final', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:auth';
    const good = pt.signChat({ arn, userId: 'eve', capabilities: ['SEND_MESSAGE'] });
    const parts = good.split('.');
    const tampered = `${parts[0]}.${parts[1]}.${parts[2].slice(0, -4)}AAAA`;
    for (const opts of [{ token: tampered }, { token: good, tokenTransport: 'query' }]) {
      const c = new sdk.LvsChatClient({ endpoint: s.endpoint, WebSocketImpl: WsPackage, reconnect: { baseDelayMs: 10, maxAttempts: 3 }, ...opts });
      const reconnects = collect(c, 'reconnecting');
      const err = await c.connect().catch((e) => e);
      assert.equal(err.code, 'UNAUTHORIZED');
      assert.equal(err.status, 401);
      assert.equal(c.lastClose.outcome, 'unauthorized');
      await sleep(60);
      assert.equal(reconnects.length, 0);
    }
  } finally {
    await s.close();
  }
});

test('a server-side close of every socket is retried with a fresh token and history is not duplicated', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:transient';
    let tokens = 0;
    const alice = s.client(arn, 'alice', ['SEND_MESSAGE'], {
      token: undefined,
      getAuthToken: async () => { tokens++; return pt.signChat({ arn, userId: 'alice', capabilities: ['SEND_MESSAGE'] }); },
    });
    await alice.connect();
    assert.equal(alice.channelArn, arn);
    const before = await alice.sendMessage('before the drop');
    const seen = collect(alice, 'message');
    const reconnecting = next(alice, 'reconnecting');
    s.hub.closeAll(); // what a pod shutdown does: close() with no code
    const ev = await reconnecting;
    assert.equal(ev.close.outcome, 'connection_lost');
    assert.equal(ev.close.code, 1005);
    await next(alice, 'connected', (e) => e.reconnected);
    await sleep(50);
    assert.equal(tokens, 2, 'getAuthToken is called again for the reconnect');
    assert.deepEqual(seen, [], `history replay of ${before.id} is de-duplicated`);
    const after = await alice.sendMessage('after the drop');
    assert.equal(after.content, 'after the drop');
  } finally {
    await s.close();
  }
});

test('pod drain: the going-away notice moves the client to a new socket with jitter; history is not duplicated', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:drain';
    const alice = s.client(arn, 'alice', ['SEND_MESSAGE'], { random: () => 0 });
    await alice.connect();
    const before = await alice.sendMessage('before the drain');
    const seen = collect(alice, 'message');
    const closes = collect(alice, 'closed');
    const goingAway = next(alice, 'goingAway');
    const reconnecting = next(alice, 'reconnecting');
    const upgradesBefore = s.upgrades.length;
    chatWsServer.notifyGoingAway({ retryAfterMs: 50 });
    const ga = await goingAway;
    assert.deepEqual(ga, { reason: 'draining', reconnect: true, retryAfterMs: 50, reconnectInMs: 50 });
    const ev = await reconnecting;
    assert.equal(ev.close.outcome, 'going_away');
    assert.ok(ev.delayMs <= 50, `delay ${ev.delayMs}`);
    await next(alice, 'connected', (e) => e.reconnected);
    assert.equal(s.upgrades.length, upgradesBefore + 1, 'one new socket');
    await sleep(50);
    assert.deepEqual(seen, [], `history replay of ${before.id} is de-duplicated`);
    assert.deepEqual(closes, []);
    assert.equal((await alice.sendMessage('after the move')).content, 'after the move');
  } finally {
    await s.close();
  }
});

test('pod drain: a 1001 close without the notice is reconnected promptly', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:drain-close';
    // A slow backoff, to show the 1001 path does not use it.
    const alice = s.client(arn, 'alice', ['SEND_MESSAGE'], { reconnect: { baseDelayMs: 5000, maxDelayMs: 10000, maxAttempts: 3 } });
    await alice.connect();
    const reconnecting = next(alice, 'reconnecting');
    chatWsServer.closeAllForDrain();
    const ev = await reconnecting;
    assert.equal(ev.close.outcome, 'going_away');
    assert.equal(ev.close.code, 1001);
    assert.ok(ev.delayMs <= 250, `delay ${ev.delayMs}`);
    await next(alice, 'connected', (e) => e.reconnected);
  } finally {
    await s.close();
  }
});

test('disconnect() closes the server-side subscription and leaves no timers in the client', async () => {
  const s = await startServer();
  try {
    const arn = 'arn:sdk:disconnect';
    const alice = s.client(arn, 'alice');
    await alice.connect();
    assert.equal(s.hub.channels.get(arn).size, 1);
    alice.disconnect();
    await sleep(50);
    assert.equal(s.hub.channels.has(arn), false, 'the server saw the close and unsubscribed');
    assert.equal(alice._reconnectTimer, null);
    assert.equal(alice._pending.size, 0);
    assert.equal(alice.state, 'disconnected');
  } finally {
    await s.close();
  }
});
