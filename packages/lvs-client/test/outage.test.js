// 0.4.6 — an SFU outage mid-call is 'reconnecting', then a rejoinable
// 'failed' (code LVS_UNREACHABLE), never an `error` from the stage socket.
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import { StageDiscovery } from '../src/discovery.js';
import {
  FakeRTCPeerConnection,
  FakeWebSocket,
  FakeMediaStreamTrack,
  makeFetchMock,
  makeTestJwt,
  fakeAnswerSdp,
} from './_mocks.js';

const tick = (ms) => new Promise((r) => setTimeout(r, ms));

/** A socket that fails to open (the SFU's port refuses). */
class RefusingWebSocket extends FakeWebSocket {
  constructor(url) {
    super(url);
    this.onopen = null;
    queueMicrotask(() => {
      this.readyState = 3;
      if (this.onerror) this.onerror(new Error('ECONNREFUSED'));
      if (this.onclose) this.onclose();
    });
  }
  set onopen(_v) { /* never opens */ }
  get onopen() { return null; }
}

function makeClient(opts = {}) {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const fetch = makeFetchMock([
    { url: /\/whip(\?|$)/, method: 'POST', status: 201, body: fakeAnswerSdp(['audio', 'video']), headers: { Location: '/api/channels/arn:c1/whip/abc' } },
    { url: /\/whip\/|\/whep\//, method: 'DELETE', status: 204, body: '' },
  ]);
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    qualityHz: 0,
    ...opts,
  });
  return client;
}

test('StageDiscovery: after the first subscribed, a dropped socket is transport down/up, not error', async () => {
  FakeWebSocket.reset();
  const d = new StageDiscovery({ httpOrigin: 'https://lvs.example', channelArn: 'arn:c1', token: 'tok', participantId: 'alice', WebSocketImpl: FakeWebSocket, reconnectMs: 5 });
  const events = [];
  d.on('transport', (s) => events.push(s));
  d.on('error', (e) => events.push(`error:${e && e.message}`));
  await d.start();
  FakeWebSocket.instances[0].close();
  assert.deepEqual(events, ['down']);
  await tick(30);
  assert.deepEqual(events, ['down', 'up'], 're-subscribe ends the outage');
  d.stop();
});

test('StageDiscovery: refused reconnects during an outage emit no error and keep retrying', async () => {
  FakeWebSocket.reset();
  const d = new StageDiscovery({ httpOrigin: 'https://lvs.example', channelArn: 'arn:c1', token: 'tok', participantId: 'alice', WebSocketImpl: FakeWebSocket, reconnectMs: 5 });
  const events = [];
  d.on('transport', (s) => events.push(s));
  d.on('error', (e) => events.push('error'));
  await d.start();
  d._WS = RefusingWebSocket;
  FakeWebSocket.instances[0].close();
  await tick(40);
  assert.ok(FakeWebSocket.instances.length >= 3, `retried (${FakeWebSocket.instances.length} sockets)`);
  assert.deepEqual(events, ['down'], 'no error while the SFU refuses');
  d._WS = FakeWebSocket;
  await tick(30);
  assert.deepEqual(events, ['down', 'up']);
  d.stop();
});

test('StageDiscovery: a failing token refresh during an outage keeps retrying without error', async () => {
  FakeWebSocket.reset();
  let fail = false;
  const d = new StageDiscovery({ httpOrigin: 'https://lvs.example', channelArn: 'arn:c1', token: 'tok', participantId: 'alice', WebSocketImpl: FakeWebSocket, reconnectMs: 5, getAuthToken: async () => { if (fail) throw new Error('platform-api down'); return 'tok'; } });
  const events = [];
  d.on('transport', (s) => events.push(s));
  d.on('error', () => events.push('error'));
  await d.start();
  fail = true;
  FakeWebSocket.instances[0].close();
  await tick(30);
  fail = false;
  await tick(30);
  assert.deepEqual(events, ['down', 'up']);
  d.stop();
});

test('LvsClient: stage outage → reconnecting → back to connected when it re-subscribes in time', async () => {
  const client = makeClient({ outageGraceMs: 200 });
  const states = [];
  const errors = [];
  client.on('connectionStateChanged', (s) => states.push(s));
  client.on('error', (e) => errors.push(e));
  await client.connect();
  client._discovery._reconnectMs = 5;
  FakeWebSocket.instances[0].close();
  assert.equal(client.connectionState, 'reconnecting');
  await tick(40);
  assert.equal(client.connectionState, 'connected');
  await tick(250);
  assert.equal(client.connectionState, 'connected', 'the grace timer was cancelled');
  assert.equal(errors.length, 0);
  assert.deepEqual(states, ['connecting', 'connected', 'reconnecting', 'connected']);
  await client.leave();
});

test('LvsClient: an outage past the grace fails the client with a rejoinable LVS_UNREACHABLE error', async () => {
  const client = makeClient({ outageGraceMs: 60 });
  const errors = [];
  client.on('error', (e) => errors.push(e));
  await client.connect();
  client._discovery._reconnectMs = 5;
  client._discovery._WS = RefusingWebSocket;
  FakeWebSocket.instances[0].close();
  assert.equal(client.connectionState, 'reconnecting');
  await tick(120);
  assert.equal(client.connectionState, 'failed');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'LVS_UNREACHABLE');
  await client.leave();
  assert.equal(client.connectionState, 'disconnected');
});

test('LvsClient: the camera publisher transport dropping is the same outage; reconnecting only while it lasts', async () => {
  const client = makeClient({ outageGraceMs: 80 });
  const errors = [];
  client.on('error', (e) => errors.push(e));
  await client.connect();
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio'), video: new FakeMediaStreamTrack('video') });
  const pc = client._cameraPublisher.pc;
  const fire = (st) => { pc.connectionState = st; for (const h of pc._listeners.get('connectionstatechange') ?? []) h(); };
  fire('disconnected');
  assert.equal(client.connectionState, 'reconnecting');
  fire('connected');
  assert.equal(client.connectionState, 'connected');
  fire('failed');
  await tick(120);
  assert.equal(client.connectionState, 'failed');
  assert.equal(errors[0].code, 'LVS_UNREACHABLE');
  await client.leave();
});
