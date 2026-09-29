// 0.5.0 — the camera publishes simulcast layers; subscribers pick a layer at
// POST (Prefer-Layer) and change it live (POST <resource>/layers).
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import { WhipPublisher, DEFAULT_SIMULCAST_ENCODINGS, simulcastEncodingsFor } from '../src/whip.js';
import { WhepSubscriber } from '../src/whep.js';
import {
  FakeRTCPeerConnection,
  FakeWebSocket,
  FakeMediaStreamTrack,
  makeFetchMock,
  makeTestJwt,
  fakeAnswerSdp,
  makeResponse,
} from './_mocks.js';

test('WhipPublisher with simulcast: video goes out as one sendonly transceiver with the rid ladder, audio as a plain track', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{ url: /\/whip/, method: 'POST', status: 201, body: fakeAnswerSdp(['audio', 'video']), headers: { Location: '/r/1' } }]);
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example', channelArn: 'arn:c1', token: 't', participantId: 'alice',
    tracks: [new FakeMediaStreamTrack('audio'), new FakeMediaStreamTrack('video')],
    simulcast: true, RTCPeerConnectionImpl: FakeRTCPeerConnection, fetchImpl: fetch,
  });
  await pub.start();
  const trs = pub.pc.getTransceivers();
  assert.deepEqual(trs.map((t) => t.kind), ['audio', 'video'], 'm-lines keep audio, video order');
  const video = trs[1];
  assert.equal(video.direction, 'sendonly');
  // A 640×480 capture (the fake track reports no size → assumed 640×480)
  // carries two layers: half and full, lowest first.
  assert.deepEqual(video.sendEncodings.map((e) => e.rid), ['h', 'f'], 'lowest layer first');
  assert.deepEqual(video.sendEncodings.map((e) => e.scaleResolutionDownBy), [2, 1]);
  assert.ok(video.sendEncodings.every((e) => e.scalabilityMode === 'L1T1'), 'one temporal layer');
  assert.equal(DEFAULT_SIMULCAST_ENCODINGS.length, 3);
  // replaceTrack still reaches the simulcast sender (effects swap).
  const next = new FakeMediaStreamTrack('video');
  assert.equal(pub.replaceTrack('video', next), true);
});

test('simulcastEncodingsFor fits the ladder to the capture: 3 layers from 960×540, 2 from 480×270, none below — full resolution always on top', () => {
  assert.deepEqual(simulcastEncodingsFor(1280, 720).map((e) => [e.rid, e.scaleResolutionDownBy]), [['q', 4], ['h', 2], ['f', 1]]);
  assert.deepEqual(simulcastEncodingsFor(640, 480).map((e) => [e.rid, e.scaleResolutionDownBy]), [['h', 2], ['f', 1]]);
  assert.equal(simulcastEncodingsFor(320, 240), null);
});

test('WhipPublisher without simulcast publishes exactly as before (addTrack, no encodings)', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{ url: /\/whip/, method: 'POST', status: 201, body: fakeAnswerSdp(['video']), headers: { Location: '/r/1' } }]);
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example', channelArn: 'arn:c1', token: 't', participantId: 'alice',
    tracks: [new FakeMediaStreamTrack('video')], simulcast: false,
    RTCPeerConnectionImpl: FakeRTCPeerConnection, fetchImpl: fetch,
  });
  await pub.start();
  const [tr] = pub.pc.getTransceivers();
  assert.equal(tr.direction, 'sendrecv');
  assert.equal(tr.sendEncodings, null);
});

test('WhepSubscriber sends Prefer-Layer on the POST and changes it live via <resource>/layers', async () => {
  FakeRTCPeerConnection.reset();
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body });
    if (/\/layers$/.test(String(url))) return makeResponse({ status: 200, body: JSON.stringify({ applied: 1 }) });
    return makeResponse({ status: 201, body: fakeAnswerSdp(['audio', 'video']), headers: { Location: '/api/channels/arn%3Ac1/whep/sub-1' } });
  };
  const sub = new WhepSubscriber({
    httpOrigin: 'https://lvs.example', channelArn: 'arn:c1', token: 't', targetParticipantId: 'bob',
    preferLayer: { spatialLayer: 0 }, RTCPeerConnectionImpl: FakeRTCPeerConnection, fetchImpl: fetch,
  });
  await sub.start();
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].headers['Prefer-Layer'], 'spatial=0');
  assert.equal(await sub.setPreferredLayers({ spatialLayer: 2 }), true);
  const live = calls[1];
  assert.equal(live.url, 'https://lvs.example/api/channels/arn%3Ac1/whep/sub-1/layers');
  assert.equal(live.method, 'POST');
  assert.deepEqual(JSON.parse(live.body), { spatialLayer: 2 });
  assert.equal(live.headers.Authorization, 'Bearer t');
});

test('LvsClient.setPreferredVideoLayers: every live CAMERA subscription, never a screen share; later subscriptions start on it', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers || {}, body: init.body });
    if (/\/layers$/.test(String(url))) return makeResponse({ status: 200, body: JSON.stringify({ applied: 1 }) });
    const id = `sub-${calls.length}`;
    return makeResponse({ status: 201, body: fakeAnswerSdp(['audio', 'video']), headers: { Location: `/api/channels/arn%3Ac1/whep/${id}` } });
  };
  const client = new LvsClient({
    endpoint: 'https://lvs.example', token: makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection, WebSocketImpl: FakeWebSocket, fetchImpl: fetch,
    audioLevelHz: 0, qualityHz: 0,
  });
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-bob', kind: 'video' });
  ws._deliver({ type: 'producer.added', participantId: 'bob:screen', producerId: 'p-bob-screen', kind: 'video' });
  await new Promise((r) => setTimeout(r, 30));
  const posts = calls.filter((c) => c.method === 'POST' && /\/whep\?/.test(c.url));
  assert.equal(posts.length, 2);
  assert.ok(posts.every((c) => !c.headers['Prefer-Layer']), 'no preference yet: SFU default');

  assert.equal(await client.setPreferredVideoLayers({ spatialLayer: 0 }), 1);
  const layerCalls = calls.filter((c) => /\/layers$/.test(c.url));
  assert.equal(layerCalls.length, 1, 'the camera subscription only');
  assert.deepEqual(JSON.parse(layerCalls[0].body), { spatialLayer: 0 });

  ws._deliver({ type: 'producer.added', participantId: 'carol', producerId: 'p-carol', kind: 'video' });
  await new Promise((r) => setTimeout(r, 30));
  const carolPost = calls.filter((c) => c.method === 'POST' && /\/whep\?/.test(c.url)).at(-1);
  assert.equal(carolPost.headers['Prefer-Layer'], 'spatial=0', 'a later camera subscription starts on the layer');

  // Back to the highest.
  await client.setPreferredVideoLayers(null);
  const last = calls.filter((c) => /\/layers$/.test(c.url)).slice(-2).map((c) => JSON.parse(c.body));
  assert.deepEqual(last, [{ spatialLayer: 31 }, { spatialLayer: 31 }]);
  await client.leave();
});
