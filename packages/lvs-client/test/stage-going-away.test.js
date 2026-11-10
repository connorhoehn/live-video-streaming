// A draining LVS pod sends `server.going-away` on every stage socket
// ({ type, reason: 'draining', reconnect: true, retryAfterMs }), then closes
// them with 1001. The SDK treats that as a planned move: it tells the app,
// waits retryAfterMs plus jitter, re-subscribes on a fresh socket, and never
// reports an outage or an error for it.
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import { StageDiscovery, goingAwayDelayMs } from '../src/discovery.js';
import {
  FakeRTCPeerConnection,
  FakeWebSocket,
  makeFetchMock,
  makeTestJwt,
} from './_mocks.js';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));
const GOING_AWAY = { type: 'server.going-away', reason: 'draining', reconnect: true, retryAfterMs: 20, occurredAt: '2026-11-09T00:00:00.000Z' };

function discovery(extra = {}) {
  FakeWebSocket.reset();
  return new StageDiscovery({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    WebSocketImpl: FakeWebSocket,
    reconnectMs: 5,
    random: () => 0,
    ...extra,
  });
}

test('goingAwayDelayMs: server hint plus bounded jitter, defensive about the hint', () => {
  assert.equal(goingAwayDelayMs(1000, () => 0), 1000);
  assert.equal(goingAwayDelayMs(1000, () => 1), 1500, 'jitter is at most half the hint');
  assert.equal(goingAwayDelayMs(0, () => 1), 250, 'a zero hint still spreads reconnects');
  assert.equal(goingAwayDelayMs(undefined, () => 0), 1000, 'missing hint → default');
  assert.equal(goingAwayDelayMs(-5, () => 0), 1000, 'negative hint → default');
  assert.equal(goingAwayDelayMs('abc', () => 0), 1000, 'non-numeric hint → default');
  assert.equal(goingAwayDelayMs(10 * 60 * 1000, () => 0), 30000, 'absurd hint is capped');
  const d = goingAwayDelayMs(1000);
  assert.ok(d >= 1000 && d <= 1500);
});

test('StageDiscovery: going-away moves to a new socket after the delay, with no transport down or error', async () => {
  const d = discovery();
  const events = [];
  d.on('going-away', (e) => events.push(['going-away', e]));
  d.on('transport', (s) => events.push(['transport', s]));
  d.on('error', (e) => events.push(['error', e && e.message]));
  await d.start();
  const first = FakeWebSocket.instances[0];
  first._deliver({ ...GOING_AWAY, eventId: 'e-7' });

  assert.deepEqual(events, [['going-away', { reason: 'draining', reconnect: true, retryAfterMs: 20, reconnectInMs: 20 }]]);
  await tick(5);
  assert.equal(FakeWebSocket.instances.length, 1, 'stays on the old socket until the delay passes');
  assert.notEqual(first.readyState, 3);

  await tick(300);
  assert.equal(first.readyState, 3, 'old socket closed by the client');
  assert.equal(FakeWebSocket.instances.length, 2, 'one new socket, not a retry storm');
  const resub = JSON.parse(FakeWebSocket.instances[1].sent[0]);
  assert.equal(resub.type, 'subscribe-channel');
  assert.equal(resub.lastEventId, 'e-7', 'the new pod is asked to replay the gap');
  assert.deepEqual(events.map((e) => e[0]), ['going-away']);
  d.stop();
});

test('StageDiscovery: the pod closing first (1001) during the wait is still a planned move', async () => {
  const d = discovery();
  const events = [];
  d.on('transport', (s) => events.push(s));
  d.on('error', () => events.push('error'));
  await d.start();
  FakeWebSocket.instances[0]._deliver(GOING_AWAY);
  FakeWebSocket.instances[0].close(); // the server's closeAllForDrain()
  await tick(5);
  assert.equal(FakeWebSocket.instances.length, 1, 'waits for the move timer instead of reconnecting to the draining pod at once');
  await tick(300);
  assert.equal(FakeWebSocket.instances.length, 2);
  assert.deepEqual(events, []);
  d.stop();
});

test('StageDiscovery: if the replacement socket fails, that is reported as an outage', async () => {
  const d = discovery();
  const events = [];
  d.on('transport', (s) => events.push(s));
  d.on('error', () => events.push('error'));
  await d.start();
  FakeWebSocket.instances[0]._deliver(GOING_AWAY);
  // Every pod refuses from here on.
  d._WS = class extends FakeWebSocket {
    constructor(url) {
      super(url);
      queueMicrotask(() => { this.readyState = 3; if (this.onclose) this.onclose(); });
    }
    send() {}
  };
  await tick(320);
  assert.deepEqual(events.slice(0, 1), ['down'], 'failed move → transport down, normal outage handling');
  assert.ok(!events.includes('error'));
  d.stop();
});

test('StageDiscovery: reconnect:false is reported but not acted on', async () => {
  const d = discovery();
  const seen = [];
  d.on('going-away', (e) => seen.push(e));
  await d.start();
  FakeWebSocket.instances[0]._deliver({ type: 'server.going-away', reason: 'draining', reconnect: false });
  await tick(300);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].reconnect, false);
  assert.equal(seen[0].reconnectInMs, null);
  assert.equal(FakeWebSocket.instances.length, 1, 'no move');
  assert.notEqual(FakeWebSocket.instances[0].readyState, 3);
  d.stop();
});

test('StageDiscovery: stop() during the wait cancels the move', async () => {
  const d = discovery();
  await d.start();
  FakeWebSocket.instances[0]._deliver(GOING_AWAY);
  d.stop();
  await tick(300);
  assert.equal(FakeWebSocket.instances.length, 1);
});

test('LvsClient: emits serverGoingAway, stays connected, no error, and re-subscribes', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: makeFetchMock([]),
    audioLevelHz: 0,
    qualityHz: 0,
  });
  const seen = [];
  client.on('serverGoingAway', (e) => seen.push(['goingAway', e.reason, e.reconnect]));
  client.on('connectionStateChanged', (s) => seen.push(['state', s]));
  client.on('error', (e) => seen.push(['error', e && e.message]));
  client.on('message', (m) => seen.push(['message', m.type]));
  await client.connect();
  seen.length = 0;
  FakeWebSocket.instances[0]._deliver({ ...GOING_AWAY, retryAfterMs: 0 });
  await tick(400);
  assert.deepEqual(seen, [['goingAway', 'draining', true]]);
  assert.equal(client.connectionState, 'connected');
  assert.equal(FakeWebSocket.instances.length, 2);
  await client.leave();
});
