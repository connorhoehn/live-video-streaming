'use strict';
/**
 * Pinned chat message (src/api/channels/chatPins.js + ChatHub pin methods),
 * end to end: real chat WebSocket server and real chat tokens on the same
 * http server as the routes, two hubs sharing a fake Redis store as two pods.
 *
 *   - PUT pins a message from history; connected clients on every pod get
 *     an EVENT `chat:pinned` frame (IVS SendEvent shape, string attributes)
 *   - a client that connects later gets the pin right after the history
 *   - the pin keeps its own copy of the message, so it survives history
 *     rollover
 *   - one pin per channel: a new pin replaces the old one
 *   - DELETE unpins (EVENT `chat:unpinned`); deleting the pinned message
 *     unpins it with Reason MESSAGE_DELETED
 *   - writes take owner/server credentials or a chat token for this channel
 *     with a moderation capability; a VIEW/SEND-only chat token or another
 *     channel's chat token gets 403
 *   - pin changes are in the moderation log
 *
 * Run: node --test test/api/channels/chat-pins.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { WebSocket } = require('ws');

const ADMIN = 'chat-pin-admin';
const STREAM_KEY = 'sk_chat_pin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;

const { signChat } = require('../../../src/auth/participantTokens');
const ChatHub = require('../../../src/chat/ChatHub');
const chatWsServer = require('../../../src/chat/chatWsServer');
const { readChatLimits } = require('../../../src/chat/chatLimits');
const chatModeration = require('../../../src/api/channels/chatModeration');
const chatPins = require('../../../src/api/channels/chatPins');
const { makeStore, makeMesh } = require('../../helpers/fake-chat-redis');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/chat-pin';
const OTHER = 'arn:aws:ivs:us-east-1:000000000000:channel/chat-pin-other';
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const store = makeStore();
const limits = { ...readChatLimits({}), sendBurst: Infinity };
const hub = new ChatHub({ redisMesh: makeMesh(store), limits });
const peer = new ChatHub({ redisMesh: makeMesh(store), limits });

function makeDeps(chatHub) {
  return {
    channelStore: {
      get: async (arn) => (arn === ARN || arn === OTHER ? { arn } : null),
      resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : null),
    },
    chatHub,
  };
}

// One "pod" = express routes + chat socket on one http server.
async function startPod(chatHub) {
  const deps = makeDeps(chatHub);
  const app = express();
  const r = express.Router();
  r.put('/:arn/chat/pin', chatModeration.requireChatModerator(deps), express.json({ limit: '1kb' }), chatPins.pinMessage(deps));
  r.delete('/:arn/chat/pin', chatModeration.requireChatModerator(deps), chatPins.unpinMessage(deps));
  // index.js mounts GET with the channel's readAuth; not under test here.
  r.get('/:arn/chat/pin', chatPins.getPinnedMessage(deps));
  app.use('/api/channels', r);
  const server = http.createServer(app);
  chatWsServer.attach(server, { chatHub });
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  return { server, deps, port: server.address().port };
}

let podA;
let podB;
const sockets = [];
before(async () => {
  podA = await startPod(hub);
  podB = await startPod(peer);
});
after(async () => {
  for (const ws of sockets) { try { ws.terminate(); } catch (_) {} }
  hub.closeAll();
  peer.closeAll();
  await new Promise((r) => podA.server.close(r));
  await new Promise((r) => podB.server.close(r));
});

async function connect(pod, arn, userId, capabilities = ['SEND_MESSAGE']) {
  const ws = new WebSocket(`ws://127.0.0.1:${pod.port}/api/channels/${enc(arn)}/chat/socket`, {
    headers: { Authorization: `Bearer ${signChat({ arn, userId, capabilities })}` },
  });
  sockets.push(ws);
  ws.received = [];
  ws.on('message', (d) => ws.received.push(JSON.parse(d.toString())));
  ws.on('error', () => {});
  await new Promise((r) => ws.once('open', r));
  await sleep(40); // history + pin replay
  return ws;
}

async function call(pod, method, arn, { token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(`http://127.0.0.1:${pod.port}/api/channels/${enc(arn)}/chat/pin`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* empty */ }
  return { status: res.status, body: json };
}

const events = (ws, name) => ws.received.filter((f) => f.Type === 'EVENT' && f.EventName === name);
const MOD_TOKEN = () => signChat({ arn: ARN, userId: 'mod-1', capabilities: ['DELETE_MESSAGE'] });

async function postMessage(ws, content, attributes) {
  const before = ws.received.length;
  ws.send(JSON.stringify({ Action: 'SEND_MESSAGE', Content: content, Attributes: attributes }));
  for (let i = 0; i < 50; i++) {
    const m = ws.received.slice(before).find((f) => f.Type === 'MESSAGE' && f.Content === content);
    if (m) return m;
    await sleep(10);
  }
  throw new Error(`message ${content} not echoed`);
}

describe('auth', () => {
  it('no credential 401; non-moderator or other-channel chat tokens 403; unknown message 404', async () => {
    assert.equal((await call(podA, 'PUT', ARN, { body: { messageId: 'x' } })).status, 401);
    const viewer = signChat({ arn: ARN, userId: 'v', capabilities: ['SEND_MESSAGE'] });
    assert.equal((await call(podA, 'PUT', ARN, { token: viewer, body: { messageId: 'x' } })).status, 403);
    assert.equal((await call(podA, 'DELETE', ARN, { token: viewer })).status, 403);
    const elsewhere = signChat({ arn: OTHER, userId: 'mod', capabilities: ['DELETE_MESSAGE'] });
    assert.equal((await call(podA, 'PUT', ARN, { token: elsewhere, body: { messageId: 'x' } })).status, 403);
    assert.equal((await call(podA, 'PUT', ARN, { token: MOD_TOKEN(), body: { messageId: 'nope' } })).status, 404);
    assert.equal((await call(podA, 'PUT', ARN, { token: ADMIN, body: {} })).status, 400);
    assert.equal((await call(podA, 'PUT', ARN, { token: ADMIN, body: { messageId: 'x'.repeat(129) } })).status, 400);
  });
});

describe('pin lifecycle', () => {
  let pinned;

  it('pins a message; clients on both pods get EVENT chat:pinned', async () => {
    const author = await connect(podA, ARN, 'alice');
    const remote = await connect(podB, ARN, 'bob');
    pinned = await postMessage(author, 'welcome all', { color: 'blue' });

    const r = await call(podA, 'PUT', ARN, { token: MOD_TOKEN(), body: { messageId: pinned.Id } });
    assert.equal(r.status, 200);
    assert.equal(r.body.pinned.messageId, pinned.Id);
    assert.equal(r.body.pinned.message.Content, 'welcome all');
    assert.deepEqual(r.body.pinned.pinnedBy, { userId: 'mod-1', credential: 'chatToken' });
    await sleep(30);

    for (const ws of [author, remote]) {
      const [ev] = events(ws, 'chat:pinned');
      assert.ok(ev, 'chat:pinned delivered');
      assert.equal(typeof ev.Id, 'string');
      assert.equal(typeof ev.SendTime, 'string');
      assert.deepEqual(Object.keys(ev).sort(), ['Attributes', 'EventName', 'Id', 'SendTime', 'Type']);
      assert.equal(ev.Attributes.MessageId, pinned.Id);
      assert.equal(ev.Attributes.Content, 'welcome all');
      assert.equal(ev.Attributes.SenderUserId, 'alice');
      assert.deepEqual(JSON.parse(ev.Attributes.MessageAttributes), { color: 'blue' });
      for (const v of Object.values(ev.Attributes)) assert.equal(typeof v, 'string', 'IVS event attributes are strings');
    }
    const got = await call(podB, 'GET', ARN);
    assert.equal(got.body.pinned.messageId, pinned.Id);
  });

  it('a client connecting later gets the pin right after the history', async () => {
    const late = await connect(podB, ARN, 'late');
    const last = late.received[late.received.length - 1];
    assert.equal(last.Type, 'EVENT');
    assert.equal(last.EventName, 'chat:pinned');
    assert.equal(last.Attributes.MessageId, pinned.Id);
    assert.ok(late.received.findIndex((f) => f.Type === 'MESSAGE' && f.Id === pinned.Id) < late.received.length - 1,
      'history first, then the pin');
  });

  it('survives the message rolling out of history', async () => {
    await store.kv.delete(hub._arnKey(ARN));
    assert.equal((await call(podA, 'GET', ARN)).body.pinned.message.Content, 'welcome all');
    const late = await connect(podA, ARN, 'later');
    assert.equal(events(late, 'chat:pinned')[0].Attributes.Content, 'welcome all');
  });

  it('a new pin replaces the old one', async () => {
    const author = await connect(podA, ARN, 'carol');
    const second = await postMessage(author, 'second pin');
    const r = await call(podA, 'PUT', ARN, { token: STREAM_KEY, body: { messageId: second.Id } });
    assert.equal(r.status, 200);
    assert.equal((await call(podA, 'GET', ARN)).body.pinned.messageId, second.Id);
    const e = (await hub.listModerationLog(ARN)).entries.find((x) => x.action === 'PIN_MESSAGE');
    assert.deepEqual(e.details, { replacedMessageId: pinned.Id });
    assert.deepEqual(e.actor, { userId: 'server', credential: 'streamKey' });
    pinned = second;
  });

  it('deleting the pinned message unpins it for everyone', async () => {
    const watcher = await connect(podB, ARN, 'watcher');
    const mod = await connect(podA, ARN, 'mod-2', ['DELETE_MESSAGE']);
    mod.send(JSON.stringify({ Action: 'DELETE_MESSAGE', Id: pinned.Id, Reason: 'old news' }));
    await sleep(80);
    assert.ok(watcher.received.find((f) => f.Type === 'MESSAGE_DELETED' && f.Id === pinned.Id));
    const [ev] = events(watcher, 'chat:unpinned');
    assert.ok(ev, 'chat:unpinned delivered across pods');
    assert.deepEqual(ev.Attributes, { MessageId: pinned.Id, Reason: 'MESSAGE_DELETED' });
    assert.equal((await call(podA, 'GET', ARN)).body.pinned, null);
    const late = await connect(podA, ARN, 'after-unpin');
    assert.equal(events(late, 'chat:pinned').length, 0, 'no pin replayed');
    const actions = (await hub.listModerationLog(ARN)).entries.slice(0, 2).map((e) => [e.action, e.actor.userId]);
    assert.deepEqual(actions, [['UNPIN_MESSAGE', 'mod-2'], ['DELETE_MESSAGE', 'mod-2']]);
  });

  it('DELETE unpins (EVENT chat:unpinned); unpinning nothing is a quiet 204', async () => {
    const author = await connect(podA, ARN, 'dave');
    const m = await postMessage(author, 'pin then unpin');
    assert.equal((await call(podA, 'PUT', ARN, { token: ADMIN, body: { messageId: m.Id } })).status, 200);
    await sleep(20);
    assert.equal((await call(podB, 'DELETE', ARN, { token: MOD_TOKEN() })).status, 204);
    await sleep(30);
    const [ev] = events(author, 'chat:unpinned');
    assert.deepEqual(ev.Attributes, { MessageId: m.Id, Reason: 'UNPINNED' });
    assert.equal((await call(podB, 'DELETE', ARN, { token: MOD_TOKEN() })).status, 204);
    await sleep(30);
    assert.equal(events(author, 'chat:unpinned').length, 1, 'no second event');
    const e = (await hub.listModerationLog(ARN)).entries[0];
    assert.equal(e.action, 'UNPIN_MESSAGE');
    assert.deepEqual(e.actor, { userId: 'mod-1', credential: 'chatToken' });
  });
});

describe('store availability', () => {
  it('pinning without any Redis is 503 (there is no history to pin from)', async () => {
    const solo = new ChatHub({ limits });
    const pod = await startPod(solo);
    try {
      const r = await call(pod, 'PUT', ARN, { token: ADMIN, body: { messageId: 'm' } });
      assert.equal(r.status, 503);
      assert.deepEqual((await call(pod, 'GET', ARN)).body, { arn: ARN, pinned: null });
    } finally {
      solo.closeAll();
      await new Promise((r) => pod.server.close(r));
    }
  });
});
