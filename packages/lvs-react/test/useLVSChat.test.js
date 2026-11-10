/**
 * useLVSChat's state and lifecycle, without a React renderer: the hook is
 * a binding over reduceChatState (pure) and createChatSession (an external
 * store with reference-counted start/stop). These tests drive both
 * directly, including the StrictMode mount → unmount → mount sequence, and
 * run the session over the real LvsChatClient with an in-memory socket.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { LvsChatClient } from '@connorhoehn/lvs-client';

import {
  useLVSChat,
  createChatSession,
  reduceChatState,
  EMPTY_CHAT_STATE,
  TOKEN_RECOVERABLE_OUTCOMES,
} from '../src/index.js';

const ARN = 'arn:aws:ivs:us-east-1:123:channel/chat';
const settle = () => new Promise((r) => setImmediate(r));

function msg(id, content = id) {
  return { id, requestId: null, content, attributes: {}, sendTime: 't', sender: { userId: 'bob', attributes: {} } };
}

// ── reduceChatState ───────────────────────────────────────────────────

test('messages are appended once, capped oldest-first, and removed on delete', () => {
  let s = EMPTY_CHAT_STATE;
  for (const id of ['a', 'b', 'c', 'b']) s = reduceChatState(s, { type: 'message', message: msg(id) }, { maxMessages: 2 });
  assert.deepEqual(s.messages.map((m) => m.id), ['b', 'c']);
  const same = reduceChatState(s, { type: 'deleted', id: 'zzz' });
  assert.equal(same, s, 'deleting an unknown id keeps the same object');
  s = reduceChatState(s, { type: 'deleted', id: 'b' });
  assert.deepEqual(s.messages.map((m) => m.id), ['c']);
});

test('pin, unpin (matching id only), slow mode, errors with cooldown, close and reset', () => {
  let s = reduceChatState(EMPTY_CHAT_STATE, { type: 'pinned', pin: { messageId: 'm1', message: msg('m1') } });
  assert.equal(s.pinnedMessage.messageId, 'm1');
  assert.equal(reduceChatState(s, { type: 'unpinned', messageId: 'm2' }), s);
  s = reduceChatState(s, { type: 'unpinned', messageId: 'm1' });
  assert.equal(s.pinnedMessage, null);

  s = reduceChatState(s, { type: 'slowMode', slowMode: { intervalSeconds: 10, cooldownUntil: null, exempt: false } });
  assert.equal(s.slowMode.intervalSeconds, 10);

  const slow = Object.assign(new Error('slow'), { code: 'SLOW_MODE', retryAfterMs: 4000 });
  s = reduceChatState(s, { type: 'error', error: slow, now: 1000 });
  assert.equal(s.error, slow);
  assert.equal(s.cooldownUntil, 5000);
  s = reduceChatState(s, { type: 'clearError' });
  assert.equal(s.error, null);
  assert.equal(s.cooldownUntil, 5000, 'clearing the error keeps the wait');

  s = reduceChatState(s, { type: 'connected', userId: 'alice', isModerator: true });
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.userId, 'alice');
  const info = { outcome: 'banned', code: 4003, reason: 'banned', willReconnect: false };
  const banned = Object.assign(new Error('banned'), { code: 'BANNED' });
  s = reduceChatState(s, { type: 'closed', info, error: banned });
  assert.equal(s.connectionState, 'disconnected');
  assert.equal(s.closeInfo, info);
  assert.equal(s.error, banned);
  assert.equal(reduceChatState(s, { type: 'reset' }), EMPTY_CHAT_STATE);
  assert.ok(TOKEN_RECOVERABLE_OUTCOMES.includes('token_expired'));
  assert.ok(!TOKEN_RECOVERABLE_OUTCOMES.includes('banned'));
});

// ── createChatSession with a scripted client ──────────────────────────

class ScriptedClient {
  constructor(config) {
    this.config = config;
    this.handlers = new Map();
    this.connects = 0;
    this.disconnects = 0;
    this.userId = 'alice';
    this.isModerator = false;
    this.pinnedMessage = null;
    this.slowMode = { intervalSeconds: null, cooldownUntil: null, exempt: false };
    this.sendImpl = async (content) => msg('sent', content);
    ScriptedClient.instances.push(this);
  }
  on(ev, h) { if (!this.handlers.has(ev)) this.handlers.set(ev, new Set()); this.handlers.get(ev).add(h); return this; }
  off(ev, h) { const s = this.handlers.get(ev); if (s) s.delete(h); return this; }
  listenerTotal() { let n = 0; for (const s of this.handlers.values()) n += s.size; return n; }
  emit(ev, v) { for (const h of [...(this.handlers.get(ev) || [])]) h(v); }
  async connect() { this.connects++; this.emit('stateChanged', 'connecting'); }
  disconnect() { this.disconnects++; this.emit('closed', { outcome: 'client', code: 1000, reason: '', willReconnect: false }); }
  sendMessage(content, options) { return this.sendImpl(content, options); }
  deleteMessage(id) { return Promise.resolve({ id, reason: '', deleteTime: 't' }); }
  disconnectUser(userId) { return Promise.resolve({ userId, reason: '', disconnectTime: 't', self: false }); }
}
ScriptedClient.instances = [];

function scriptedSession(opts = {}) {
  ScriptedClient.instances = [];
  return createChatSession({ createClient: (config) => new ScriptedClient(config), ...opts });
}

test('StrictMode mount → unmount → mount opens one client and keeps it', async () => {
  const session = scriptedSession();
  const release1 = session.start('k', { endpoint: 'http://x' });
  release1();
  const release2 = session.start('k', { endpoint: 'http://x' });
  await settle();
  assert.equal(ScriptedClient.instances.length, 1);
  assert.equal(ScriptedClient.instances[0].connects, 1);
  assert.equal(ScriptedClient.instances[0].disconnects, 0);
  release2();
  await settle();
  assert.equal(ScriptedClient.instances[0].disconnects, 1, 'the real unmount closes it');
  assert.equal(ScriptedClient.instances[0].listenerTotal(), 0, 'no client listeners left behind');
  assert.equal(session.client, null);
});

test('a release that is called twice counts once', async () => {
  const session = scriptedSession();
  const r1 = session.start('k', {});
  const r2 = session.start('k', {});
  r1();
  r1();
  await settle();
  assert.equal(ScriptedClient.instances[0].disconnects, 0, 'the second holder still has it');
  r2();
  await settle();
  assert.equal(ScriptedClient.instances[0].disconnects, 1);
});

test('a new key (other channel or user) replaces the client and resets the state', async () => {
  const session = scriptedSession();
  const r1 = session.start('chan-a', { channelArn: 'a' });
  await settle();
  ScriptedClient.instances[0].emit('message', msg('m1'));
  assert.equal(session.getSnapshot().messages.length, 1);
  r1();
  const r2 = session.start('chan-b', { channelArn: 'b' });
  await settle();
  assert.equal(ScriptedClient.instances.length, 2);
  assert.equal(ScriptedClient.instances[0].disconnects, 1);
  assert.equal(ScriptedClient.instances[1].config.channelArn, 'b');
  assert.deepEqual(session.getSnapshot().messages, []);
  r2();
  await settle();
});

test('client events reach the snapshot and notify subscribers', async () => {
  const session = scriptedSession({ now: () => 0 });
  let notified = 0;
  const unsub = session.subscribe(() => { notified++; });
  const release = session.start('k', {});
  await settle();
  const c = ScriptedClient.instances[0];
  c.emit('stateChanged', 'connected');
  c.emit('connected', { reconnected: false });
  c.emit('message', msg('m1'));
  c.emit('pinned', { messageId: 'm1', message: msg('m1') });
  c.emit('messageDeleted', { id: 'm1' });
  c.emit('unpinned', { messageId: 'm1', reason: 'MESSAGE_DELETED' });
  c.emit('slowModeChanged', { intervalSeconds: null, cooldownUntil: 99, exempt: false });
  c.emit('serverError', Object.assign(new Error('limit'), { code: 'CONNECTION_LIMIT' }));
  c.emit('closed', { outcome: 'replaced', code: 4029, reason: 'too many connections', willReconnect: false });
  const s = session.getSnapshot();
  assert.equal(s.connectionState, 'disconnected');
  assert.deepEqual(s.messages, []);
  assert.equal(s.pinnedMessage, null);
  assert.equal(s.slowMode.cooldownUntil, 99);
  assert.equal(s.closeInfo.outcome, 'replaced');
  assert.equal(s.error.code, 'CONNECTION_REPLACED');
  assert.ok(notified >= 9);
  unsub();
  release();
  await settle();
});

test('send failures set error and still reject; send without a client is NOT_CONNECTED', async () => {
  const session = scriptedSession({ now: () => 1000 });
  await assert.rejects(session.sendMessage('x'), (e) => e.code === 'NOT_CONNECTED');
  const release = session.start('k', {});
  await settle();
  const c = ScriptedClient.instances[0];
  assert.equal((await session.sendMessage('hi')).content, 'hi');
  c.sendImpl = async () => { throw Object.assign(new Error('rate'), { code: 'RATE_LIMITED', retryAfterMs: 500 }); };
  await assert.rejects(session.sendMessage('again'), (e) => e.code === 'RATE_LIMITED');
  assert.equal(session.getSnapshot().error.code, 'RATE_LIMITED');
  assert.equal(session.getSnapshot().cooldownUntil, 1500);
  session.clearError();
  assert.equal(session.getSnapshot().error, null);
  assert.equal((await session.deleteMessage('m1')).id, 'm1');
  assert.equal((await session.disconnectUser('bob')).userId, 'bob');
  release();
  await settle();
});

test('a token change reconnects only after a close a token can fix', async () => {
  const session = scriptedSession();
  const release = session.start('k', {});
  await settle();
  const c = ScriptedClient.instances[0];
  assert.equal(c.connects, 1);
  c.emit('closed', { outcome: 'banned', code: 4003, reason: '', willReconnect: false });
  session.tokenChanged();
  assert.equal(c.connects, 1, 'a ban is not fixed by a token');
  c.emit('closed', { outcome: 'token_expired', code: null, reason: '', willReconnect: false });
  session.tokenChanged();
  assert.equal(c.connects, 2);
  release();
  await settle();
});

test('a failing client constructor becomes the error, not a throw', async () => {
  const session = createChatSession({ createClient: () => { throw new Error('no WebSocket'); } });
  const release = session.start('k', {});
  await settle();
  assert.equal(session.getSnapshot().error.message, 'no WebSocket');
  release();
});

// ── createChatSession over the real LvsChatClient ─────────────────────

function chatToken(sub = 'alice') {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256' })}.${b64({ arn: ARN, sub, aud: 'chat', capabilities: ['VIEW_MESSAGES', 'SEND_MESSAGE'], exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
}

class FakeChatSocket {
  constructor(url, opts) {
    this.url = url;
    this.opts = opts;
    this.readyState = 0;
    this.closed = false;
    FakeChatSocket.instances.push(this);
    queueMicrotask(() => { if (this.closed) return; this.readyState = 1; if (this.onopen) this.onopen({}); });
  }
  send(data) {
    const f = JSON.parse(data);
    queueMicrotask(() => this.deliver({
      Type: 'MESSAGE', Id: `id-${f.Content}`, RequestId: f.RequestId, Sender: { UserId: 'alice', Attributes: {} },
      Content: f.Content, Attributes: f.Attributes || {}, SendTime: 't',
    }));
  }
  close() { this.closed = true; this.readyState = 3; }
  deliver(o) { if (this.onmessage) this.onmessage({ data: JSON.stringify(o) }); }
}
FakeChatSocket.instances = [];

test('over the real LvsChatClient: StrictMode opens one socket, messages flow, unmount closes it', async () => {
  FakeChatSocket.instances = [];
  const session = createChatSession();
  const config = {
    endpoint: 'http://lvs.test',
    getAuthToken: async () => chatToken(),
    channelArn: ARN,
    WebSocketImpl: FakeChatSocket,
  };
  const r1 = session.start('k', config);
  r1();
  const r2 = session.start('k', config);
  await settle();
  await settle();
  assert.equal(FakeChatSocket.instances.length, 1, 'exactly one socket');
  assert.equal(session.getSnapshot().connectionState, 'connected');
  assert.equal(session.getSnapshot().userId, 'alice');
  const sent = await session.sendMessage('hello', { attributes: { a: '1' } });
  assert.equal(sent.id, 'id-hello');
  FakeChatSocket.instances[0].deliver({ Type: 'MESSAGE', Id: 'id-hello', Sender: { UserId: 'alice' }, Content: 'hello' });
  assert.deepEqual(session.getSnapshot().messages.map((m) => m.content), ['hello'], 'the echo and its replay are one entry');
  const client = session.client;
  r2();
  await settle();
  assert.equal(FakeChatSocket.instances[0].closed, true);
  assert.equal(client.state, 'disconnected');
  assert.equal(client._reconnectTimer, null);
  assert.equal(FakeChatSocket.instances[0].onmessage, null);
  assert.equal(client.listenerCount('message'), 0);
});

test('over the real LvsChatClient: the token goes in the subprotocol, and a pod drain is a reconnect, not an error', async () => {
  FakeChatSocket.instances = [];
  const session = createChatSession();
  const tok = chatToken();
  const release = session.start('k', {
    endpoint: 'http://lvs.test',
    getAuthToken: async () => tok,
    channelArn: ARN,
    WebSocketImpl: FakeChatSocket,
    random: () => 0,
  });
  await settle();
  await settle();
  const first = FakeChatSocket.instances[0];
  assert.deepEqual(first.opts, ['lvs.chat.v1', `lvs.bearer.${tok}`]);
  assert.ok(!first.url.includes('token'));
  const states = [];
  session.subscribe(() => states.push(session.getSnapshot().connectionState));
  first.deliver({ Type: 'EVENT', Id: 'g', EventName: 'server:going-away', Attributes: { Reason: 'draining', Reconnect: 'true', RetryAfterMs: '0' }, SendTime: 't' });
  await new Promise((r) => setTimeout(r, 30));
  await settle();
  assert.equal(FakeChatSocket.instances.length, 2, 'moved to a new socket');
  assert.equal(session.getSnapshot().connectionState, 'connected');
  assert.ok(states.includes('reconnecting'));
  assert.equal(session.getSnapshot().error, null);
  assert.equal(session.getSnapshot().closeInfo, null);
  release();
  await settle();
});

test('useLVSChat is exported as a hook function', () => {
  assert.equal(typeof useLVSChat, 'function');
  assert.ok(LvsChatClient);
});
