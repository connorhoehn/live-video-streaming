/**
 * Chat WebSocket limits, end to end: real http server, real ws clients,
 * real RS256 chat tokens, ChatHub without Redis (single pod).
 *
 *   - frames above the socket's maxPayload close the socket with 1009
 *   - over-long content / reasons and missing ids get an ERROR frame
 *     (Type / RequestId / ErrorCode / ErrorMessage) and are not fanned out
 *   - the send rate is per user, so a second socket adds no allowance
 *   - slow mode refuses a viewer's second message but not a moderator's
 *   - a user's oldest socket is closed with 4029 past the connection cap
 *   - a JSON frame that is not an object gets the malformed-frame error
 *   - each refused action and each socket closed by the cap increments
 *     lvs_chat_limit_violations_total{violation}
 */

'use strict';

const assert = require('assert');
const http = require('http');
const { WebSocket } = require('ws');

const pt = require('../src/auth/participantTokens');
const chatWsServer = require('../src/chat/chatWsServer');
const ChatHub = require('../src/chat/ChatHub');
const { readChatLimits } = require('../src/chat/chatLimits');
const metrics = require('../src/observability/metrics');

async function violations(violation) {
  const m = await metrics.register.getSingleMetric('lvs_chat_limit_violations_total').get();
  return m.values.filter((v) => v.labels.violation === violation).reduce((a, v) => a + v.value, 0);
}

const unhandled = [];
process.on('unhandledRejection', (err) => { unhandled.push(err); });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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

async function withServer(limits, fn) {
  const chatHub = new ChatHub({ limits: { ...readChatLimits({}), ...limits } });
  const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  chatWsServer.attach(httpServer, { chatHub });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const clients = [];
  const connect = (arn, userId, capabilities = ['SEND_MESSAGE']) => {
    const token = pt.signChat({ arn, userId, capabilities });
    const ws = new WebSocket(`ws://127.0.0.1:${httpServer.address().port}/api/channels/${encodeURIComponent(arn)}/chat/socket`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    clients.push(ws);
    ws.received = [];
    ws.closedWith = null;
    ws.on('message', (raw) => { try { ws.received.push(JSON.parse(raw.toString())); } catch (_) {} });
    ws.on('error', () => {});
    ws.closedPromise = new Promise((resolve) => {
      ws.on('close', (code, reason) => { ws.closedWith = { code, reason: reason.toString() }; resolve(ws.closedWith); });
    });
    ws.openPromise = new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    return ws;
  };
  const subscribed = (arn, n) => waitFor(() => (chatHub.channels.get(arn) || new Set()).size === n);
  try {
    await fn({ chatHub, connect, subscribed });
  } finally {
    for (const ws of clients) { try { ws.terminate(); } catch (_) {} }
    chatHub.closeAll();
    await new Promise((r) => httpServer.close(r));
  }
}

async function waitFor(pred, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await sleep(10);
  }
  return pred();
}

const messages = (ws) => ws.received.filter((m) => m.Type === 'MESSAGE');
const errors = (ws) => ws.received.filter((m) => m.Type === 'ERROR');
const send = (ws, frame) => ws.send(JSON.stringify(frame));

async function testOversizedFrameClosesSocket() {
  await withServer({}, async ({ connect, subscribed }) => {
    const arn = 'arn:ws:payload';
    const sender = connect(arn, 'big-sender');
    const bystander = connect(arn, 'bystander');
    await Promise.all([sender.openPromise, bystander.openPromise]);
    assert.ok(await subscribed(arn, 2));
    send(sender, { Action: 'SEND_MESSAGE', Content: 'x'.repeat(9000) });
    const closed = await Promise.race([sender.closedPromise, sleep(1500).then(() => null)]);
    assert.ok(closed, 'a frame above 8 KiB must close the socket');
    assert.strictEqual(closed.code, 1009, `expected 1009 (message too big), got ${closed.code}`);
    await sleep(30);
    assert.strictEqual(messages(bystander).length, 0, 'nothing from the oversized frame reaches the room');
  });
}

async function testContentAndReasonViolationsGetErrorFrames() {
  await withServer({}, async ({ connect, subscribed }) => {
    const arn = 'arn:ws:content';
    const mod = connect(arn, 'mod', ['SEND_MESSAGE', 'DELETE_MESSAGE', 'DISCONNECT_USER']);
    const bystander = connect(arn, 'bystander');
    await Promise.all([mod.openPromise, bystander.openPromise]);
    assert.ok(await subscribed(arn, 2));

    const lengthBefore = await violations('content_length');
    const reasonBefore = await violations('reason_length');
    send(mod, { Action: 'SEND_MESSAGE', RequestId: 'req-long', Content: 'y'.repeat(501) });
    send(mod, { Action: 'DELETE_MESSAGE', RequestId: 'req-del-noid', Reason: 'spam' });
    send(mod, { Action: 'DELETE_MESSAGE', RequestId: 'req-del-reason', Id: 'abc', Reason: 'r'.repeat(257) });
    send(mod, { Action: 'DISCONNECT_USER', RequestId: 'req-dc-reason', UserId: 'bystander', Reason: 'r'.repeat(257) });
    assert.ok(await waitFor(() => errors(mod).length === 4), `expected 4 errors, got ${JSON.stringify(mod.received)}`);

    const byReq = Object.fromEntries(errors(mod).map((e) => [e.RequestId, e]));
    assert.deepStrictEqual(byReq['req-long'], {
      Type: 'ERROR', RequestId: 'req-long', ErrorCode: 400, ErrorMessage: 'Content exceeds 500 characters',
    });
    assert.strictEqual(byReq['req-del-noid'].ErrorCode, 400);
    assert.strictEqual(byReq['req-del-reason'].ErrorCode, 400);
    assert.strictEqual(byReq['req-dc-reason'].ErrorCode, 400);
    assert.strictEqual(await violations('content_length') - lengthBefore, 1, 'content_length violation counted');
    assert.strictEqual(await violations('reason_length') - reasonBefore, 2, 'reason_length violations counted');

    await sleep(30);
    assert.deepStrictEqual(bystander.received.map((m) => m.Type), [], 'no violation is fanned out');
    assert.strictEqual(bystander.readyState, WebSocket.OPEN, 'refused DISCONNECT_USER must not disconnect');
  });
}

async function testSecondSocketDoesNotMultiplyAllowance() {
  await withServer({ sendBurst: 3, sendRefillMs: 60_000 }, async ({ connect, subscribed }) => {
    const arn = 'arn:ws:rate';
    const s1 = connect(arn, 'spammer');
    const s2 = connect(arn, 'spammer');
    const bystander = connect(arn, 'bystander');
    await Promise.all([s1.openPromise, s2.openPromise, bystander.openPromise]);
    assert.ok(await subscribed(arn, 3));

    send(s1, { Action: 'SEND_MESSAGE', RequestId: 'm1', Content: 'one' });
    send(s2, { Action: 'SEND_MESSAGE', RequestId: 'm2', Content: 'two' });
    send(s1, { Action: 'SEND_MESSAGE', RequestId: 'm3', Content: 'three' });
    assert.ok(await waitFor(() => messages(bystander).length === 3));
    send(s2, { Action: 'SEND_MESSAGE', RequestId: 'm4', Content: 'four' });
    assert.ok(await waitFor(() => errors(s2).length === 1), 'the second socket must be throttled too');
    const e = errors(s2)[0];
    assert.strictEqual(e.ErrorCode, 429);
    assert.strictEqual(e.RequestId, 'm4');
    assert.ok(e.RetryAfterMs > 0, 'throttling errors carry RetryAfterMs');
    await sleep(30);
    assert.strictEqual(messages(bystander).length, 3, 'the throttled message is not broadcast');

    // Another user is unaffected.
    send(bystander, { Action: 'SEND_MESSAGE', Content: 'hello' });
    assert.ok(await waitFor(() => messages(s1).length === 4));
  });
}

async function testSlowModeOverSocketExemptsModerators() {
  await withServer({ sendBurst: Infinity }, async ({ chatHub, connect, subscribed }) => {
    const arn = 'arn:ws:slow';
    await chatHub.setSlowMode(arn, 30);
    const viewer = connect(arn, 'viewer');
    const mod = connect(arn, 'mod', ['SEND_MESSAGE', 'DELETE_MESSAGE']);
    await Promise.all([viewer.openPromise, mod.openPromise]);
    assert.ok(await subscribed(arn, 2));

    send(viewer, { Action: 'SEND_MESSAGE', Content: 'v1' });
    send(mod, { Action: 'SEND_MESSAGE', Content: 'm1' });
    assert.ok(await waitFor(() => messages(viewer).length === 2));
    const slowBefore = await violations('slow_mode');
    send(viewer, { Action: 'SEND_MESSAGE', RequestId: 'v2', Content: 'v2' });
    send(mod, { Action: 'SEND_MESSAGE', Content: 'm2' });
    assert.ok(await waitFor(() => errors(viewer).length === 1 && messages(viewer).length === 3));
    const e = errors(viewer)[0];
    assert.strictEqual(e.ErrorCode, 429);
    assert.match(e.ErrorMessage, /slow mode/);
    assert.ok(e.RetryAfterMs > 29_000 && e.RetryAfterMs <= 30_000);
    assert.deepStrictEqual(messages(viewer).map((m) => m.Content), ['v1', 'm1', 'm2']);
    assert.strictEqual(await violations('slow_mode') - slowBefore, 1, 'slow_mode violation counted');
  });
}

async function testConnectionCapClosesOldestSocket() {
  await withServer({ maxConnectionsPerUser: 1 }, async ({ connect, subscribed }) => {
    const arn = 'arn:ws:conn';
    const connBefore = await violations('connections');
    const first = connect(arn, 'tabby');
    await first.openPromise;
    assert.ok(await subscribed(arn, 1));
    const second = connect(arn, 'tabby');
    await second.openPromise;
    const closed = await Promise.race([first.closedPromise, sleep(1500).then(() => null)]);
    assert.ok(closed, 'the older socket must be closed');
    assert.strictEqual(closed.code, 4029);
    assert.strictEqual(await violations('connections') - connBefore, 1, 'connections violation counted');
    assert.strictEqual(errors(first)[0] && errors(first)[0].ErrorCode, 429);
    assert.ok(await subscribed(arn, 1));
    send(second, { Action: 'SEND_MESSAGE', Content: 'still here' });
    assert.ok(await waitFor(() => messages(second).length === 1), 'the newest socket keeps working');
  });
}

async function testNonObjectJsonIsMalformed() {
  await withServer({}, async ({ connect, subscribed }) => {
    const arn = 'arn:ws:json';
    const ws = connect(arn, 'u');
    await ws.openPromise;
    assert.ok(await subscribed(arn, 1));
    const before = unhandled.length;
    ws.send('null');
    ws.send('42');
    assert.ok(await waitFor(() => errors(ws).length === 2));
    for (const e of errors(ws)) assert.deepStrictEqual(e, { Type: 'ERROR', ErrorCode: 400, ErrorMessage: 'invalid json' });
    await sleep(20);
    assert.strictEqual(unhandled.length, before, `unhandled rejection: ${unhandled.slice(before).map(String)}`);
    assert.strictEqual(ws.readyState, WebSocket.OPEN);
  });
}

async function main() {
  console.log('\n=== chat WS: frame size, content, rate, slow mode and connection limits ===');
  const tests = [
    ['a frame above maxPayload closes the socket with 1009', testOversizedFrameClosesSocket],
    ['over-long content, over-long reasons and missing ids get ERROR frames and are not fanned out', testContentAndReasonViolationsGetErrorFrames],
    ['a second socket for the same user shares the send allowance', testSecondSocketDoesNotMultiplyAllowance],
    ['slow mode refuses a viewer\'s second message and lets a moderator through', testSlowModeOverSocketExemptsModerators],
    ['past the per-user connection cap the oldest socket is closed with 4029', testConnectionCapClosesOldestSocket],
    ['JSON that is not an object gets the malformed-frame error without an unhandled rejection', testNonObjectJsonIsMalformed],
  ];
  let passed = 0;
  for (const [name, fn] of tests) if (await runTest(name, fn)) passed++;
  console.log(`\n${passed}/${tests.length} passed`);
  process.exit(passed === tests.length ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
