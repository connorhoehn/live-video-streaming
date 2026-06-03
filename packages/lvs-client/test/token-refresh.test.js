import test from 'node:test';
import assert from 'node:assert/strict';

import { WhipPublisher } from '../src/whip.js';
import { WhepSubscriber } from '../src/whep.js';
import { StageDiscovery } from '../src/discovery.js';
import { LvsClient } from '../src/client.js';
import {
  FakeRTCPeerConnection,
  FakeMediaStreamTrack,
  FakeWebSocket,
  makeFetchMock,
  fakeAnswerSdp,
  makeTestJwt,
} from './_mocks.js';

// ---------------------------------------------------------------------------
// WhipPublisher
// ---------------------------------------------------------------------------

test('WhipPublisher: getAuthToken is awaited before POST and DELETE; not opts.token', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([
    { url: /\/whip(\?|$)/, method: 'POST', status: 201, body: fakeAnswerSdp(['audio']), headers: { Location: '/api/channels/c1/whip/r1' } },
    { url: /\/whip\/r1$/, method: 'DELETE', status: 204, body: '' },
  ]);
  const calls = [];
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example',
    channelArn: 'c1',
    token: 'STATIC',
    getAuthToken: async () => { calls.push('called'); return 'FRESH-' + calls.length; },
    participantId: 'alice',
    tracks: [new FakeMediaStreamTrack('audio')],
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await pub.start();
  await pub.stop();
  assert.equal(calls.length, 2);
  assert.equal(fetch.calls[0].init.headers['Authorization'], 'Bearer FRESH-1');
  assert.equal(fetch.calls[1].init.headers['Authorization'], 'Bearer FRESH-2');
});

test('WhipPublisher: opts.token still used when getAuthToken omitted (back-compat)', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([
    { url: /\/whip(\?|$)/, method: 'POST', status: 201, body: fakeAnswerSdp(['audio']), headers: { Location: '/r' } },
  ]);
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example',
    channelArn: 'c1',
    token: 'STATIC',
    participantId: 'alice',
    tracks: [new FakeMediaStreamTrack('audio')],
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await pub.start();
  assert.equal(fetch.calls[0].init.headers['Authorization'], 'Bearer STATIC');
});

test('WhipPublisher: getAuthToken returning empty string surfaces as start() rejection', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([
    { url: /\/whip(\?|$)/, method: 'POST', status: 201, body: fakeAnswerSdp(['audio']), headers: { Location: '/r' } },
  ]);
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example',
    channelArn: 'c1',
    token: 'STATIC',
    getAuthToken: async () => '',
    participantId: 'alice',
    tracks: [new FakeMediaStreamTrack('audio')],
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await assert.rejects(() => pub.start(), /getAuthToken returned an empty token/);
  assert.equal(fetch.calls.length, 0);
});

// ---------------------------------------------------------------------------
// WhepSubscriber
// ---------------------------------------------------------------------------

test('WhepSubscriber: getAuthToken is awaited before POST and DELETE', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([
    { url: /\/whep/, method: 'POST', status: 201, body: fakeAnswerSdp(['video']), headers: { Location: '/api/channels/c1/whep/r2' } },
    { url: /\/whep\/r2$/, method: 'DELETE', status: 204, body: '' },
  ]);
  let n = 0;
  const sub = new WhepSubscriber({
    httpOrigin: 'https://lvs.example',
    channelArn: 'c1',
    token: 'STATIC',
    getAuthToken: () => 'FRESH-' + (++n),
    targetParticipantId: 'bob',
    kinds: 'video',
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await sub.start();
  await sub.stop();
  assert.equal(n, 2);
  assert.equal(fetch.calls[0].init.headers['Authorization'], 'Bearer FRESH-1');
  assert.equal(fetch.calls[1].init.headers['Authorization'], 'Bearer FRESH-2');
});

// ---------------------------------------------------------------------------
// StageDiscovery
// ---------------------------------------------------------------------------

test('StageDiscovery: subscribe-channel frame carries token resolved at connect-time', async () => {
  FakeWebSocket.reset();
  let n = 0;
  const disc = new StageDiscovery({
    httpOrigin: 'https://lvs.example',
    channelArn: 'c1',
    token: 'STATIC',
    getAuthToken: async () => 'FRESH-' + (++n),
    participantId: 'alice',
    WebSocketImpl: FakeWebSocket,
  });
  await disc.start();
  assert.equal(FakeWebSocket.instances.length, 1);
  const ws = FakeWebSocket.instances[0];
  assert.equal(ws.sent.length, 1);
  const frame = JSON.parse(ws.sent[0]);
  assert.equal(frame.type, 'subscribe-channel');
  assert.equal(frame.token, 'FRESH-1');
  disc.stop();
});

test('StageDiscovery: each auto-reconnect resolves a fresh token', async () => {
  FakeWebSocket.reset();
  let n = 0;
  const disc = new StageDiscovery({
    httpOrigin: 'https://lvs.example',
    channelArn: 'c1',
    token: 'STATIC',
    getAuthToken: async () => 'FRESH-' + (++n),
    participantId: 'alice',
    WebSocketImpl: FakeWebSocket,
    reconnectMs: 1,
  });
  await disc.start();
  // Force reconnect.
  FakeWebSocket.instances[0].close();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(FakeWebSocket.instances.length, 2);
  const frame2 = JSON.parse(FakeWebSocket.instances[1].sent[0]);
  assert.equal(frame2.token, 'FRESH-2');
  disc.stop();
});

// ---------------------------------------------------------------------------
// LvsClient passthrough
// ---------------------------------------------------------------------------

test('LvsClient: getAuthToken threads to discovery + publishers + subscribers', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const token = makeTestJwt({ channelArn: 'c1', participantId: 'alice', exp: Math.floor(Date.now() / 1000) + 3600 });
  let n = 0;
  const fetch = makeFetchMock([
    { url: /\/whip(\?|$)/, method: 'POST', status: 201, body: fakeAnswerSdp(['audio']), headers: { Location: '/r1' } },
    { url: /\/r1$/, method: 'DELETE', status: 204, body: '' },
  ]);

  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token,
    getAuthToken: async () => 'FRESH-' + (++n),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
  });
  await client.connect();
  // WS subscribe used the hook
  const wsFrame = JSON.parse(FakeWebSocket.instances[0].sent[0]);
  assert.equal(wsFrame.token, 'FRESH-1');

  // WHIP publish uses the hook
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio') });
  assert.equal(fetch.calls[0].init.headers['Authorization'], 'Bearer FRESH-2');

  await client.leave();
  client.destroy();
});

test('LvsClient: omitting getAuthToken keeps static token contract (back-compat)', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const token = makeTestJwt({ channelArn: 'c1', participantId: 'alice', exp: Math.floor(Date.now() / 1000) + 3600 });
  const fetch = makeFetchMock([
    { url: /\/whip(\?|$)/, method: 'POST', status: 201, body: fakeAnswerSdp(['audio']), headers: { Location: '/r1' } },
  ]);
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token,
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
  });
  await client.connect();
  await client.publishCamera({ audio: new FakeMediaStreamTrack('audio') });
  // Header carries the raw JWT, unchanged.
  assert.equal(fetch.calls[0].init.headers['Authorization'], `Bearer ${token}`);
  client.destroy();
});
