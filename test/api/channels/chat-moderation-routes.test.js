'use strict';
/**
 * HTTP chat moderation routes (src/api/channels/chatModeration.js), mounted
 * on a small express app exactly as index.js mounts them (minus the rate
 * limiter, which index.js supplies):
 *
 *   DELETE /:arn/chat/messages/:messageId         (IVS DeleteMessage)
 *   POST   /:arn/chat/users/:userId/disconnect    (IVS DisconnectUser)
 *   PUT/DELETE/GET /:arn/chat/message-review-handler
 *   GET    /:arn/chat/moderation-log
 *
 *   - server or owner credentials only: admin token, service token, the
 *     channel's stream key; a chat token (even a moderator's), a guest
 *     publisher JWT and another channel's stream key get 403; none → 401;
 *     an unknown channel → 404
 *   - delete / disconnect behave like the WS actions, across pods: history
 *     purged, MESSAGE_DELETED / USER_DISCONNECTED on every pod, sockets
 *     closed with 4001
 *   - ids and reason length are validated with the chat limits (400)
 *   - every change lands in the moderation log with the caller's credential
 *
 * Run: node --test test/api/channels/chat-moderation-routes.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'chat-mod-admin';
const SERVICE = 'chat-mod-service';
const STREAM_KEY = 'sk_chat_mod';
const OTHER_KEY = 'sk_chat_mod_other';
process.env.ADMIN_TOKEN = ADMIN;
process.env.LVS_SERVICE_TOKEN = SERVICE;
delete process.env.OPS_TOKEN;

const { sign, signChat } = require('../../../src/auth/participantTokens');
const ChatHub = require('../../../src/chat/ChatHub');
const { readChatLimits } = require('../../../src/chat/chatLimits');
const { reviewHandlerKey } = require('../../../src/chat/messageReview');
const chatModeration = require('../../../src/api/channels/chatModeration');
const { makeStore, makeMesh } = require('../../helpers/fake-chat-redis');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/chat-mod';
const OTHER = 'arn:aws:ivs:us-east-1:000000000000:channel/chat-mod-other';
const MISSING = 'arn:aws:ivs:us-east-1:000000000000:channel/chat-mod-missing';
const enc = encodeURIComponent;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const REVIEW = {
  lookup: async (host) => [{ address: host === 'vpc.example.com' ? '10.0.0.9' : '93.184.216.34', family: 4 }],
  getSecret: () => 'x',
};
const store = makeStore();
const hub = new ChatHub({ redisMesh: makeMesh(store), limits: { ...readChatLimits({}), sendBurst: Infinity }, review: REVIEW });
const peer = new ChatHub({ redisMesh: makeMesh(store), limits: { ...readChatLimits({}), sendBurst: Infinity }, review: REVIEW });

const deps = {
  channelStore: {
    get: async (arn) => (arn === ARN || arn === OTHER ? { arn } : null),
    resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : key === OTHER_KEY ? { arn: OTHER } : null),
  },
  chatHub: hub,
};

let server;
let base;
before(async () => {
  const app = express();
  const r = express.Router();
  // Same shape as the index.js mount lines.
  r.delete('/:arn/chat/messages/:messageId', chatModeration.requireChannelOwner(deps),
    express.json({ limit: '2kb' }), chatModeration.deleteMessage(deps));
  r.post('/:arn/chat/users/:userId/disconnect', chatModeration.requireChannelOwner(deps),
    express.json({ limit: '2kb' }), chatModeration.disconnectUser(deps));
  r.put('/:arn/chat/message-review-handler', chatModeration.requireChannelOwner(deps),
    express.json({ limit: '4kb' }), chatModeration.setReviewHandler(deps));
  r.delete('/:arn/chat/message-review-handler', chatModeration.requireChannelOwner(deps),
    chatModeration.clearReviewHandler(deps));
  r.get('/:arn/chat/message-review-handler', chatModeration.requireChannelOwner(deps),
    chatModeration.getReviewHandler(deps));
  r.get('/:arn/chat/moderation-log', chatModeration.requireChannelOwner(deps),
    chatModeration.getModerationLog(deps));
  app.use('/api/channels', r);
  await new Promise((res) => { server = app.listen(0, '127.0.0.1', res); });
  base = `http://127.0.0.1:${server.address().port}/api/channels`;
});
after(async () => {
  hub.closeAll();
  peer.closeAll();
  await new Promise((r) => server.close(r));
});

async function call(method, p, { token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* empty */ }
  return { status: res.status, body: json };
}

function fakeWs() {
  return {
    readyState: 1, sent: [], closedWith: null,
    send(d) { this.sent.push(JSON.parse(d)); },
    close(code) { this.readyState = 3; this.closedWith = code; },
  };
}

const delPath = (arn, id) => `/${enc(arn)}/chat/messages/${enc(id)}`;
const discPath = (arn, user) => `/${enc(arn)}/chat/users/${enc(user)}/disconnect`;
const reviewPath = (arn) => `/${enc(arn)}/chat/message-review-handler`;
const logPath = (arn, q = '') => `/${enc(arn)}/chat/moderation-log${q}`;

describe('auth', () => {
  it('no credential is 401 on every route', async () => {
    assert.equal((await call('DELETE', delPath(ARN, 'm'))).status, 401);
    assert.equal((await call('POST', discPath(ARN, 'u'))).status, 401);
    assert.equal((await call('PUT', reviewPath(ARN), { body: { uri: 'https://r.example.com/' } })).status, 401);
    assert.equal((await call('DELETE', reviewPath(ARN))).status, 401);
    assert.equal((await call('GET', reviewPath(ARN))).status, 401);
    assert.equal((await call('GET', logPath(ARN))).status, 401);
    assert.equal((await call('GET', logPath(ARN), { token: 'not-a-credential' })).status, 401);
  });

  it('chat tokens (even a moderator), guest publisher JWTs and other channels\' keys are 403', async () => {
    const tokens = [
      signChat({ arn: ARN, userId: 'mod', capabilities: ['DELETE_MESSAGE', 'DISCONNECT_USER'] }),
      sign({ arn: ARN, role: 'publisher', participantId: 'guest' }),
      OTHER_KEY,
    ];
    for (const token of tokens) {
      assert.equal((await call('DELETE', delPath(ARN, 'm'), { token })).status, 403);
      assert.equal((await call('POST', discPath(ARN, 'u'), { token })).status, 403);
      assert.equal((await call('PUT', reviewPath(ARN), { token, body: { uri: 'https://r.example.com/' } })).status, 403);
      assert.equal((await call('GET', logPath(ARN), { token })).status, 403);
    }
    assert.equal(store.kv.has(reviewHandlerKey(ARN)), false, 'refused calls change nothing');
  });

  it('admin, service and stream key are accepted; an unknown channel is 404', async () => {
    for (const token of [ADMIN, SERVICE, STREAM_KEY]) {
      assert.equal((await call('GET', reviewPath(ARN), { token })).status, 200, token);
    }
    assert.equal((await call('DELETE', delPath(MISSING, 'm'), { token: ADMIN })).status, 404);
  });
});

describe('DeleteMessage', () => {
  it('deletes for every pod, purges history and logs the caller', async () => {
    const here = fakeWs();
    const there = fakeWs();
    await hub.subscribe(ARN, here, { userId: 'v1' });
    await peer.subscribe(ARN, there, { userId: 'v2' });
    await sleep(10);
    const sent = await peer.sendMessage({ arn: ARN, userInfo: { userId: 'alice' }, content: 'oops' });
    assert.equal((await hub.getHistory(ARN)).some((m) => m.Id === sent.id), true);

    const r = await call('DELETE', delPath(ARN, sent.id), { token: STREAM_KEY, body: { reason: 'off topic' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { arn: ARN, messageId: sent.id });
    await sleep(20);
    for (const ws of [here, there]) {
      const d = ws.sent.find((f) => f.Type === 'MESSAGE_DELETED');
      assert.ok(d, 'MESSAGE_DELETED on both pods');
      assert.equal(d.Id, sent.id);
      assert.equal(d.Reason, 'off topic');
    }
    assert.equal((await hub.getHistory(ARN)).some((m) => m.Id === sent.id), false, 'history purged');

    const { entries } = await hub.listModerationLog(ARN);
    const e = entries.find((x) => x.action === 'DELETE_MESSAGE' && x.target.messageId === sent.id);
    assert.deepEqual(e.actor, { userId: 'server', credential: 'streamKey' });
    assert.equal(e.reason, 'off topic');
    hub.unsubscribe(ARN, here);
    peer.unsubscribe(ARN, there);
  });

  it('takes the reason from the query string too', async () => {
    const r = await call('DELETE', `${delPath(ARN, 'q-1')}?reason=spam`, { token: ADMIN });
    assert.equal(r.status, 200);
    const { entries } = await hub.listModerationLog(ARN);
    assert.equal(entries.find((x) => x.target.messageId === 'q-1').reason, 'spam');
  });

  it('validates the id and reason length (400)', async () => {
    assert.equal((await call('DELETE', delPath(ARN, 'x'.repeat(129)), { token: ADMIN })).status, 400);
    assert.equal((await call('DELETE', delPath(ARN, 'm'), { token: ADMIN, body: { reason: 'r'.repeat(257) } })).status, 400);
    assert.equal((await call('DELETE', delPath(ARN, 'm'), { token: ADMIN, body: { reason: 42 } })).status, 400);
  });
});

describe('DisconnectUser', () => {
  it("closes the user's sockets on every pod with 4001 and logs it", async () => {
    const a = fakeWs();
    const b = fakeWs();
    const watcher = fakeWs();
    await hub.subscribe(ARN, a, { userId: 'bob' });
    await peer.subscribe(ARN, b, { userId: 'bob' });
    await peer.subscribe(ARN, watcher, { userId: 'carol' });
    await sleep(10);
    const r = await call('POST', discPath(ARN, 'bob'), { token: SERVICE, body: { reason: 'spam' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { arn: ARN, userId: 'bob' });
    await sleep(20);
    assert.equal(a.closedWith, 4001);
    assert.equal(b.closedWith, 4001, 'closed on the other pod too');
    assert.equal(watcher.closedWith, null);
    const ud = watcher.sent.find((f) => f.Type === 'USER_DISCONNECTED');
    assert.equal(ud.UserId, 'bob');
    assert.equal(ud.Reason, 'spam');
    const e = (await hub.listModerationLog(ARN)).entries.find((x) => x.action === 'DISCONNECT_USER');
    assert.deepEqual(e.actor, { userId: 'server', credential: 'service' });
    assert.deepEqual(e.target, { userId: 'bob' });
    peer.unsubscribe(ARN, watcher);
  });

  it('validates the user id and reason (400)', async () => {
    assert.equal((await call('POST', discPath(ARN, 'u'.repeat(129)), { token: ADMIN })).status, 400);
    assert.equal((await call('POST', discPath(ARN, 'bob'), { token: ADMIN, body: { reason: 'r'.repeat(257) } })).status, 400);
  });
});

describe('message review handler routes', () => {
  it('PUT stores it for every pod, GET reads it, DELETE clears it; each change is logged', async () => {
    const put = await call('PUT', reviewPath(ARN), {
      token: STREAM_KEY, body: { uri: 'https://review.example.com/hook', fallbackResult: 'DENY', timeoutMs: 500 },
    });
    assert.equal(put.status, 200);
    const cfg = { uri: 'https://review.example.com/hook', fallbackResult: 'DENY', timeoutMs: 500 };
    assert.deepEqual(put.body, { arn: ARN, messageReviewHandler: cfg });
    assert.deepEqual(await peer.getReviewHandler(ARN), cfg, 'the other pod sees it');
    assert.deepEqual((await call('GET', reviewPath(ARN), { token: ADMIN })).body, { arn: ARN, messageReviewHandler: cfg });

    assert.equal((await call('DELETE', reviewPath(ARN), { token: ADMIN })).status, 204);
    assert.deepEqual((await call('GET', reviewPath(ARN), { token: ADMIN })).body, { arn: ARN, messageReviewHandler: null });
    assert.equal(await peer.getReviewHandler(ARN), null);

    const actions = (await hub.listModerationLog(ARN)).entries.map((e) => [e.action, e.actor.credential]);
    assert.deepEqual(actions.slice(0, 2), [['CLEAR_REVIEW_HANDLER', 'admin'], ['SET_REVIEW_HANDLER', 'streamKey']]);
  });

  it('refuses an internal uri, a bad fallback and an out-of-range timeout (400)', async () => {
    for (const body of [
      { uri: 'http://169.254.169.254/latest/meta-data' },
      { uri: 'https://vpc.example.com/hook' },
      { uri: 'https://review.example.com/hook', fallbackResult: 'maybe' },
      { uri: 'https://review.example.com/hook', timeoutMs: 60_000 },
    ]) {
      const r = await call('PUT', reviewPath(ARN), { token: ADMIN, body });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
    assert.equal(store.kv.has(reviewHandlerKey(ARN)), false);
  });

  it('a disconnected chat store is 503', async () => {
    deps.chatHub = new ChatHub({ redisMesh: { connected: false, client: null }, review: REVIEW });
    try {
      const r = await call('PUT', reviewPath(ARN), { token: ADMIN, body: { uri: 'https://review.example.com/hook' } });
      assert.equal(r.status, 503);
      assert.equal((await call('GET', logPath(ARN), { token: ADMIN })).status, 503);
    } finally {
      deps.chatHub.closeAll();
      deps.chatHub = hub;
    }
  });
});

describe('moderation log route', () => {
  it('pages with maxResults / nextToken, newest first', async () => {
    const arn = OTHER;
    for (let i = 1; i <= 5; i++) {
      assert.equal((await call('POST', discPath(arn, `u${i}`), { token: OTHER_KEY })).status, 200);
    }
    const p1 = await call('GET', logPath(arn, '?maxResults=2'), { token: OTHER_KEY });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.arn, arn);
    assert.deepEqual(p1.body.entries.map((e) => e.target.userId), ['u5', 'u4']);
    const p2 = await call('GET', logPath(arn, `?maxResults=2&nextToken=${p1.body.nextToken}`), { token: ADMIN });
    assert.deepEqual(p2.body.entries.map((e) => e.target.userId), ['u3', 'u2']);
    const p3 = await call('GET', logPath(arn, `?maxResults=2&nextToken=${p2.body.nextToken}`), { token: ADMIN });
    assert.deepEqual(p3.body.entries.map((e) => e.target.userId), ['u1']);
    assert.equal(p3.body.nextToken, undefined);
    assert.equal((await call('GET', logPath(arn, '?maxResults=500'), { token: ADMIN })).status, 400);
    assert.equal((await call('GET', logPath(arn, '?nextToken=%21%21'), { token: ADMIN })).status, 400);
  });
});
