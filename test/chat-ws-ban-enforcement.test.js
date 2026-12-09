/**
 * Chat bans are enforced on live WebSocket connections.
 *
 *   - A banned user who connects is closed with 4003 ("banned"); the
 *     rejected subscribe must not become an unhandled promise rejection or
 *     leave the socket open.
 *   - Banning a connected user (POST /:arn/chat/ban handler) closes that
 *     user's live sockets with 4003, and no other client on the channel
 *     receives a frame about the ban (the ban reason is moderator-only).
 *
 * Real http server + ws client + RS256 chat tokens. Redis is an in-memory
 * fake implementing the set / sorted-set / hash / pub-sub commands the
 * chat code uses, with node-redis v5's rule that every argument must be a
 * string or Buffer.
 */

'use strict';

const assert = require('assert');
const http = require('http');
const { WebSocket } = require('ws');

const pt = require('../src/auth/participantTokens');
const chatWsServer = require('../src/chat/chatWsServer');
const ChatHub = require('../src/chat/ChatHub');
const chatBans = require('../src/api/channels/chatBans');

const unhandled = [];
process.on('unhandledRejection', (err) => { unhandled.push(err); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assertRedisArgs(...args) {
  for (const a of args) {
    if (typeof a !== 'string' && !Buffer.isBuffer(a)) {
      throw new TypeError(`argument must be of type "string | Buffer", got ${a === null ? 'null' : typeof a}`);
    }
  }
}

function makeRedisMesh() {
  const sets = new Map();
  const zsets = new Map();
  const hashes = new Map();
  const lists = new Map();
  const subs = new Map(); // channel -> Set<cb>
  const client = {
    async sAdd(k, v) { assertRedisArgs(k, v); if (!sets.has(k)) sets.set(k, new Set()); sets.get(k).add(v); return 1; },
    async sRem(k, v) { const s = sets.get(k); return s && s.delete(v) ? 1 : 0; },
    async sIsMember(k, v) { const s = sets.get(k); return !!(s && s.has(v)); },
    async sMembers(k) { return Array.from(sets.get(k) || []); },
    async zAdd(k, { score, value }) { if (!zsets.has(k)) zsets.set(k, new Map()); zsets.get(k).set(value, score); return 1; },
    async zRem(k, v) { const z = zsets.get(k); return z && z.delete(v) ? 1 : 0; },
    async zScore(k, v) { const z = zsets.get(k); return z && z.has(v) ? z.get(v) : null; },
    async zRemRangeByScore() { return 0; },
    async hSet(k, obj) {
      assertRedisArgs(k);
      for (const [f, v] of Object.entries(obj)) assertRedisArgs(f, v);
      hashes.set(k, { ...(hashes.get(k) || {}), ...obj });
      return 1;
    },
    async hGetAll(k) { return { ...(hashes.get(k) || {}) }; },
    async del(k) { hashes.delete(k); return 1; },
    async rPush(k, v) { if (!lists.has(k)) lists.set(k, []); lists.get(k).push(v); return lists.get(k).length; },
    async lTrim() { return 'OK'; },
    async lRange(k) { return (lists.get(k) || []).slice(); },
    async lRem(k, _count, v) {
      const l = lists.get(k) || [];
      const i = l.indexOf(v);
      if (i === -1) return 0;
      l.splice(i, 1);
      return 1;
    },
    async publish(channel, payload) {
      assertRedisArgs(channel, payload);
      const set = subs.get(channel);
      if (!set) return 0;
      for (const cb of [...set]) queueMicrotask(() => cb(payload));
      return set.size;
    },
  };
  return {
    connected: true,
    client,
    duplicateForPubSub() {
      return {
        isOpen: true,
        async subscribe(channel, cb) {
          if (!subs.has(channel)) subs.set(channel, new Set());
          subs.get(channel).add(cb);
        },
        async quit() {},
      };
    },
  };
}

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

const openClients = new Set();
function terminateClients() {
  for (const ws of openClients) { try { ws.terminate(); } catch (_) {} }
  openClients.clear();
}

function connect(port, arn, userId) {
  const token = pt.signChat({ arn, userId, capabilities: ['SEND_MESSAGE'] });
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/channels/${encodeURIComponent(arn)}/chat/socket`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  openClients.add(ws);
  ws.received = [];
  ws.closedWith = null;
  ws.on('message', (raw) => { try { ws.received.push(JSON.parse(raw.toString())); } catch (_) {} });
  ws.closedPromise = new Promise((resolve) => {
    ws.on('close', (code, reason) => { ws.closedWith = { code, reason: reason.toString() }; resolve(ws.closedWith); });
  });
  ws.openPromise = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  return ws;
}

async function waitFor(pred, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(20);
  }
  return pred();
}

function makeRes() {
  const r = { statusCode: 200, body: undefined };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.end = () => r;
  return r;
}

async function testBannedUserIsClosedOnConnect() {
  const mesh = makeRedisMesh();
  const chatHub = new ChatHub({ redisMesh: mesh });
  const { httpServer, port } = await startServer(chatHub);
  const arn = 'arn:chan:ban-connect';
  await mesh.client.sAdd(`chatbans:${arn}`, 'troll');
  const before = unhandled.length;
  try {
    const ws = connect(port, arn, 'troll');
    const closed = await Promise.race([ws.closedPromise, sleep(1500).then(() => null)]);
    assert.ok(closed, 'banned user socket must be closed by the server');
    assert.strictEqual(closed.code, 4003, `expected close code 4003, got ${closed.code}`);
    await sleep(20);
    assert.strictEqual(unhandled.length, before, `unhandled rejection: ${unhandled.slice(before).map(String)}`);
    const subs = chatHub.channels.get(arn);
    assert.ok(!subs || subs.size === 0, 'banned user must not stay subscribed');
  } finally {
    terminateClients();
    chatHub.closeAll();
    await new Promise((r) => httpServer.close(r));
  }
}

async function testBanDisconnectsLiveUserWithoutLeakingReason() {
  const mesh = makeRedisMesh();
  const chatHub = new ChatHub({ redisMesh: mesh });
  const { httpServer, port } = await startServer(chatHub);
  const arn = 'arn:chan:ban-live';
  try {
    const victim = connect(port, arn, 'spammer');
    const bystander = connect(port, arn, 'lurker');
    await Promise.all([victim.openPromise, bystander.openPromise]);
    assert.ok(await waitFor(() => (chatHub.channels.get(arn) || new Set()).size === 2), 'both should subscribe');
    await sleep(20); // let the lazy bus subscription settle

    const res = makeRes();
    await chatBans.banUser({ redisMesh: mesh, chatHub })(
      { params: { arn: encodeURIComponent(arn) }, body: { userId: 'spammer', reason: 'secret-moderator-note' } },
      res
    );
    assert.strictEqual(res.statusCode, 200, `ban should succeed, got ${res.statusCode} ${JSON.stringify(res.body)}`);

    const closed = await Promise.race([victim.closedPromise, sleep(1500).then(() => null)]);
    assert.ok(closed, 'banned user must be disconnected');
    assert.strictEqual(closed.code, 4003);
    assert.ok(!closed.reason.includes('secret-moderator-note'), 'close reason must not carry the moderator note');

    await sleep(50);
    assert.strictEqual(bystander.readyState, WebSocket.OPEN, 'bystander must stay connected');
    const leaked = bystander.received.filter((m) => JSON.stringify(m).includes('secret-moderator-note') || m.type === 'user.banned');
    assert.deepStrictEqual(leaked, [], `bystander received ban frames: ${JSON.stringify(leaked)}`);
    bystander.close();
  } finally {
    terminateClients();
    chatHub.closeAll();
    await new Promise((r) => httpServer.close(r));
  }
}

async function testBanAndUnbanRefuseOverlongUserIds() {
  const mesh = { client: {} };
  for (const userId of ['u'.repeat(129), 42]) {
    const res = makeRes();
    await chatBans.banUser({ redisMesh: mesh })({ params: { arn: 'arn:x' }, body: { userId } }, res);
    assert.strictEqual(res.statusCode, 400, `ban of ${String(userId).slice(0, 8)} should be 400`);
  }
  const res = makeRes();
  await chatBans.unbanUser({ redisMesh: mesh })({ params: { arn: 'arn:x', userId: 'u'.repeat(129) } }, res);
  assert.strictEqual(res.statusCode, 400);
}

async function main() {
  console.log('\n=== chat WS: ban enforcement on live sockets ===');
  const results = [];
  results.push(await runTest('banned user is closed with 4003 on connect, no unhandled rejection', testBannedUserIsClosedOnConnect));
  results.push(await runTest('ban disconnects the live user (4003) without broadcasting the reason', testBanDisconnectsLiveUserWithoutLeakingReason));
  results.push(await runTest('ban and unban refuse a user id over 128 characters (400)', testBanAndUnbanRefuseOverlongUserIds));
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
