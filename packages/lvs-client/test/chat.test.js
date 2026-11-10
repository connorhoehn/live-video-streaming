/**
 * LvsChatClient against an in-memory WebSocket that speaks the server's
 * frames (src/chat/chatWsServer.js, src/chat/ChatHub.js). The same client
 * runs against the real server code in test/chat-client-sdk.test.js at the
 * repo root; this file covers the paths that are awkward to force there
 * (handshake statuses, unknown close codes, timeouts, backoff bounds).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';

import {
  LvsChatClient,
  LvsChatError,
  LvsChatLimitError,
  CHAT_LIMIT_DEFAULTS,
  CHAT_CLOSE_CODES,
  validateChatMessage,
  classifyChatClose,
  chatBackoffDelayMs,
  chatCodePointLength,
  CHAT_SUBPROTOCOL,
  CHAT_TOKEN_SUBPROTOCOL_PREFIX,
  CHAT_EVENT_GOING_AWAY,
} from '../src/index.js';

const ARN = 'arn:aws:ivs:us-east-1:123:channel/chat';
const ENDPOINT = 'http://lvs.test';

function jwt(claims) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256' })}.${b64(claims)}.sig`;
}

function chatToken({ sub = 'alice', capabilities = ['VIEW_MESSAGES', 'SEND_MESSAGE'], arn = ARN, expInSec = 3600, ...rest } = {}) {
  return jwt({ arn, sub, capabilities, aud: 'chat', iss: 'lvs', exp: Math.floor(Date.now() / 1000) + expInSec, ...rest });
}

const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Fake chat socket. `behavior` decides what happens to each new socket:
 * 'open' (default), { refuse: 401 } (ws-package style error then 1006),
 * { refuse: null } (browser style: no status), or a function(ws).
 */
class FakeChatSocket {
  constructor(url, opts) {
    this.url = url;
    this.opts = opts;
    this.readyState = 0;
    this.sent = [];
    this.closedWith = null;
    this.onopen = null;
    this.onmessage = null;
    this.onerror = null;
    this.onclose = null;
    FakeChatSocket.instances.push(this);
    const behavior = FakeChatSocket.behaviors.length ? FakeChatSocket.behaviors.shift() : 'open';
    queueMicrotask(() => {
      if (behavior === 'open') {
        this.readyState = 1;
        if (this.onopen) this.onopen({});
      } else if (behavior && typeof behavior === 'object' && 'refuse' in behavior) {
        this.readyState = 3;
        const message = behavior.refuse ? `Unexpected server response: ${behavior.refuse}` : '';
        if (this.onerror) this.onerror({ message, error: message ? new Error(message) : undefined });
        if (this.onclose) this.onclose({ code: 1006, reason: '' });
      } else if (typeof behavior === 'function') {
        behavior(this);
      }
    });
  }
  get frames() { return this.sent.map((s) => JSON.parse(s)); }
  send(data) {
    if (this.readyState !== 1) throw new Error('not open');
    this.sent.push(data);
    if (FakeChatSocket.onSend) FakeChatSocket.onSend(this, JSON.parse(data));
  }
  close(code, reason) {
    this.closedWith = { code, reason };
    this.readyState = 3;
  }
  /** Server side: deliver a frame. */
  deliver(obj) { if (this.onmessage) this.onmessage({ data: JSON.stringify(obj) }); }
  /** Server side: close the socket with `code`. */
  serverClose(code, reason = '') {
    this.readyState = 3;
    if (this.onclose) this.onclose({ code, reason });
  }
}
FakeChatSocket.instances = [];
FakeChatSocket.behaviors = [];
FakeChatSocket.onSend = null;

function reset() {
  FakeChatSocket.instances = [];
  FakeChatSocket.behaviors = [];
  FakeChatSocket.onSend = null;
}

/** The server's echo of a SEND_MESSAGE (ChatHub._reviewAndDeliver). */
function echo(ws, frame, { id = `m${FakeChatSocket.instances.length}${ws.sent.length}`, userId = 'alice' } = {}) {
  ws.deliver({
    Type: 'MESSAGE', Id: id, RequestId: frame.RequestId,
    Sender: { UserId: userId, Attributes: {} },
    Content: frame.Content, Attributes: frame.Attributes || {}, SendTime: new Date().toISOString(),
  });
}

function makeClient(opts = {}) {
  return new LvsChatClient({
    endpoint: ENDPOINT,
    token: chatToken(),
    WebSocketImpl: FakeChatSocket,
    reconnect: { baseDelayMs: 2, maxDelayMs: 10, maxAttempts: 3 },
    random: () => 0.5,
    ...opts,
  });
}

function lastSocket() { return FakeChatSocket.instances[FakeChatSocket.instances.length - 1]; }

// ── Pure helpers ──────────────────────────────────────────────────────

test('limit defaults match the server defaults in src/chat/chatLimits.js', () => {
  assert.deepEqual({ ...CHAT_LIMIT_DEFAULTS }, {
    maxPayloadBytes: 8192, maxMessageLength: 500, maxAttributes: 10,
    maxAttributesBytes: 1024, maxReasonLength: 256, maxIdentifierLength: 128,
  });
});

test('validateChatMessage counts code points and attribute bytes like the server', () => {
  assert.equal(chatCodePointLength('😀'.repeat(3)), 3);
  validateChatMessage({ content: '😀'.repeat(500) });
  assert.throws(() => validateChatMessage({ content: 'x'.repeat(501) }), (e) => e instanceof LvsChatLimitError && e.code === 'CONTENT_TOO_LONG' && e.limit === 500 && e.actual === 501);
  assert.throws(() => validateChatMessage({ content: 42 }), (e) => e.code === 'INVALID_ARGUMENT');
  const eleven = Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`k${i}`, 'v']));
  assert.throws(() => validateChatMessage({ content: '', attributes: eleven }), (e) => e.code === 'TOO_MANY_ATTRIBUTES');
  // 1024 bytes exactly passes; one more byte (a 2-byte character in place of a 1-byte one) fails.
  validateChatMessage({ content: 'hi', attributes: { k: 'v'.repeat(1023) } });
  assert.throws(() => validateChatMessage({ content: 'hi', attributes: { k: `é${'v'.repeat(1022)}` } }), (e) => e.code === 'ATTRIBUTES_TOO_LARGE' && e.actual === 1025);
  // Non-string values count as their JSON.
  assert.throws(() => validateChatMessage({ content: '', attributes: { k: { a: 'x'.repeat(1020) } } }), (e) => e.code === 'ATTRIBUTES_TOO_LARGE');
  assert.throws(() => validateChatMessage({ content: '', attributes: ['a'] }), (e) => e.code === 'INVALID_ARGUMENT');
  // Overrides, including "no limit".
  validateChatMessage({ content: 'x'.repeat(600) }, { maxMessageLength: null });
  assert.throws(() => validateChatMessage({ content: 'xxx' }, { maxMessageLength: 2 }), (e) => e.code === 'CONTENT_TOO_LONG');
});

test('classifyChatClose maps every documented close code', () => {
  assert.deepEqual(classifyChatClose(4001), { outcome: 'kicked', reconnect: false });
  assert.deepEqual(classifyChatClose(4003), { outcome: 'banned', reconnect: false });
  assert.deepEqual(classifyChatClose(4029), { outcome: 'replaced', reconnect: false });
  assert.deepEqual(classifyChatClose(1009), { outcome: 'frame_too_large', reconnect: true });
  assert.deepEqual(classifyChatClose(1011), { outcome: 'server_error', reconnect: true });
  assert.deepEqual(classifyChatClose(1001), { outcome: 'going_away', reconnect: true });
  for (const code of [1000, 1005, 1006]) assert.deepEqual(classifyChatClose(code), { outcome: 'connection_lost', reconnect: true });
  assert.deepEqual(classifyChatClose(4999), { outcome: 'rejected', reconnect: false });
  assert.equal(CHAT_CLOSE_CODES.BANNED, 4003);
});

test('chatBackoffDelayMs doubles, caps and jitters within [cap/2, cap]', () => {
  const o = { baseDelayMs: 100, maxDelayMs: 1000 };
  assert.equal(chatBackoffDelayMs(1, o, () => 0), 50);
  assert.equal(chatBackoffDelayMs(1, o, () => 1), 100);
  assert.equal(chatBackoffDelayMs(3, o, () => 1), 400);
  assert.equal(chatBackoffDelayMs(10, o, () => 0), 500);
  assert.equal(chatBackoffDelayMs(10, o, () => 1), 1000);
  for (let i = 0; i < 50; i++) {
    const d = chatBackoffDelayMs(4, o);
    assert.ok(d >= 400 && d <= 800, `delay ${d}`);
  }
});

// ── Connecting ────────────────────────────────────────────────────────

test('by default the token travels in the subprotocol, never in the URL, and connect resolves on open', async () => {
  reset();
  const tok = chatToken();
  const c = makeClient({ token: tok });
  const states = [];
  c.on('stateChanged', (s) => states.push(s));
  await c.connect();
  const ws = lastSocket();
  assert.equal(ws.url, `ws://lvs.test/api/channels/${encodeURIComponent(ARN)}/chat/socket`);
  assert.deepEqual(ws.opts, [CHAT_SUBPROTOCOL, `${CHAT_TOKEN_SUBPROTOCOL_PREFIX}${tok}`]);
  assert.equal(CHAT_SUBPROTOCOL, 'lvs.chat.v1');
  assert.equal(CHAT_TOKEN_SUBPROTOCOL_PREFIX, 'lvs.bearer.');
  assert.deepEqual(states, ['connecting', 'connected']);
  assert.equal(c.userId, 'alice');
  assert.equal(c.channelArn, ARN);
  c.disconnect();
});

test('header transport sends the token as a Bearer header', async () => {
  reset();
  const c = makeClient({ tokenTransport: 'header' });
  await c.connect();
  assert.match(lastSocket().opts.headers.Authorization, /^Bearer ey/);
  c.disconnect();
});

test('query transport puts the url-encoded token in ?token=', async () => {
  reset();
  const tok = chatToken();
  const c = makeClient({ token: tok, tokenTransport: 'query' });
  await c.connect();
  assert.equal(lastSocket().url, `ws://lvs.test/api/channels/${encodeURIComponent(ARN)}/chat/socket?token=${encodeURIComponent(tok)}`);
  assert.equal(lastSocket().opts, undefined);
  c.disconnect();
});

test('a token the server would refuse never opens a socket', async () => {
  for (const [token, outcome, code] of [
    [jwt({ arn: ARN, sub: 'a', role: 'publisher', aud: 'stage' }), 'token_type_mismatch', 'TOKEN_TYPE_MISMATCH'],
    [jwt({ arn: ARN, sub: 'a', role: 'publisher' }), 'token_type_mismatch', 'TOKEN_TYPE_MISMATCH'],
    [chatToken({ expInSec: -10 }), 'token_expired', 'TOKEN_EXPIRED'],
  ]) {
    reset();
    const c = makeClient({ token });
    const closed = [];
    c.on('closed', (i) => closed.push(i));
    await assert.rejects(c.connect(), (e) => e instanceof LvsChatError && e.code === code);
    assert.equal(FakeChatSocket.instances.length, 0);
    assert.equal(closed[0].outcome, outcome);
    assert.equal(closed[0].willReconnect, false);
    assert.equal(c.state, 'disconnected');
  }
  reset();
  const other = makeClient({ token: chatToken({ arn: 'arn:other' }), channelArn: ARN });
  await assert.rejects(other.connect(), (e) => e.code === 'CHANNEL_MISMATCH');
  assert.equal(FakeChatSocket.instances.length, 0);
});

test('an upgrade refused with 401 or 403 is final; no reconnect', async () => {
  for (const [status, code] of [[401, 'UNAUTHORIZED'], [403, 'FORBIDDEN']]) {
    reset();
    FakeChatSocket.behaviors.push({ refuse: status });
    const c = makeClient();
    let reconnects = 0;
    c.on('reconnecting', () => reconnects++);
    await assert.rejects(c.connect(), (e) => e.code === code && e.status === status);
    await sleep(30);
    assert.equal(FakeChatSocket.instances.length, 1);
    assert.equal(reconnects, 0);
    assert.equal(c.lastClose.outcome, status === 401 ? 'unauthorized' : 'forbidden');
  }
});

test('an upgrade failure with no status is retried, calling getAuthToken each time, then gives up', async () => {
  reset();
  FakeChatSocket.behaviors.push({ refuse: null }, { refuse: null }, { refuse: null }, { refuse: null });
  let calls = 0;
  const c = makeClient({ token: undefined, channelArn: ARN, getAuthToken: async () => { calls++; return chatToken(); } });
  const attempts = [];
  c.on('reconnecting', (ev) => attempts.push(ev));
  await assert.rejects(c.connect(), (e) => e.code === 'UNREACHABLE');
  assert.equal(FakeChatSocket.instances.length, 4, 'first try + maxAttempts (3) retries');
  assert.equal(calls, 4);
  assert.deepEqual(attempts.map((a) => a.attempt), [1, 2, 3]);
  assert.equal(attempts[0].close.outcome, 'handshake_failed');
  assert.equal(c.lastClose.outcome, 'unreachable');
  assert.equal(c.lastClose.lastOutcome, 'handshake_failed');
});

test('a getAuthToken failure is retried and then succeeds', async () => {
  reset();
  let calls = 0;
  const c = makeClient({
    token: undefined,
    channelArn: ARN,
    getAuthToken: async () => { calls++; if (calls === 1) throw new Error('backend down'); return chatToken(); },
  });
  const outcomes = [];
  c.on('reconnecting', (ev) => outcomes.push(ev.close.outcome));
  await c.connect();
  assert.deepEqual(outcomes, ['token_unavailable']);
  assert.equal(c.state, 'connected');
  c.disconnect();
});

// ── Close codes after open ────────────────────────────────────────────

for (const [code, outcome] of [[4001, 'kicked'], [4003, 'banned'], [4029, 'replaced'], [4100, 'rejected']]) {
  test(`close ${code} ends the session as '${outcome}' without reconnecting`, async () => {
    reset();
    const c = makeClient();
    await c.connect();
    const closed = [];
    c.on('closed', (i) => closed.push(i));
    lastSocket().serverClose(code, 'x');
    await sleep(30);
    assert.equal(FakeChatSocket.instances.length, 1);
    assert.equal(c.state, 'disconnected');
    assert.equal(closed.length, 1);
    assert.equal(closed[0].outcome, outcome);
    assert.equal(closed[0].code, code);
    assert.equal(closed[0].willReconnect, false);
  });
}

// ── Pod drain ─────────────────────────────────────────────────────────

function goingAway(ws, retryAfterMs = '40') {
  ws.deliver({
    Type: 'EVENT', Id: 'g1', EventName: CHAT_EVENT_GOING_AWAY,
    Attributes: { Reason: 'draining', Reconnect: 'true', RetryAfterMs: retryAfterMs }, SendTime: 't',
  });
}

test('going-away: the client closes the old socket after the hint plus jitter and reconnects at once', async () => {
  reset();
  const c = makeClient({ random: () => 0.5 });
  await c.connect();
  const old = lastSocket();
  const seen = [];
  c.on('goingAway', (e) => seen.push(['goingAway', e]));
  c.on('reconnecting', (e) => seen.push(['reconnecting', e.close.outcome, e.delayMs]));
  c.on('closed', (e) => seen.push(['closed', e.outcome]));
  goingAway(old);
  // 40 ms hint + 0.5 of a 250 ms minimum jitter window.
  assert.deepEqual(seen, [['goingAway', { reason: 'draining', reconnect: true, retryAfterMs: 40, reconnectInMs: 165 }]]);
  await sleep(60);
  assert.equal(FakeChatSocket.instances.length, 1, 'stays on the draining pod until the delay passes');
  await sleep(400);
  assert.deepEqual(old.closedWith, { code: 1000, reason: 'moving off a draining server' });
  assert.equal(FakeChatSocket.instances.length, 2);
  assert.deepEqual(seen.slice(1), [['reconnecting', 'going_away', 0]]);
  await sleep(10);
  assert.equal(c.state, 'connected');
  c.disconnect();
});

test('going-away: a 1001 close before the move waits out the remaining delay, then reconnects', async () => {
  reset();
  const c = makeClient({ random: () => 0 });
  await c.connect();
  goingAway(lastSocket(), '120');
  await sleep(20);
  const reconnecting = [];
  c.on('reconnecting', (e) => reconnecting.push(e));
  lastSocket().serverClose(1001, 'server going away');
  assert.equal(reconnecting.length, 1);
  assert.equal(reconnecting[0].close.outcome, 'going_away');
  assert.ok(reconnecting[0].delayMs > 0 && reconnecting[0].delayMs <= 100, `the remaining part of 120 ms, not a new wait: ${reconnecting[0].delayMs}`);
  await sleep(30);
  assert.equal(FakeChatSocket.instances.length, 1);
  await sleep(300);
  assert.equal(FakeChatSocket.instances.length, 2);
  assert.equal(c.state, 'connected');
  c.disconnect();
});

test('a bare 1001 close reconnects within the short going-away jitter, not the backoff', async () => {
  reset();
  const c = makeClient({ random: () => 1, reconnect: { baseDelayMs: 5000, maxDelayMs: 10000, maxAttempts: 3 } });
  await c.connect();
  const reconnecting = [];
  c.on('reconnecting', (e) => reconnecting.push(e));
  lastSocket().serverClose(1001, '');
  assert.equal(reconnecting[0].close.outcome, 'going_away');
  assert.ok(reconnecting[0].delayMs <= 250, `delay ${reconnecting[0].delayMs}`);
  await sleep(300);
  assert.equal(c.state, 'connected');
  c.disconnect();
});

test('disconnect() during a going-away wait cancels the move', async () => {
  reset();
  const c = makeClient();
  await c.connect();
  goingAway(lastSocket(), '30');
  c.disconnect();
  await sleep(350);
  assert.equal(FakeChatSocket.instances.length, 1);
  assert.equal(c._moveTimer, null);
});

test('a moderator disconnect of this user carries the USER_DISCONNECTED reason into the close', async () => {
  reset();
  const c = makeClient();
  await c.connect();
  const ws = lastSocket();
  const seen = [];
  c.on('userDisconnected', (e) => seen.push(e));
  ws.deliver({ Type: 'USER_DISCONNECTED', UserId: 'alice', Reason: 'spam', DisconnectTime: 't' });
  ws.serverClose(4001, 'disconnected by admin');
  assert.equal(seen[0].self, true);
  assert.equal(c.lastClose.outcome, 'kicked');
  assert.equal(c.lastClose.reason, 'spam');
});

for (const code of [1006, 1005, 1011, 1009]) {
  test(`close ${code} reconnects with backoff and de-duplicates the history replay`, async () => {
    reset();
    const c = makeClient();
    await c.connect();
    const messages = [];
    c.on('message', (m) => messages.push(m.id));
    const reconnected = [];
    c.on('connected', (e) => reconnected.push(e.reconnected));
    const history = { Type: 'MESSAGE', Id: 'h1', Sender: { UserId: 'bob', Attributes: {} }, Content: 'old', Attributes: {}, SendTime: 't' };
    lastSocket().deliver(history);
    const states = [];
    c.on('stateChanged', (s) => states.push(s));
    lastSocket().serverClose(code);
    await sleep(30);
    assert.equal(FakeChatSocket.instances.length, 2);
    assert.equal(c.state, 'connected');
    assert.deepEqual(states, ['reconnecting', 'connected']);
    assert.deepEqual(reconnected, [true]);
    lastSocket().deliver(history);
    lastSocket().deliver({ ...history, Id: 'h2', Content: 'new' });
    assert.deepEqual(messages, ['h1', 'h2']);
    c.disconnect();
  });
}

test('reconnect: false leaves a dropped socket closed', async () => {
  reset();
  const c = makeClient({ reconnect: false });
  await c.connect();
  lastSocket().serverClose(1006);
  await sleep(20);
  assert.equal(FakeChatSocket.instances.length, 1);
  assert.equal(c.lastClose.outcome, 'connection_lost');
  assert.equal(c.lastClose.willReconnect, false);
});

// ── Sending ───────────────────────────────────────────────────────────

test('sendMessage writes the IVS frame and resolves with the echo matched by RequestId', async () => {
  reset();
  const c = makeClient();
  await c.connect();
  FakeChatSocket.onSend = (ws, f) => queueMicrotask(() => echo(ws, f, { id: 'srv-1' }));
  const got = [];
  c.on('message', (m) => got.push(m));
  const msg = await c.sendMessage('hello', { attributes: { color: 'red' } });
  const frame = lastSocket().frames[0];
  assert.equal(frame.Action, 'SEND_MESSAGE');
  assert.equal(frame.Content, 'hello');
  assert.deepEqual(frame.Attributes, { color: 'red' });
  assert.equal(typeof frame.RequestId, 'string');
  assert.equal(msg.id, 'srv-1');
  assert.equal(msg.requestId, frame.RequestId);
  assert.deepEqual(msg.attributes, { color: 'red' });
  assert.equal(msg.sender.userId, 'alice');
  assert.equal(got.length, 1, 'the echo is also a message event');
  c.disconnect();
});

test('limits are enforced before anything is sent', async () => {
  reset();
  const c = makeClient({ limits: { maxPayloadBytes: 200 } });
  await c.connect();
  await assert.rejects(c.sendMessage('x'.repeat(501)), (e) => e instanceof LvsChatLimitError && e.code === 'CONTENT_TOO_LONG');
  await assert.rejects(c.sendMessage('x'.repeat(250)), (e) => e.code === 'FRAME_TOO_LARGE' && e.limit === 200);
  await assert.rejects(c.sendMessage('x', { requestId: 'r'.repeat(129) }), (e) => e.code === 'IDENTIFIER_TOO_LONG');
  assert.equal(lastSocket().sent.length, 0);
  c.disconnect();
});

test('actions the token lacks are refused locally', async () => {
  reset();
  const c = makeClient({ token: chatToken({ capabilities: ['VIEW_MESSAGES'] }) });
  await c.connect();
  await assert.rejects(c.sendMessage('hi'), (e) => e.code === 'CAPABILITY_MISSING');
  await assert.rejects(c.deleteMessage('m1'), (e) => e.code === 'CAPABILITY_MISSING');
  await assert.rejects(c.disconnectUser('bob'), (e) => e.code === 'CAPABILITY_MISSING');
  await assert.rejects(c.pinMessage('m1'), (e) => e.code === 'CAPABILITY_MISSING');
  assert.equal(c.isModerator, false);
  assert.equal(lastSocket().sent.length, 0);
  c.disconnect();
});

test('sending while not connected is NOT_CONNECTED', async () => {
  reset();
  const c = makeClient();
  await assert.rejects(c.sendMessage('hi'), (e) => e.code === 'NOT_CONNECTED' && e.local);
});

for (const [frame, code] of [
  [{ ErrorCode: 429, ErrorMessage: 'message rate limit exceeded', RetryAfterMs: 840 }, 'RATE_LIMITED'],
  [{ ErrorCode: 429, ErrorMessage: 'slow mode is on; wait before sending again', RetryAfterMs: 4000 }, 'SLOW_MODE'],
  [{ ErrorCode: 429, ErrorMessage: 'too many messages awaiting delivery' }, 'TOO_MANY_PENDING'],
  [{ ErrorCode: 406, ErrorMessage: 'message rejected by review handler' }, 'REVIEW_DENIED'],
  [{ ErrorCode: 403, ErrorMessage: 'capability denied' }, 'CAPABILITY_DENIED'],
  [{ ErrorCode: 400, ErrorMessage: 'Content exceeds 100 characters' }, 'INVALID_REQUEST'],
  [{ ErrorCode: 500, ErrorMessage: 'User is banned from this channel' }, 'BANNED'],
  [{ ErrorCode: 500, ErrorMessage: 'boom' }, 'SERVER_ERROR'],
]) {
  test(`an ERROR ${frame.ErrorCode} (${frame.ErrorMessage}) rejects the send with ${code}`, async () => {
    reset();
    const c = makeClient();
    await c.connect();
    FakeChatSocket.onSend = (ws, f) => queueMicrotask(() => ws.deliver({ Type: 'ERROR', RequestId: f.RequestId, ...frame }));
    await assert.rejects(c.sendMessage('hi'), (e) => {
      assert.equal(e.code, code);
      assert.equal(e.errorCode, frame.ErrorCode);
      assert.equal(e.local, false);
      assert.equal(e.retryAfterMs, frame.RetryAfterMs);
      return true;
    });
    c.disconnect();
  });
}

test('after a slow-mode refusal, sends are held back locally until RetryAfterMs passes', async () => {
  reset();
  let now = 1_000_000;
  const c = makeClient({ now: () => now });
  await c.connect();
  const slow = [];
  c.on('slowModeChanged', (s) => slow.push(s));
  FakeChatSocket.onSend = (ws, f) => queueMicrotask(() => ws.deliver({ Type: 'ERROR', RequestId: f.RequestId, ErrorCode: 429, ErrorMessage: 'slow mode is on; wait before sending again', RetryAfterMs: 3000 }));
  await assert.rejects(c.sendMessage('one'), (e) => e.code === 'SLOW_MODE' && !e.local);
  assert.equal(slow.length, 1);
  assert.equal(c.slowMode.cooldownUntil, 1_003_000);
  now += 1000;
  await assert.rejects(c.sendMessage('two'), (e) => e.code === 'SLOW_MODE' && e.local && e.retryAfterMs === 2000);
  assert.equal(lastSocket().sent.length, 1, 'the held-back send never reached the socket');
  now += 2000;
  FakeChatSocket.onSend = (ws, f) => queueMicrotask(() => echo(ws, f));
  await c.sendMessage('three');
  assert.equal(lastSocket().sent.length, 2);
  c.disconnect();
});

test('deleteMessage and disconnectUser resolve on the broadcast frames', async () => {
  reset();
  const c = makeClient({ token: chatToken({ capabilities: ['VIEW_MESSAGES', 'DELETE_MESSAGE', 'DISCONNECT_USER'] }) });
  await c.connect();
  assert.equal(c.isModerator, true);
  assert.equal(c.slowMode.exempt, true);
  FakeChatSocket.onSend = (ws, f) => queueMicrotask(() => {
    if (f.Action === 'DELETE_MESSAGE') ws.deliver({ Type: 'MESSAGE_DELETED', Id: f.Id, Reason: f.Reason || '', DeleteTime: 't' });
    if (f.Action === 'DISCONNECT_USER') ws.deliver({ Type: 'USER_DISCONNECTED', UserId: f.UserId, Reason: f.Reason || '', DisconnectTime: 't' });
  });
  const del = await c.deleteMessage('m1', { reason: 'off topic' });
  assert.deepEqual(del, { id: 'm1', reason: 'off topic', deleteTime: 't' });
  const dis = await c.disconnectUser('bob');
  assert.equal(dis.userId, 'bob');
  assert.equal(dis.self, false);
  await assert.rejects(c.deleteMessage('m1', { reason: 'r'.repeat(257) }), (e) => e.code === 'REASON_TOO_LONG');
  await assert.rejects(c.disconnectUser(''), (e) => e.code === 'INVALID_ARGUMENT');
  c.disconnect();
});

test('a request with no answer times out; a socket close rejects what is pending', async () => {
  reset();
  const c = makeClient({ requestTimeoutMs: 20 });
  await c.connect();
  await assert.rejects(c.sendMessage('lost'), (e) => e.code === 'TIMEOUT');
  const pending = c.sendMessage('cut off');
  lastSocket().serverClose(1006);
  await assert.rejects(pending, (e) => e.code === 'CONNECTION_CLOSED');
  c.disconnect();
});

// ── Receiving ─────────────────────────────────────────────────────────

test('pins, unpins, deletes and unknown frames are surfaced as typed events', async () => {
  reset();
  const c = makeClient();
  await c.connect();
  const ws = lastSocket();
  const log = [];
  c.on('pinned', (p) => log.push(['pinned', p]));
  c.on('unpinned', (u) => log.push(['unpinned', u]));
  c.on('messageDeleted', (d) => log.push(['deleted', d]));
  c.on('event', (e) => log.push(['event', e.eventName]));
  ws.deliver({
    Type: 'EVENT', Id: 'e1', EventName: 'chat:pinned', SendTime: 'p',
    Attributes: {
      MessageId: 'm1', Content: 'pin me', SenderUserId: 'bob', SenderAttributes: '{"name":"Bob"}',
      MessageAttributes: '{"k":"v"}', MessageSendTime: 's', PinTime: 'p',
    },
  });
  assert.deepEqual(c.pinnedMessage, {
    eventId: 'e1', messageId: 'm1', pinTime: 'p',
    message: { id: 'm1', requestId: null, content: 'pin me', attributes: { k: 'v' }, sendTime: 's', sender: { userId: 'bob', attributes: { name: 'Bob' } } },
  });
  ws.deliver({ Type: 'EVENT', Id: 'e2', EventName: 'chat:unpinned', Attributes: { MessageId: 'other', Reason: 'UNPINNED' }, SendTime: 'u' });
  assert.ok(c.pinnedMessage, 'an unpin for another message leaves the pin');
  ws.deliver({ Type: 'EVENT', Id: 'e3', EventName: 'chat:unpinned', Attributes: { MessageId: 'm1', Reason: 'MESSAGE_DELETED' }, SendTime: 'u' });
  assert.equal(c.pinnedMessage, null);
  ws.deliver({ Type: 'MESSAGE_DELETED', Id: 'm1', Reason: '', DeleteTime: 'd' });
  ws.deliver({ Type: 'EVENT', Id: 'e4', EventName: 'custom:thing', Attributes: {}, SendTime: 'x' });
  ws.deliver({ Type: 'SOMETHING_NEW' });
  ws.onmessage({ data: 'not json' });
  ws.onmessage({ data: Buffer.from(JSON.stringify({ Type: 'MESSAGE', Id: 'bin', Sender: { UserId: 'x' }, Content: 'b' })) });
  assert.deepEqual(log.map((l) => l[0] === 'event' ? `event:${l[1]}` : l[0]), [
    'pinned', 'event:chat:pinned', 'unpinned', 'event:chat:unpinned', 'unpinned', 'event:chat:unpinned', 'deleted', 'event:custom:thing',
  ]);
  assert.equal(log[4][1].reason, 'MESSAGE_DELETED');
  c.disconnect();
});

test('an unsolicited ERROR (connection-limit notice) is a serverError event', async () => {
  reset();
  const c = makeClient();
  await c.connect();
  const errs = [];
  c.on('serverError', (e) => errs.push(e));
  lastSocket().deliver({ Type: 'ERROR', ErrorCode: 429, ErrorMessage: 'connection limit of 5 per user reached; closed in favour of a newer connection' });
  lastSocket().serverClose(4029, 'too many connections');
  assert.equal(errs[0].code, 'CONNECTION_LIMIT');
  assert.equal(c.lastClose.outcome, 'replaced');
});

// ── HTTP helpers ──────────────────────────────────────────────────────

test('pin / unpin use the moderator chat token; refreshSlowMode uses readToken', async () => {
  reset();
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (init.method === 'PUT') return { ok: true, status: 200, json: async () => ({ arn: ARN, pinned: { messageId: 'm1', message: {}, pinnedBy: {}, pinTime: 't' } }) };
    if (init.method === 'DELETE') return { ok: true, status: 204, json: async () => null };
    return { ok: true, status: 200, json: async () => ({ arn: ARN, intervalSeconds: 30 }) };
  };
  const tok = chatToken({ capabilities: ['VIEW_MESSAGES', 'DELETE_MESSAGE'] });
  const c = makeClient({ token: tok, fetchImpl, readToken: async () => 'stage-token' });
  const pinned = await c.pinMessage('m1');
  assert.equal(pinned.messageId, 'm1');
  await c.unpinMessage();
  const slowEvents = [];
  c.on('slowModeChanged', (s) => slowEvents.push(s));
  assert.equal(await c.refreshSlowMode(), 30);
  const base = `${ENDPOINT}/api/channels/${encodeURIComponent(ARN)}`;
  assert.deepEqual(calls.map((x) => [x.init.method, x.url, x.init.headers.Authorization]), [
    ['PUT', `${base}/chat/pin`, `Bearer ${tok}`],
    ['DELETE', `${base}/chat/pin`, `Bearer ${tok}`],
    ['GET', `${base}/chat/slow-mode`, 'Bearer stage-token'],
  ]);
  assert.equal(calls[0].init.body, JSON.stringify({ messageId: 'm1' }));
  assert.equal(c.slowMode.intervalSeconds, 30);
  assert.equal(slowEvents.length, 1);

  const failing = makeClient({ token: tok, fetchImpl: async () => ({ ok: false, status: 404, json: async () => ({ error: 'message not found in chat history' }) }) });
  await assert.rejects(failing.pinMessage('zzz'), (e) => e.code === 'HTTP_ERROR' && e.status === 404 && /not found/.test(e.message));
  await assert.rejects(makeClient().refreshSlowMode(), (e) => e.code === 'INVALID_ARGUMENT');
});

// ── disconnect() ──────────────────────────────────────────────────────

test('disconnect during a pending reconnect cancels it and leaves nothing behind', async () => {
  reset();
  const c = makeClient({ reconnect: { baseDelayMs: 50, maxDelayMs: 50, maxAttempts: 5 } });
  await c.connect();
  const ws = lastSocket();
  lastSocket().serverClose(1006);
  assert.equal(c.state, 'reconnecting');
  assert.ok(c._reconnectTimer, 'a reconnect is scheduled');
  const closed = [];
  c.on('closed', (i) => closed.push(i));
  c.disconnect();
  assert.equal(c._reconnectTimer, null);
  await sleep(80);
  assert.equal(FakeChatSocket.instances.length, 1, 'no socket after disconnect');
  assert.equal(closed[0].outcome, 'client');
  assert.equal(ws.onmessage, null);
  c.disconnect();
  assert.equal(closed.length, 1, 'idempotent');
});

test('disconnect while connected closes with 1000, detaches handlers and rejects pending requests', async () => {
  reset();
  const c = makeClient();
  await c.connect();
  const ws = lastSocket();
  const pending = c.sendMessage('bye');
  c.disconnect();
  await assert.rejects(pending, (e) => e.code === 'DISCONNECTED');
  assert.deepEqual(ws.closedWith, { code: 1000, reason: 'client disconnect' });
  for (const h of ['onopen', 'onmessage', 'onerror', 'onclose']) assert.equal(ws[h], null);
  assert.equal(c._pending.size, 0);
  assert.equal(c.state, 'disconnected');
});

test('disconnect before the socket opens rejects connect() and drops the late socket', async () => {
  reset();
  FakeChatSocket.behaviors.push(() => {}); // never opens by itself
  const c = makeClient();
  const p = c.connect();
  await tick();
  c.disconnect();
  await assert.rejects(p, (e) => e.code === 'DISCONNECTED');
  const ws = lastSocket();
  assert.equal(ws.onopen, null);
});

test('connect after a terminal close starts a fresh session', async () => {
  reset();
  const c = makeClient();
  await c.connect();
  lastSocket().serverClose(4001);
  assert.equal(c.state, 'disconnected');
  await c.connect();
  assert.equal(c.state, 'connected');
  assert.equal(FakeChatSocket.instances.length, 2);
  assert.equal(c.lastClose, null);
  c.disconnect();
});

test('constructor validates its options', () => {
  assert.throws(() => new LvsChatClient(), /options object/);
  assert.throws(() => new LvsChatClient({ token: chatToken() }), /endpoint/);
  assert.throws(() => new LvsChatClient({ endpoint: ENDPOINT, WebSocketImpl: FakeChatSocket }), /token or options.getAuthToken/);
  assert.throws(() => new LvsChatClient({ endpoint: ENDPOINT, token: 'opaque', WebSocketImpl: FakeChatSocket }), /channelArn/);
  assert.throws(() => new LvsChatClient({ endpoint: ENDPOINT, token: chatToken(), WebSocketImpl: FakeChatSocket, tokenTransport: 'cookie' }), /tokenTransport/);
});
