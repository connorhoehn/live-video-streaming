import test from 'node:test';
import assert from 'node:assert/strict';

import { WhipPublisher } from '../src/whip.js';
import {
  FakeRTCPeerConnection,
  FakeMediaStreamTrack,
  makeFetchMock,
  fakeAnswerSdp,
} from './_mocks.js';

test('WhipPublisher POSTs SDP to /api/channels/:arn/whip with Bearer token', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{
    url: /\/api\/channels\/[^/]+\/whip$/,
    method: 'POST',
    status: 201,
    body: fakeAnswerSdp(['audio', 'video']),
    headers: { Location: '/api/channels/arn:c1/whip/abc123' },
  }]);
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    tracks: [new FakeMediaStreamTrack('audio'), new FakeMediaStreamTrack('video')],
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  const pc = await pub.start();
  assert.equal(pub.state, 'open');
  assert.equal(pub.resourceUrl, 'https://lvs.example/api/channels/arn:c1/whip/abc123');
  assert.equal(fetch.calls.length, 1);
  const call = fetch.calls[0];
  assert.equal(call.url, 'https://lvs.example/api/channels/arn%3Ac1/whip');
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers['Content-Type'], 'application/sdp');
  assert.equal(call.init.headers['Authorization'], 'Bearer tok');
  assert.ok(call.init.body.includes('m=audio'));
  assert.ok(call.init.body.includes('m=video'));
  // Two senders, one per track.
  assert.equal(pc.getSenders().length, 2);
});

test('WhipPublisher screen-share carries :screen suffix in participantId (wire), not in SDK surface', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{
    url: /\/whip$/,
    status: 201,
    body: fakeAnswerSdp(['video']),
    headers: { Location: '/abc' },
  }]);
  // The CLIENT layer composes the :screen sub-pid; WhipPublisher takes the wire id as given.
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice:screen',
    tracks: [new FakeMediaStreamTrack('video')],
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await pub.start();
  assert.equal(pub.state, 'open');
  // The wire URL is channel-scoped — :screen routing happens server-side via participant id, not URL.
  assert.equal(fetch.calls[0].url, 'https://lvs.example/api/channels/arn%3Ac1/whip');
});

test('WhipPublisher.stop() DELETEs the resource URL and closes pc', async () => {
  FakeRTCPeerConnection.reset();
  let sawDelete = false;
  const fetch = async (url, init = {}) => {
    if ((init.method || 'GET') === 'DELETE') {
      sawDelete = true;
      assert.equal(url, 'https://lvs.example/api/channels/arn%3Ac1/whip/abc');
      assert.equal(init.headers['Authorization'], 'Bearer tok');
      return { ok: true, status: 204, statusText: 'No Content', headers: { get: () => null }, text: async () => '' };
    }
    return {
      ok: true, status: 201, statusText: 'Created',
      headers: { get: (k) => k.toLowerCase() === 'location' ? '/api/channels/arn:c1/whip/abc' : null },
      text: async () => fakeAnswerSdp(['audio']),
    };
  };
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    tracks: [new FakeMediaStreamTrack('audio')],
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  const pc = await pub.start();
  await pub.stop();
  assert.ok(sawDelete);
  assert.equal(pub.state, 'closed');
  assert.equal(pub.pc, null);
  assert.ok(pc._closed);
});

test('WhipPublisher surfaces non-2xx server errors', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{
    url: /\/whip$/,
    status: 503,
    statusText: 'Service Unavailable',
    body: '',
  }]);
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    tracks: [new FakeMediaStreamTrack('audio')],
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await assert.rejects(() => pub.start(), /WHIP: server returned 503/);
  assert.equal(pub.state, 'failed');
});

test('WhipPublisher.replaceTrack swaps a sender of matching kind', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{
    url: /\/whip$/,
    status: 201,
    body: fakeAnswerSdp(['video']),
    headers: { Location: '/x' },
  }]);
  const cam = new FakeMediaStreamTrack('video', 'cam');
  const screen = new FakeMediaStreamTrack('video', 'screen');
  const pub = new WhipPublisher({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    tracks: [cam],
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await pub.start();
  const ok = pub.replaceTrack('video', screen);
  assert.equal(ok, true);
  assert.equal(pub.pc.getSenders()[0].track, screen);
});
