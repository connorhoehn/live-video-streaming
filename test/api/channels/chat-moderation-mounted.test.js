'use strict';
/**
 * The chat moderation and pin routes as mounted by the real channels router
 * (src/api/channels/index.js through src/handlers/api/index.js), one route
 * of each family:
 *
 *   DELETE /:arn/chat/messages/:messageId        (IVS DeleteMessage)
 *   POST   /:arn/chat/users/:userId/disconnect   (IVS DisconnectUser)
 *   PUT/GET/DELETE /:arn/chat/message-review-handler
 *   GET    /:arn/chat/moderation-log
 *   PUT/DELETE/GET /:arn/chat/pin
 *
 *   - auth: no credential 401; a stage token or a chat token without a
 *     moderation capability 403 on owner routes; a moderator chat token may
 *     pin but not delete; reading the pin takes any channel credential
 *   - happy path through the mounted stack (body parser included)
 *   - writes draw on the chat.ban rate-limit budget; reads do not
 *
 * The handlers themselves are covered in chat-moderation-routes.test.js and
 * chat-pins.test.js; this file proves the mount.
 *
 * Run: node --test test/api/channels/chat-moderation-mounted.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'chat-mounted-admin';
const STREAM_KEY = 'sk_chat_mounted';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
delete process.env.RATE_LIMIT_PROFILE;
delete process.env.RATE_LIMIT_TRUSTED_HOPS;
delete process.env.RATE_LIMIT_TRUSTED_PROXIES;

const { sign, signChat } = require('../../../src/auth/participantTokens');
const ChatHub = require('../../../src/chat/ChatHub');
const { readChatLimits } = require('../../../src/chat/chatLimits');
const { production } = require('../../../src/middleware/rateLimitProfiles/profiles');
const { makeStore, makeMesh } = require('../../helpers/fake-chat-redis');
const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/chat-mounted';
const enc = encodeURIComponent;
const p = (rest) => `/api/channels/${enc(ARN)}/chat/${rest}`;

const REVIEW = {
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  getSecret: () => 'x',
};
const hub = new ChatHub({
  redisMesh: makeMesh(makeStore()),
  limits: { ...readChatLimits({}), sendBurst: Infinity },
  review: REVIEW,
});

const deps = {
  channelStore: {
    get: async (arn) => (arn === ARN ? { arn } : null),
    resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : null),
  },
  roomManager: { getRoom: () => null },
  transportManager: { transports: new Map(), getProducer: () => null },
  chatHub: hub,
  metricsManager: {},
};

let server;
let base;
before(async () => {
  const app = express();
  app.use('/api', apiRouter(deps));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  hub.closeAll();
  await new Promise((r) => server.close(r));
});

async function call(method, path, { token, body } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(base + path, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) { /* empty */ }
  return { status: res.status, body: json, retryAfter: res.headers.get('retry-after') };
}

async function send(content) {
  const { id } = await hub.sendMessage({ arn: ARN, userInfo: { userId: 'alice' }, content });
  return id;
}

const viewerJwt = () => sign({ arn: ARN, role: 'subscriber', participantId: 'viewer-1' });
const plainChat = () => signChat({ arn: ARN, userId: 'bob', capabilities: ['SEND_MESSAGE'] });
const modChat = () => signChat({ arn: ARN, userId: 'mod-1', capabilities: ['DELETE_MESSAGE'] });

describe('auth through the mounted router', () => {
  it('no credential is 401 on every family', async () => {
    assert.equal((await call('DELETE', p('messages/abc'))).status, 401);
    assert.equal((await call('POST', p('users/bob/disconnect'))).status, 401);
    assert.equal((await call('PUT', p('message-review-handler'), { body: { uri: 'https://review.example.com/x' } })).status, 401);
    assert.equal((await call('GET', p('moderation-log'))).status, 401);
    assert.equal((await call('PUT', p('pin'), { body: { messageId: 'abc' } })).status, 401);
    assert.equal((await call('GET', p('pin'))).status, 401);
  });

  it('owner routes refuse stage and chat tokens, even a moderator chat token', async () => {
    for (const token of [viewerJwt(), plainChat(), modChat()]) {
      assert.equal((await call('DELETE', p('messages/abc'), { token })).status, 403);
      assert.equal((await call('GET', p('moderation-log'), { token })).status, 403);
      assert.equal((await call('GET', p('message-review-handler'), { token })).status, 403);
    }
  });

  it('pin writes refuse a chat token without a moderation capability', async () => {
    assert.equal((await call('PUT', p('pin'), { token: plainChat(), body: { messageId: 'abc' } })).status, 403);
    assert.equal((await call('DELETE', p('pin'), { token: viewerJwt() })).status, 403);
  });
});

describe('happy paths', () => {
  it('DeleteMessage with the stream key removes the message and logs it', async () => {
    const id = await send('to be deleted');
    const r = await call('DELETE', p(`messages/${id}`), { token: STREAM_KEY, body: { reason: 'spam' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { arn: ARN, messageId: id });
    assert.ok(!(await hub.getHistory(ARN)).some((m) => m.Id === id));
    const logPage = await call('GET', p('moderation-log'), { token: ADMIN });
    assert.equal(logPage.status, 200);
    const entry = logPage.body.entries.find((e) => e.action === 'DELETE_MESSAGE');
    assert.deepEqual(entry.actor, { userId: 'server', credential: 'streamKey' });
    assert.deepEqual(entry.target, { messageId: id });
  });

  it('DisconnectUser with the admin token answers 200', async () => {
    const r = await call('POST', p('users/bob/disconnect'), { token: ADMIN, body: { reason: 'cool off' } });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { arn: ARN, userId: 'bob' });
  });

  it('the review handler is set, read and cleared', async () => {
    const put = await call('PUT', p('message-review-handler'), {
      token: STREAM_KEY, body: { uri: 'https://review.example.com/hook', fallbackResult: 'DENY' },
    });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.messageReviewHandler.uri, 'https://review.example.com/hook');
    const get = await call('GET', p('message-review-handler'), { token: ADMIN });
    assert.equal(get.body.messageReviewHandler.fallbackResult, 'DENY');
    assert.equal((await call('DELETE', p('message-review-handler'), { token: ADMIN })).status, 204);
    assert.equal((await call('GET', p('message-review-handler'), { token: ADMIN })).body.messageReviewHandler, null);
  });

  it('a moderator chat token pins; any channel credential reads the pin; the stream key unpins', async () => {
    const id = await send('pin me');
    const put = await call('PUT', p('pin'), { token: modChat(), body: { messageId: id } });
    assert.equal(put.status, 200, JSON.stringify(put.body));
    assert.equal(put.body.pinned.messageId, id);
    assert.deepEqual(put.body.pinned.pinnedBy, { userId: 'mod-1', credential: 'chatToken' });
    const read = await call('GET', p('pin'), { token: viewerJwt() });
    assert.equal(read.status, 200);
    assert.equal(read.body.pinned.messageId, id);
    assert.equal((await call('DELETE', p('pin'), { token: STREAM_KEY })).status, 204);
    assert.equal((await call('GET', p('pin'), { token: ADMIN })).body.pinned, null);
  });
});

describe('rate limit', () => {
  it('writes draw on the chat.ban budget (failed auth charged to the address); reads do not', async () => {
    const { addressMax } = production.routes['chat.ban'];
    let limited = null;
    for (let i = 0; i <= addressMax + 1 && !limited; i++) {
      const r = await call('DELETE', p('messages/abc'), { token: 'forged' });
      if (r.status === 429) limited = r;
      else assert.equal(r.status, 401, `request ${i + 1} is refused by auth until the budget runs out`);
    }
    assert.ok(limited, `no 429 within ${addressMax + 2} failing requests`);
    assert.ok(Number(limited.retryAfter) >= 1);
    // The same budget covers every write family.
    assert.equal((await call('POST', p('users/bob/disconnect'))).status, 429);
    assert.equal((await call('PUT', p('message-review-handler'), { body: {} })).status, 429);
    assert.equal((await call('DELETE', p('message-review-handler'))).status, 429);
    assert.equal((await call('PUT', p('pin'), { body: { messageId: 'abc' } })).status, 429);
    assert.equal((await call('DELETE', p('pin'))).status, 429);
    // Reads are not limited by it: auth answers.
    assert.equal((await call('GET', p('moderation-log'))).status, 401);
    assert.equal((await call('GET', p('pin'))).status, 401);
    // Server credentials are exempt.
    assert.equal((await call('POST', p('users/bob/disconnect'), { token: ADMIN })).status, 200);
  });
});
