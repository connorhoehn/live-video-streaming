'use strict';
/**
 * Chat message review handler: a per-channel HTTP hook consulted before a
 * message is delivered (the LVS equivalent of the IVS Chat room's
 * messageReviewHandler).
 *
 *   - ALLOW delivers, DENY delivers nothing and tells only the sender
 *     (ERROR 406), ALLOW with Content/Attributes rewrites the message
 *   - the request is IVS-shaped and signed like outbound webhooks
 *     (X-LVS-Signature-V2: t=…,v1=HMAC(secret, "<t>.<body>"))
 *   - timeout, 5xx, an invalid or oversized rewrite and an oversized
 *     response apply the configured fallbackResult
 *   - an internal-address uri is refused when configured, and a target that
 *     re-resolves to an internal address is refused at delivery (no request)
 *   - in-flight reviews per channel are bounded; a circuit breaker stops
 *     calling a failing handler for a cool-down, then closes on success
 *   - one sender's messages keep their order; send limits run first
 *   - a handler configured through one hub is enforced by another hub that
 *     shares the Redis store
 *
 * The handler is a local HTTP server; the hubs resolve its made-up hostname
 * to 127.0.0.1 through an injected lookup and allowlist it, the same way
 * LVS_WEBHOOK_ALLOWED_HOSTS admits an in-cluster receiver.
 *
 * Run: node --test test/chat-message-review.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const { WebSocket } = require('ws');

const ChatHub = require('../src/chat/ChatHub');
const chatWsServer = require('../src/chat/chatWsServer');
const pt = require('../src/auth/participantTokens');
const { readChatLimits, ChatLimitError } = require('../src/chat/chatLimits');
const { reviewHandlerKey, readReviewLimits, MAX_RESPONSE_BYTES } = require('../src/chat/messageReview');
const { makeStore, makeMesh } = require('./helpers/fake-chat-redis');

const SECRET = 'review-test-secret';
const HOST = 'review.test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Handler server ──────────────────────────────────────────────────────

let server;
let port;
let requests = [];
// (body) => { status?, json?, raw?, delayMs? }
let behaviour = () => ({ json: { ReviewResult: 'ALLOW' } });

before(async () => {
  server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(raw); } catch (_) { /* recorded raw */ }
      requests.push({ headers: req.headers, raw, body, path: req.url });
      const b = behaviour(body) || {};
      if (b.delayMs) await sleep(b.delayMs);
      if (res.destroyed) return;
      res.writeHead(b.status || 200, { 'content-type': 'application/json' });
      res.end(b.raw !== undefined ? b.raw : JSON.stringify(b.json || {}));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

beforeEach(() => {
  requests = [];
  behaviour = () => ({ json: { ReviewResult: 'ALLOW' } });
});

const URI = () => `http://${HOST}:${port}/review`;

// DNS for the hubs: review.test → 127.0.0.1 (allowlisted), everything else
// from this table, so tests can rebind a name.
const dnsTable = new Map();
async function lookup(host) {
  if (host === HOST) return [{ address: '127.0.0.1', family: 4 }];
  const a = dnsTable.get(host);
  if (!a) { const e = new Error('ENOTFOUND'); e.code = 'ENOTFOUND'; throw e; }
  return [{ address: a, family: 4 }];
}

function makeHub({ mesh, reviewLimits = {}, limits = {}, review = {} } = {}) {
  return new ChatHub({
    redisMesh: mesh,
    limits: { ...readChatLimits({}), sendBurst: Infinity, ...limits },
    review: {
      lookup,
      allowedHosts: [HOST],
      getSecret: () => SECRET,
      targetCacheMs: 0,
      reviewLimits: { ...readReviewLimits({}), ...reviewLimits },
      ...review,
    },
  });
}

function fakeWs() {
  const sent = [];
  return { readyState: 1, sent, send(d) { sent.push(JSON.parse(d)); }, close() { this.readyState = 3; } };
}

const user = (id) => ({ userId: id, attributes: { displayName: id }, capabilities: ['SEND_MESSAGE'] });

async function rejection(promise) {
  try { await promise; } catch (e) { return e; }
  return null;
}

function assertDenied(err) {
  assert.ok(err instanceof ChatLimitError, `expected a ChatLimitError, got ${err && err.message}`);
  assert.equal(err.errorCode, 406);
  assert.equal(err.violation, 'review_denied');
  assert.equal(err.message, 'message rejected by review handler');
}

// ── Verdicts ────────────────────────────────────────────────────────────

describe('verdicts', () => {
  it('ALLOW delivers and persists; the request is IVS-shaped and signed', async () => {
    const mesh = makeMesh();
    const hub = makeHub({ mesh });
    const arn = 'arn:review:allow';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'DENY' });
    const ws = fakeWs();
    await hub.subscribe(arn, ws, user('viewer'));

    const r = await hub.sendMessage({ arn, userInfo: user('alice'), content: 'hello', attributes: { k: 'v' }, requestId: 'r1' });
    assert.equal(requests.length, 1);
    const q = requests[0];
    assert.deepEqual(q.body, {
      MessageId: r.id, Content: 'hello', Attributes: { k: 'v' }, RoomArn: arn,
      Sender: { UserId: 'alice', Attributes: { displayName: 'alice' } },
    });
    // Same scheme as webhookDispatcher._deliver's X-LVS-Signature-V2.
    const m = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(q.headers['x-lvs-signature-v2']);
    assert.ok(m, `signature header: ${q.headers['x-lvs-signature-v2']}`);
    const expected = crypto.createHmac('sha256', SECRET).update(`${m[1]}.`).update(Buffer.from(q.raw)).digest('hex');
    assert.equal(m[2], expected, 'HMAC over "<t>.<body>"');
    assert.ok(q.headers['x-webhook-timestamp']);

    assert.equal(ws.sent.filter((f) => f.Type === 'MESSAGE').length, 1);
    const history = await hub.getHistory(arn);
    assert.equal(history.length, 1);
    assert.equal(history[0].Content, 'hello');
    hub.closeAll();
  });

  it('DENY delivers nothing, persists nothing and rejects with 406', async () => {
    const mesh = makeMesh();
    const hub = makeHub({ mesh });
    const arn = 'arn:review:deny';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'ALLOW' });
    behaviour = () => ({ json: { ReviewResult: 'DENY' } });
    const ws = fakeWs();
    await hub.subscribe(arn, ws, user('viewer'));
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('alice'), content: 'bad' })));
    assert.equal(ws.sent.length, 0);
    assert.deepEqual(await hub.getHistory(arn), []);
    hub.closeAll();
  });

  it('ALLOW with Content and Attributes rewrites the delivered and stored message', async () => {
    const mesh = makeMesh();
    const hub = makeHub({ mesh });
    const arn = 'arn:review:rewrite';
    await hub.setReviewHandler(arn, { uri: URI() });
    behaviour = (b) => ({ json: { ReviewResult: 'ALLOW', Content: b.Content.replace('darn', '****'), Attributes: { filtered: 'true' } } });
    const ws = fakeWs();
    await hub.subscribe(arn, ws, user('viewer'));
    await hub.sendMessage({ arn, userInfo: user('alice'), content: 'oh darn', attributes: { a: '1' } });
    const msg = ws.sent.find((f) => f.Type === 'MESSAGE');
    assert.equal(msg.Content, 'oh ****');
    assert.deepEqual(msg.Attributes, { filtered: 'true' });
    assert.equal((await hub.getHistory(arn))[0].Content, 'oh ****');
    hub.closeAll();
  });

  it('a channel without a handler makes no call', async () => {
    const hub = makeHub({ mesh: makeMesh() });
    await hub.sendMessage({ arn: 'arn:review:none', userInfo: user('alice'), content: 'x' });
    assert.equal(requests.length, 0);
    hub.closeAll();
  });
});

// ── Fallback ────────────────────────────────────────────────────────────

describe('fallbackResult', () => {
  it('timeout applies fallback ALLOW (original content) within the deadline', async () => {
    const hub = makeHub({ mesh: makeMesh() });
    const arn = 'arn:review:timeout-allow';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'ALLOW', timeoutMs: 100 });
    behaviour = () => ({ delayMs: 600, json: { ReviewResult: 'DENY' } });
    const ws = fakeWs();
    await hub.subscribe(arn, ws, user('viewer'));
    const t0 = Date.now();
    await hub.sendMessage({ arn, userInfo: user('alice'), content: 'slow' });
    const took = Date.now() - t0;
    assert.ok(took < 450, `hard timeout: took ${took}ms`);
    assert.equal(ws.sent.find((f) => f.Type === 'MESSAGE').Content, 'slow');
    hub.closeAll();
  });

  it('timeout applies fallback DENY', async () => {
    const hub = makeHub({ mesh: makeMesh() });
    const arn = 'arn:review:timeout-deny';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'DENY', timeoutMs: 100 });
    behaviour = () => ({ delayMs: 600, json: { ReviewResult: 'ALLOW' } });
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('alice'), content: 'slow' })));
    hub.closeAll();
  });

  it('a 5xx applies the fallback', async () => {
    const hub = makeHub({ mesh: makeMesh() });
    behaviour = () => ({ status: 503, json: { ReviewResult: 'ALLOW' } });
    await hub.setReviewHandler('arn:review:5xx-deny', { uri: URI(), fallbackResult: 'DENY' });
    assertDenied(await rejection(hub.sendMessage({ arn: 'arn:review:5xx-deny', userInfo: user('a'), content: 'x' })));
    await hub.setReviewHandler('arn:review:5xx-allow', { uri: URI(), fallbackResult: 'ALLOW' });
    const r = await hub.sendMessage({ arn: 'arn:review:5xx-allow', userInfo: user('a'), content: 'x' });
    assert.equal(r.message.Content, 'x');
    hub.closeAll();
  });

  it('a rewrite that breaks the content limit is not delivered; the fallback applies', async () => {
    const hub = makeHub({ mesh: makeMesh() });
    behaviour = () => ({ json: { ReviewResult: 'ALLOW', Content: 'y'.repeat(501) } });
    await hub.setReviewHandler('arn:review:big-deny', { uri: URI(), fallbackResult: 'DENY' });
    assertDenied(await rejection(hub.sendMessage({ arn: 'arn:review:big-deny', userInfo: user('a'), content: 'short' })));
    await hub.setReviewHandler('arn:review:big-allow', { uri: URI(), fallbackResult: 'ALLOW' });
    const r = await hub.sendMessage({ arn: 'arn:review:big-allow', userInfo: user('a'), content: 'short' });
    assert.equal(r.message.Content, 'short', 'the original, not the oversized rewrite');
    hub.closeAll();
  });

  it('a rewrite with too many attributes applies the fallback', async () => {
    const hub = makeHub({ mesh: makeMesh() });
    const attrs = {};
    for (let i = 0; i < 11; i++) attrs[`k${i}`] = 'v';
    behaviour = () => ({ json: { ReviewResult: 'ALLOW', Attributes: attrs } });
    await hub.setReviewHandler('arn:review:attrs', { uri: URI(), fallbackResult: 'DENY' });
    assertDenied(await rejection(hub.sendMessage({ arn: 'arn:review:attrs', userInfo: user('a'), content: 'x' })));
    hub.closeAll();
  });

  it('a response over the size cap, or not JSON, or an unknown verdict applies the fallback', async () => {
    const hub = makeHub({ mesh: makeMesh() });
    const arn = 'arn:review:bad-response';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'DENY' });
    behaviour = () => ({ raw: JSON.stringify({ ReviewResult: 'ALLOW', pad: 'x'.repeat(MAX_RESPONSE_BYTES) }) });
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('a'), content: 'x' })));
    behaviour = () => ({ raw: 'not json' });
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('b'), content: 'x' })));
    behaviour = () => ({ json: { ReviewResult: 'MAYBE' } });
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('c'), content: 'x' })));
    hub.closeAll();
  });

  it('in production with no signing secret, no call is made and the fallback applies', async () => {
    const hub = makeHub({ mesh: makeMesh(), review: { getSecret: () => null } });
    const arn = 'arn:review:unsigned';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'DENY' });
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('a'), content: 'x' })));
    } finally {
      if (prev === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = prev;
    }
    assert.equal(requests.length, 0);
    hub.closeAll();
  });
});

// ── Target checks ───────────────────────────────────────────────────────

describe('internal addresses', () => {
  it('refuses an internal uri when configured', async () => {
    const hub = makeHub({ mesh: makeMesh() });
    dnsTable.set('metadata.test', '169.254.169.254');
    dnsTable.set('vpc.test', '10.0.0.7');
    for (const uri of [
      `http://127.0.0.1:${port}/review`,
      'http://metadata.test/review',
      'http://vpc.test/review',
      'http://localhost/review',
      'ftp://example.com/review',
    ]) {
      const err = await rejection(hub.setReviewHandler('arn:review:internal', { uri }));
      assert.ok(err, `${uri} must be refused`);
      assert.equal(err.errorCode, 400, `${uri}: ${err.message}`);
      assert.match(err.message, /uri refused/);
    }
    assert.equal(await hub.getReviewHandler('arn:review:internal'), null);
    hub.closeAll();
  });

  it('refuses at delivery when the host now resolves internally (DNS rebinding); no request is made', async () => {
    const posts = [];
    const hub = makeHub({
      mesh: makeMesh(),
      review: { httpPost: async (opts) => { posts.push(opts); return { status: 200, body: '{"ReviewResult":"ALLOW"}' }; } },
    });
    const arn = 'arn:review:rebind';
    dnsTable.set('rebind.test', '93.184.216.34');
    await hub.setReviewHandler(arn, { uri: 'http://rebind.test/review', fallbackResult: 'DENY' });

    // While the name is public the call goes out, pinned to the vetted address.
    await hub.sendMessage({ arn, userInfo: user('a'), content: 'x' });
    assert.equal(posts.length, 1);
    assert.equal(posts[0].pinnedAddress, '93.184.216.34');
    assert.equal(posts[0].hostname, 'rebind.test');

    dnsTable.set('rebind.test', '169.254.169.254');
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('b'), content: 'x' })));
    dnsTable.set('rebind.test', '10.1.2.3');
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('c'), content: 'x' })));
    assert.equal(posts.length, 1, 'no request to an internal address');
    hub.closeAll();
  });
});

// ── Load bounds ─────────────────────────────────────────────────────────

describe('load bounds', () => {
  it('bounds in-flight reviews per channel and applies the fallback past the bound', async () => {
    const hub = makeHub({ mesh: makeMesh(), reviewLimits: { maxInFlight: 2 } });
    const arn = 'arn:review:concurrency';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'DENY', timeoutMs: 1000 });
    behaviour = () => ({ delayMs: 200, json: { ReviewResult: 'ALLOW' } });
    const results = await Promise.allSettled(['u1', 'u2', 'u3', 'u4'].map((u) =>
      hub.sendMessage({ arn, userInfo: user(u), content: u })));
    assert.equal(requests.length, 2, 'only two calls in flight');
    assert.equal(results.filter((r) => r.status === 'fulfilled').length, 2);
    const denied = results.filter((r) => r.status === 'rejected');
    assert.equal(denied.length, 2);
    for (const d of denied) assertDenied(d.reason);
    assert.equal(hub.reviewer.inFlight(arn), 0, 'counter released');
    hub.closeAll();
  });

  it('opens the breaker after consecutive failures, then closes it after a successful trial', async () => {
    const hub = makeHub({ mesh: makeMesh(), reviewLimits: { breakerFailures: 3, breakerCooldownMs: 200 } });
    const arn = 'arn:review:breaker';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'ALLOW' });
    behaviour = () => ({ status: 500 });
    for (let i = 0; i < 3; i++) await hub.sendMessage({ arn, userInfo: user(`u${i}`), content: 'x' });
    assert.equal(requests.length, 3);
    assert.equal(hub.reviewer.breakerState(arn, URI()).state, 'open');

    // Open: fallback without calling out.
    for (let i = 0; i < 5; i++) await hub.sendMessage({ arn, userInfo: user(`v${i}`), content: 'x' });
    assert.equal(requests.length, 3, 'no calls while open');

    // Half-open: one failing trial re-opens it.
    await sleep(230);
    assert.equal(hub.reviewer.breakerState(arn, URI()).state, 'half-open');
    await hub.sendMessage({ arn, userInfo: user('t1'), content: 'x' });
    assert.equal(requests.length, 4, 'one trial call');
    assert.equal(hub.reviewer.breakerState(arn, URI()).state, 'open');

    // A successful trial closes it.
    await sleep(230);
    behaviour = () => ({ json: { ReviewResult: 'DENY' } });
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('t2'), content: 'x' })));
    assert.equal(requests.length, 5);
    assert.equal(hub.reviewer.breakerState(arn, URI()).state, 'closed');
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('t3'), content: 'x' })));
    assert.equal(requests.length, 6, 'calls resume');
    hub.closeAll();
  });

  it('send limits run before the review: a refused send makes no call', async () => {
    const hub = makeHub({ mesh: null, limits: { sendBurst: 1, sendRefillMs: 60_000 } });
    const arn = 'arn:review:limits-first';
    await hub.setReviewHandler(arn, { uri: URI() });
    behaviour = () => ({ delayMs: 100, json: { ReviewResult: 'ALLOW' } });
    const [a, b] = await Promise.allSettled([
      hub.sendMessage({ arn, userInfo: user('alice'), content: '1' }),
      hub.sendMessage({ arn, userInfo: user('alice'), content: '2' }),
    ]);
    assert.equal(a.status, 'fulfilled');
    assert.equal(b.status, 'rejected');
    assert.equal(b.reason.violation, 'rate');
    assert.equal(requests.length, 1);
    hub.closeAll();
  });

  it("keeps one sender's messages in order when the handler answers out of order", async () => {
    const hub = makeHub({ mesh: makeMesh() });
    const arn = 'arn:review:order';
    await hub.setReviewHandler(arn, { uri: URI() });
    behaviour = (b) => ({ delayMs: b.Content === 'first' ? 150 : 0, json: { ReviewResult: 'ALLOW' } });
    const ws = fakeWs();
    await hub.subscribe(arn, ws, user('viewer'));
    await Promise.all([
      hub.sendMessage({ arn, userInfo: user('alice'), content: 'first' }),
      hub.sendMessage({ arn, userInfo: user('alice'), content: 'second' }),
      hub.sendMessage({ arn, userInfo: user('alice'), content: 'third' }),
    ]);
    assert.deepEqual(ws.sent.filter((f) => f.Type === 'MESSAGE').map((f) => f.Content), ['first', 'second', 'third']);
    assert.deepEqual((await hub.getHistory(arn)).map((m) => m.Content), ['first', 'second', 'third']);
    hub.closeAll();
  });
});

// ── Configuration ───────────────────────────────────────────────────────

describe('configuration', () => {
  it('validates fallbackResult and timeoutMs, and defaults them', async () => {
    const hub = makeHub({ mesh: makeMesh(), reviewLimits: { maxTimeoutMs: 2000 } });
    const arn = 'arn:review:config';
    for (const bad of [
      { uri: URI(), fallbackResult: 'MAYBE' },
      { uri: URI(), timeoutMs: 10 },
      { uri: URI(), timeoutMs: 2001 },
      { uri: URI(), timeoutMs: 1.5 },
      { uri: 'x'.repeat(3000) },
      {},
    ]) {
      const err = await rejection(hub.setReviewHandler(arn, bad));
      assert.equal(err && err.errorCode, 400, JSON.stringify(bad).slice(0, 80));
    }
    assert.deepEqual(await hub.setReviewHandler(arn, { uri: URI() }), { uri: URI(), fallbackResult: 'ALLOW', timeoutMs: 1000 });
    hub.closeAll();
  });

  it('a handler set through one hub is enforced by another hub sharing the store; clearing stops it', async () => {
    const store = makeStore();
    const podA = makeHub({ mesh: makeMesh(store) });
    const podB = makeHub({ mesh: makeMesh(store) });
    const arn = 'arn:review:two-pods';
    await podA.setReviewHandler(arn, { uri: URI(), fallbackResult: 'ALLOW' });
    assert.ok(store.kv.has(reviewHandlerKey(arn)), 'stored in Redis');
    assert.deepEqual(await podB.getReviewHandler(arn), await podA.getReviewHandler(arn));

    behaviour = () => ({ json: { ReviewResult: 'DENY' } });
    assertDenied(await rejection(podB.sendMessage({ arn, userInfo: user('alice'), content: 'x' })));
    assertDenied(await rejection(podA.sendMessage({ arn, userInfo: user('bob'), content: 'x' })));
    assert.equal(requests.length, 2);

    assert.equal(await podA.clearReviewHandler(arn), true);
    await podB.sendMessage({ arn, userInfo: user('alice'), content: 'y' });
    assert.equal(requests.length, 2, 'pod B stopped calling once pod A cleared it');
    podA.closeAll();
    podB.closeAll();
  });

  it('a disconnected chat store refuses the change (503) rather than set it on one pod', async () => {
    const hub = makeHub({ mesh: { connected: false, client: null } });
    const err = await rejection(hub.setReviewHandler('arn:review:down', { uri: URI() }));
    assert.equal(err && err.errorCode, 503);
    hub.closeAll();
  });

  it('without any Redis the handler is kept in memory and enforced', async () => {
    const hub = makeHub({ mesh: undefined });
    const arn = 'arn:review:memory';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'ALLOW' });
    behaviour = () => ({ json: { ReviewResult: 'DENY' } });
    assertDenied(await rejection(hub.sendMessage({ arn, userInfo: user('a'), content: 'x' })));
    await hub.clearReviewHandler(arn);
    await hub.sendMessage({ arn, userInfo: user('a'), content: 'x' });
    hub.closeAll();
  });
});

// ── Over the WebSocket ──────────────────────────────────────────────────

describe('WebSocket', () => {
  it('a denied SEND_MESSAGE gets ERROR 406 with its RequestId; the room gets nothing', async () => {
    const hub = makeHub({ mesh: undefined });
    const arn = 'arn:review:ws';
    await hub.setReviewHandler(arn, { uri: URI(), fallbackResult: 'ALLOW' });
    behaviour = (b) => ({ json: { ReviewResult: b.Content.includes('spam') ? 'DENY' : 'ALLOW' } });
    const httpServer = http.createServer((_q, s) => { s.writeHead(404); s.end(); });
    chatWsServer.attach(httpServer, { chatHub: hub });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const open = (userId) => {
      const ws = new WebSocket(`ws://127.0.0.1:${httpServer.address().port}/api/channels/${encodeURIComponent(arn)}/chat/socket`, {
        headers: { Authorization: `Bearer ${pt.signChat({ arn, userId, capabilities: ['SEND_MESSAGE'] })}` },
      });
      ws.received = [];
      ws.on('message', (d) => ws.received.push(JSON.parse(d.toString())));
      return new Promise((r) => ws.once('open', () => r(ws)));
    };
    const sender = await open('spammer');
    const bystander = await open('bystander');
    await sleep(50);
    sender.send(JSON.stringify({ Action: 'SEND_MESSAGE', Content: 'buy spam', RequestId: 'req-1' }));
    sender.send(JSON.stringify({ Action: 'SEND_MESSAGE', Content: 'hello', RequestId: 'req-2' }));
    await sleep(300);
    assert.deepEqual(sender.received.find((f) => f.Type === 'ERROR'), {
      Type: 'ERROR', RequestId: 'req-1', ErrorCode: 406, ErrorMessage: 'message rejected by review handler',
    });
    assert.deepEqual(bystander.received.filter((f) => f.Type === 'MESSAGE').map((f) => f.Content), ['hello']);
    assert.equal(bystander.received.filter((f) => f.Type === 'ERROR').length, 0, 'only the sender is told');
    sender.terminate();
    bystander.terminate();
    hub.closeAll();
    await new Promise((r) => httpServer.close(r));
  });
});
