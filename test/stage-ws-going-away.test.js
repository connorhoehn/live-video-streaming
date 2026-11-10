/**
 * Stage WS drain notice — src/ws/stageWsServer.js notifyGoingAway() and
 * closeAllForDrain(), used by the pod drain (src/cluster/lifecycle.js).
 *
 *   - subscribed sockets receive { type: 'server.going-away', reason:
 *     'draining', reconnect: true, retryAfterMs } and stay open
 *   - sockets that never subscribed get nothing
 *   - closeAllForDrain() closes every socket with 1001 (Going Away)
 *
 * Run: node --test test/stage-ws-going-away.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const { describe, it } = require('node:test');
const { WebSocket } = require('ws');

const StreamEventsHub = require('../src/ws/streamEvents');
const stageWsServer = require('../src/ws/stageWsServer');
const pt = require('../src/auth/participantTokens');

function open(port, arn) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/channels/${encodeURIComponent(arn)}/ws`);
  const messages = [];
  ws.on('message', (raw) => { try { messages.push(JSON.parse(raw.toString())); } catch (_) { /* */ } });
  return { ws, messages, opened: new Promise((r) => ws.once('open', r)) };
}

async function waitFor(pred, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const v = pred();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('timed out');
}

describe('stage WS drain notice', () => {
  it('tells subscribed clients to reconnect, then closes with 1001', async () => {
    const arn = 'arn:test:going-away';
    const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
    const wss = stageWsServer.attach(httpServer, { streamEventsHub: new StreamEventsHub() });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const { port } = httpServer.address();

    const sub = open(port, arn);
    const idle = open(port, arn);
    await Promise.all([sub.opened, idle.opened]);
    sub.ws.send(JSON.stringify({
      type: 'subscribe-channel', channelArn: arn, participantId: 'p-1',
      token: pt.sign({ arn, role: 'subscriber' }),
    }));
    await waitFor(() => sub.messages.find((m) => m.type === 'subscribed'));

    const notified = stageWsServer.notifyGoingAway({ retryAfterMs: 1500 });
    assert.strictEqual(notified, 1, 'only the subscribed socket is notified');

    const frame = await waitFor(() => sub.messages.find((m) => m.type === stageWsServer.GOING_AWAY_FRAME_TYPE));
    assert.strictEqual(frame.type, 'server.going-away');
    assert.strictEqual(frame.reason, 'draining');
    assert.strictEqual(frame.reconnect, true);
    assert.strictEqual(frame.retryAfterMs, 1500);
    assert.ok(frame.occurredAt);
    assert.strictEqual(sub.ws.readyState, WebSocket.OPEN, 'socket stays open after the notice');
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(!idle.messages.some((m) => m.type === 'server.going-away'), 'unsubscribed socket got nothing');

    const closes = [sub, idle].map(({ ws }) => new Promise((r) => ws.once('close', (code) => r(code))));
    assert.strictEqual(stageWsServer.closeAllForDrain(), 2);
    assert.deepStrictEqual(await Promise.all(closes), [1001, 1001]);

    await new Promise((r) => wss.close(r));
    await new Promise((r) => httpServer.close(r));
  });
});
