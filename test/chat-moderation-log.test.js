'use strict';
/**
 * Chat moderation audit trail (ChatHub.recordModerationAction /
 * listModerationLog) and what ChatHub.purgeChannel removes.
 *
 *   - deletes, disconnects, slow-mode and review-handler changes and pins
 *     are recorded with actor (user id or 'server' + credential), action,
 *     target, reason and time; bans come in through recordModerationAction
 *   - the WS DELETE_MESSAGE / DISCONNECT_USER actions record the moderator's
 *     chat-token identity
 *   - newest first, paged with maxResults / nextToken; a page boundary does
 *     not shift when entries arrive mid-paging; the list is capped
 *   - a disconnected store drops entries (the action still happens) and
 *     answers reads with 503; without Redis the log lives in memory
 *   - purgeChannel deletes the log, the review handler and the pin of that
 *     channel only
 *
 * Run: node --test test/chat-moderation-log.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { WebSocket } = require('ws');

const ChatHub = require('../src/chat/ChatHub');
const chatWsServer = require('../src/chat/chatWsServer');
const pt = require('../src/auth/participantTokens');
const { readChatLimits, slowModeKey } = require('../src/chat/chatLimits');
const { reviewHandlerKey } = require('../src/chat/messageReview');
const { moderationLogKey, moderationLogSeqKey, actorFromRequest } = require('../src/chat/moderationLog');
const { makeStore, makeMesh } = require('./helpers/fake-chat-redis');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const REVIEW = {
  lookup: async () => [{ address: '93.184.216.34', family: 4 }],
  getSecret: () => 'x',
};

function makeHub(mesh, extra = {}) {
  return new ChatHub({ redisMesh: mesh, limits: { ...readChatLimits({}), sendBurst: Infinity }, review: REVIEW, ...extra });
}

const fakeWs = () => ({ readyState: 1, sent: [], send(d) { this.sent.push(JSON.parse(d)); }, close() { this.readyState = 3; } });
const MOD = { userId: 'mod-1', credential: 'chatToken' };
const KEY = { userId: 'server', credential: 'streamKey' };

describe('what is recorded', () => {
  it('every moderation action, newest first, with actor, target, reason and time', async () => {
    const hub = makeHub(makeMesh());
    const arn = 'arn:modlog:all';
    const ws = fakeWs();
    await hub.subscribe(arn, ws, { userId: 'viewer' });
    const sent = await hub.sendMessage({ arn, userInfo: { userId: 'alice' }, content: 'hi' });

    await hub.pinMessage(arn, sent.id, { actor: KEY });
    await hub.unpinMessage(arn, { actor: KEY });
    await hub.deleteMessage({ arn, messageId: sent.id, reason: 'rude', actor: MOD });
    await hub.disconnectUser({ arn, userId: 'alice', reason: 'spam', actor: MOD });
    await hub.setSlowMode(arn, 10, { actor: KEY });
    await hub.clearSlowMode(arn, { actor: KEY });
    await hub.setReviewHandler(arn, { uri: 'https://review.example.com/hook' }, { actor: { userId: 'server', credential: 'admin' } });
    await hub.clearReviewHandler(arn, { actor: { userId: 'server', credential: 'admin' } });
    assert.equal(await hub.clearReviewHandler(arn, { actor: KEY }), false, 'clearing nothing records nothing');
    await hub.recordModerationAction(arn, {
      action: 'BAN_USER',
      actor: actorFromRequest({ authMode: 'jwt', token: { sub: 'host-1' } }),
      target: { userId: 'troll' }, reason: 'raid', details: { durationSeconds: 600 },
    });
    await hub.recordModerationAction(arn, {
      action: 'UNBAN_USER', actor: actorFromRequest({ authMode: 'admin' }), target: { userId: 'troll' },
    });

    const { entries, nextToken } = await hub.listModerationLog(arn, { maxResults: 100 });
    assert.equal(nextToken, undefined);
    assert.deepEqual(entries.map((e) => e.action), [
      'UNBAN_USER', 'BAN_USER', 'CLEAR_REVIEW_HANDLER', 'SET_REVIEW_HANDLER', 'CLEAR_SLOW_MODE',
      'SET_SLOW_MODE', 'DISCONNECT_USER', 'DELETE_MESSAGE', 'UNPIN_MESSAGE', 'PIN_MESSAGE',
    ]);
    const by = (a) => entries.find((e) => e.action === a);
    assert.deepEqual(by('DELETE_MESSAGE').actor, MOD);
    assert.deepEqual(by('DELETE_MESSAGE').target, { messageId: sent.id });
    assert.equal(by('DELETE_MESSAGE').reason, 'rude');
    assert.deepEqual(by('DISCONNECT_USER').target, { userId: 'alice' });
    assert.deepEqual(by('SET_SLOW_MODE').details, { intervalSeconds: 10 });
    assert.deepEqual(by('SET_SLOW_MODE').actor, KEY);
    assert.deepEqual(by('SET_REVIEW_HANDLER').details, { uri: 'https://review.example.com/hook', fallbackResult: 'ALLOW', timeoutMs: 1000 });
    assert.deepEqual(by('BAN_USER').actor, { userId: 'host-1', credential: 'participantToken' });
    assert.deepEqual(by('BAN_USER').details, { durationSeconds: 600 });
    assert.deepEqual(by('UNBAN_USER').actor, { userId: 'server', credential: 'admin' });
    assert.deepEqual(by('PIN_MESSAGE').target, { messageId: sent.id, userId: 'alice' });
    for (const e of entries) {
      assert.ok(Number.isInteger(e.seq) && e.seq > 0);
      assert.ok(!Number.isNaN(Date.parse(e.time)));
    }
    hub.closeAll();
  });

  it('an actor-less call is recorded as the server with an unknown credential', async () => {
    const hub = makeHub(makeMesh());
    await hub.setSlowMode('arn:modlog:anon', 5);
    const [e] = (await hub.listModerationLog('arn:modlog:anon')).entries;
    assert.deepEqual(e.actor, { userId: 'server', credential: 'unknown' });
    hub.closeAll();
  });

  it('refuses an unknown action without throwing', async () => {
    const hub = makeHub(makeMesh());
    assert.equal(await hub.recordModerationAction('arn:modlog:bad', { action: 'NUKE' }), null);
    assert.deepEqual((await hub.listModerationLog('arn:modlog:bad')).entries, []);
    hub.closeAll();
  });

  it('WS DELETE_MESSAGE and DISCONNECT_USER record the moderator chat token user', async () => {
    const mesh = makeMesh();
    const hub = makeHub(mesh);
    const arn = 'arn:modlog:ws';
    const httpServer = http.createServer((_q, s) => { s.writeHead(404); s.end(); });
    chatWsServer.attach(httpServer, { chatHub: hub });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const token = pt.signChat({ arn, userId: 'mod-ws', capabilities: ['DELETE_MESSAGE', 'DISCONNECT_USER'] });
    const ws = new WebSocket(`ws://127.0.0.1:${httpServer.address().port}/api/channels/${encodeURIComponent(arn)}/chat/socket`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    try {
      await new Promise((r) => ws.once('open', r));
      await sleep(50);
      ws.send(JSON.stringify({ Action: 'DELETE_MESSAGE', Id: 'm-1', Reason: 'off topic' }));
      ws.send(JSON.stringify({ Action: 'DISCONNECT_USER', UserId: 'bob' }));
      await sleep(150);
      const { entries } = await hub.listModerationLog(arn);
      // The two frames are handled concurrently, so either may be logged first.
      assert.deepEqual(entries.map((e) => [e.action, e.actor.userId, e.actor.credential]).sort(), [
        ['DELETE_MESSAGE', 'mod-ws', 'chatToken'],
        ['DISCONNECT_USER', 'mod-ws', 'chatToken'],
      ]);
    } finally {
      ws.terminate();
      hub.closeAll();
      await new Promise((r) => httpServer.close(r));
    }
  });
});

describe('paging and bounds', () => {
  it('pages newest first; entries added mid-paging do not shift the next page', async () => {
    const hub = makeHub(makeMesh());
    const arn = 'arn:modlog:paging';
    for (let i = 1; i <= 7; i++) {
      await hub.recordModerationAction(arn, { action: 'DISCONNECT_USER', target: { userId: `u${i}` } });
    }
    const p1 = await hub.listModerationLog(arn, { maxResults: 3 });
    assert.deepEqual(p1.entries.map((e) => e.target.userId), ['u7', 'u6', 'u5']);
    assert.ok(p1.nextToken);
    await hub.recordModerationAction(arn, { action: 'DISCONNECT_USER', target: { userId: 'u8' } });
    const p2 = await hub.listModerationLog(arn, { maxResults: '3', nextToken: p1.nextToken });
    assert.deepEqual(p2.entries.map((e) => e.target.userId), ['u4', 'u3', 'u2']);
    const p3 = await hub.listModerationLog(arn, { maxResults: 3, nextToken: p2.nextToken });
    assert.deepEqual(p3.entries.map((e) => e.target.userId), ['u1']);
    assert.equal(p3.nextToken, undefined);
    hub.closeAll();
  });

  it('rejects bad paging input with 400', async () => {
    const hub = makeHub(makeMesh());
    for (const q of [{ maxResults: 0 }, { maxResults: 101 }, { maxResults: 'ten' }, { nextToken: '!!' }, { nextToken: 'x'.repeat(100) }]) {
      let err = null;
      try { await hub.listModerationLog('arn:modlog:bad-page', q); } catch (e) { err = e; }
      assert.equal(err && err.errorCode, 400, JSON.stringify(q));
    }
    hub.closeAll();
  });

  it('keeps only the newest CHAT_MODERATION_LOG_MAX entries', async () => {
    const mesh = makeMesh();
    const hub = makeHub(mesh, { moderationLogMax: 5 });
    const arn = 'arn:modlog:cap';
    for (let i = 1; i <= 12; i++) await hub.recordModerationAction(arn, { action: 'DISCONNECT_USER', target: { userId: `u${i}` } });
    assert.equal(mesh.store.kv.get(moderationLogKey(arn)).length, 5);
    const { entries } = await hub.listModerationLog(arn, { maxResults: 100 });
    assert.deepEqual(entries.map((e) => e.target.userId), ['u12', 'u11', 'u10', 'u9', 'u8']);
    hub.closeAll();
  });

  it('a disconnected store drops the entry, the action still happens, reads are 503', async () => {
    const hub = makeHub({ connected: false, client: null });
    const ws = fakeWs();
    await hub.subscribe('arn:modlog:down', ws, { userId: 'alice' });
    await hub.disconnectUser({ arn: 'arn:modlog:down', userId: 'alice', actor: MOD });
    assert.equal(ws.readyState, 3, 'user was disconnected');
    let err = null;
    try { await hub.listModerationLog('arn:modlog:down'); } catch (e) { err = e; }
    assert.equal(err && err.errorCode, 503);
    hub.closeAll();
  });

  it('without Redis the log is kept in memory', async () => {
    const hub = makeHub(undefined);
    await hub.disconnectUser({ arn: 'arn:modlog:mem', userId: 'bob', actor: MOD });
    const { entries } = await hub.listModerationLog('arn:modlog:mem');
    assert.equal(entries.length, 1);
    assert.equal(entries[0].action, 'DISCONNECT_USER');
    hub.closeAll();
  });
});

describe('purgeChannel', () => {
  it("deletes the channel's moderation log, review handler and pin, and only those", async () => {
    const store = makeStore();
    const mesh = makeMesh(store);
    const hub = makeHub(mesh);
    const arn = 'arn:modlog:purge';
    const other = 'arn:modlog:keep';
    for (const a of [arn, other]) {
      const m = await hub.sendMessage({ arn: a, userInfo: { userId: 'alice' }, content: 'pin me' });
      await hub.pinMessage(a, m.id, { actor: KEY });
      await hub.setSlowMode(a, 30, { actor: KEY });
      await hub.setReviewHandler(a, { uri: 'https://review.example.com/hook' }, { actor: KEY });
    }
    const keys = (a) => [moderationLogKey(a), moderationLogSeqKey(a), reviewHandlerKey(a), ChatHub.pinKey(a), slowModeKey(a), hub._arnKey(a)];
    assert.ok(keys(arn).every((k) => store.kv.has(k)), 'seeded');

    await hub.purgeChannel(arn);
    for (const k of keys(arn)) assert.equal(store.kv.has(k), false, `${k} deleted`);
    for (const k of keys(other)) assert.equal(store.kv.has(k), true, `${k} kept`);
    assert.equal(await hub.getReviewHandler(arn), null, "this pod's copy cleared too");
    assert.equal(await hub.getPinnedMessage(arn), null);
    assert.deepEqual((await hub.listModerationLog(arn)).entries, []);
    hub.closeAll();
  });

  it('without Redis it clears the in-memory review handler and log', async () => {
    const hub = makeHub(undefined);
    const arn = 'arn:modlog:purge-mem';
    await hub.setReviewHandler(arn, { uri: 'https://review.example.com/hook' });
    await hub.purgeChannel(arn);
    assert.equal(await hub.getReviewHandler(arn), null);
    assert.deepEqual((await hub.listModerationLog(arn)).entries, []);
    hub.closeAll();
  });
});
