// The stage socket's application close codes (src/ws/stageWsServer.js):
// 4403 (token for another channel, or a denylisted participant, on
// subscribe) and 4410 (kicked while connected) are final: the client must
// not reconnect, and reports a typed outcome. 4401 (missing or invalid
// token) is retried once with a fresh token when a token provider exists,
// and is final otherwise.
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import { StageDiscovery, STAGE_CLOSE_CODES } from '../src/discovery.js';
import {
  FakeRTCPeerConnection,
  FakeWebSocket,
  makeFetchMock,
  makeTestJwt,
} from './_mocks.js';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

/** A socket that answers subscribe-channel with an error frame and `code`, as the server does. */
function refusingSocket(code, message) {
  return class extends FakeWebSocket {
    send(data) {
      this.sent.push(data);
      queueMicrotask(() => {
        this._deliver({ type: 'error', code: code === 4401 ? 401 : 403, message });
        this._serverClose(code, code === 4401 ? 'unauthorized' : 'forbidden');
      });
    }
  };
}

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

test('STAGE_CLOSE_CODES names the server\'s close codes', () => {
  assert.deepEqual({ ...STAGE_CLOSE_CODES }, { GOING_AWAY: 1001, UNAUTHORIZED: 4401, FORBIDDEN: 4403, KICKED: 4410 });
});

test('StageDiscovery: 4410 while subscribed ends the session as kicked, with no reconnect and no outage', async () => {
  const d = discovery();
  const events = [];
  d.on('terminated', (e) => events.push(['terminated', e]));
  d.on('transport', (s) => events.push(['transport', s]));
  d.on('error', (e) => events.push(['error', e && e.message]));
  await d.start();
  FakeWebSocket.instances[0]._serverClose(4410, 'kicked');
  await tick(50);
  assert.deepEqual(events, [['terminated', { outcome: 'kicked', code: 4410, reason: 'kicked' }]]);
  assert.equal(FakeWebSocket.instances.length, 1, 'no reconnect');
  d.stop();
});

test('StageDiscovery: 4403 on subscribe rejects start() with a typed error and never reconnects', async () => {
  const d = discovery({ WebSocketImpl: refusingSocket(4403, 'denylisted') });
  const terminated = [];
  d.on('terminated', (e) => terminated.push(e));
  d.on('error', () => {});
  const err = await d.start().catch((e) => e);
  assert.equal(err.code, 'LVS_STAGE_FORBIDDEN');
  assert.equal(err.closeCode, 4403);
  assert.deepEqual(terminated, [{ outcome: 'forbidden', code: 4403, reason: 'forbidden' }]);
  await tick(50);
  assert.equal(FakeWebSocket.instances.length, 1, 'no reconnect');
  d.stop();
});

test('StageDiscovery: 4401 without a token provider is final', async () => {
  const d = discovery({ WebSocketImpl: refusingSocket(4401, 'invalid token') });
  d.on('error', () => {});
  const terminated = [];
  d.on('terminated', (e) => terminated.push(e));
  const err = await d.start().catch((e) => e);
  assert.equal(err.code, 'LVS_AUTH_REJECTED');
  assert.equal(err.closeCode, 4401);
  assert.deepEqual(terminated.map((t) => t.outcome), ['unauthorized']);
  await tick(50);
  assert.equal(FakeWebSocket.instances.length, 1);
  d.stop();
});

test('StageDiscovery: 4401 with a token provider refreshes once and retries; a second 4401 is final', async () => {
  let calls = 0;
  const d = discovery({ WebSocketImpl: refusingSocket(4401, 'invalid token'), getAuthToken: async () => { calls++; return `tok${calls}`; } });
  d.on('error', () => {});
  const terminated = [];
  d.on('terminated', (e) => terminated.push(e));
  await d.start().catch(() => {});
  await tick(50);
  assert.equal(FakeWebSocket.instances.length, 2, 'one retry');
  assert.equal(calls, 2, 'with a freshly fetched token');
  assert.equal(JSON.parse(FakeWebSocket.instances[1].sent[0]).token, 'tok2');
  assert.deepEqual(terminated.map((t) => t.outcome), ['unauthorized']);
  await tick(50);
  assert.equal(FakeWebSocket.instances.length, 2);
  d.stop();
});

test('StageDiscovery: a 4401 retry that subscribes resets the allowance for a later 4401', async () => {
  let calls = 0;
  // First socket refused with 4401, second accepted, third (after a drop) refused, fourth accepted.
  const Refuse = refusingSocket(4401, 'invalid token');
  const plan = [Refuse, FakeWebSocket, Refuse, FakeWebSocket];
  const Planned = function PlannedSocket(url) { return new (plan.shift() || FakeWebSocket)(url); };
  const d = discovery({ WebSocketImpl: Planned, getAuthToken: async () => { calls++; return `tok${calls}`; } });
  d.on('error', () => {});
  const terminated = [];
  d.on('terminated', (e) => terminated.push(e));
  await d.start().catch(() => {});
  await tick(30);
  assert.equal(FakeWebSocket.instances.length, 2);
  FakeWebSocket.instances[1]._serverClose(1006, '');
  await tick(60);
  assert.equal(FakeWebSocket.instances.length, 4);
  assert.deepEqual(terminated, []);
  d.stop();
});

test('StageDiscovery: other closes still reconnect', async () => {
  const d = discovery();
  await d.start();
  FakeWebSocket.instances[0]._serverClose(1006, '');
  await tick(30);
  assert.equal(FakeWebSocket.instances.length, 2);
  d.stop();
});

function makeClient(extra = {}) {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  return new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: makeFetchMock([]),
    audioLevelHz: 0,
    qualityHz: 0,
    ...extra,
  });
}

test('LvsClient: kicked while connected → stageClosed { outcome: kicked }, LVS_KICKED error, state failed, no reconnect', async () => {
  const client = makeClient();
  const seen = [];
  client.on('stageClosed', (e) => seen.push(['stageClosed', e]));
  client.on('error', (e) => seen.push(['error', e.code, e.closeCode]));
  client.on('connectionStateChanged', (s) => seen.push(['state', s]));
  await client.connect();
  seen.length = 0;
  FakeWebSocket.instances[0]._serverClose(4410, 'kicked');
  await tick(50);
  assert.deepEqual(seen, [
    ['stageClosed', { outcome: 'kicked', code: 4410, reason: 'kicked' }],
    ['error', 'LVS_KICKED', 4410],
    ['state', 'failed'],
  ]);
  assert.equal(FakeWebSocket.instances.length, 1);
  await client.leave();
});

test('LvsClient: a 4403 subscribe refusal rejects connect() with LVS_STAGE_FORBIDDEN and does not retry', async () => {
  const client = makeClient({ WebSocketImpl: refusingSocket(4403, 'arn mismatch') });
  const closedEvents = [];
  client.on('stageClosed', (e) => closedEvents.push(e.outcome));
  client.on('error', () => {});
  const err = await client.connect().catch((e) => e);
  assert.equal(err.code, 'LVS_STAGE_FORBIDDEN');
  assert.deepEqual(closedEvents, ['forbidden']);
  assert.equal(client.connectionState, 'disconnected');
  await tick(50);
  assert.equal(FakeWebSocket.instances.length, 1);
});
