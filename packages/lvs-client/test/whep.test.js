import test from 'node:test';
import assert from 'node:assert/strict';

import { WhepSubscriber } from '../src/whep.js';
import { FakeRTCPeerConnection, makeFetchMock, fakeAnswerSdp } from './_mocks.js';

test('WhepSubscriber POSTs to /whep with participantId in the query', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{
    url: /\/whep\?/,
    method: 'POST',
    status: 201,
    body: fakeAnswerSdp(['audio', 'video']),
    headers: { Location: '/api/channels/arn:c1/whep/xyz' },
  }]);
  const sub = new WhepSubscriber({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    targetParticipantId: 'bob',
    excludeParticipantId: 'alice',
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await sub.start();
  assert.equal(sub.state, 'open');
  assert.equal(sub.resourceUrl, 'https://lvs.example/api/channels/arn:c1/whep/xyz');
  const url = new URL(fetch.calls[0].url);
  assert.equal(url.pathname, '/api/channels/arn%3Ac1/whep');
  assert.equal(url.searchParams.get('participantId'), 'bob');
  assert.equal(url.searchParams.get('excludeParticipantId'), 'alice');
});

test('WhepSubscriber screen-share routes via :screen sub-pid', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{
    url: /\/whep\?/,
    status: 201,
    body: fakeAnswerSdp(['video']),
    headers: { Location: '/x' },
  }]);
  const sub = new WhepSubscriber({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    targetParticipantId: 'bob:screen',
    excludeParticipantId: 'alice',
    kinds: 'video',
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await sub.start();
  const url = new URL(fetch.calls[0].url);
  assert.equal(url.searchParams.get('participantId'), 'bob:screen');
});

test('WhepSubscriber adds recv-only transceivers per kinds option', async () => {
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{
    url: /\/whep\?/,
    status: 201,
    body: fakeAnswerSdp(['audio']),
    headers: { Location: '/x' },
  }]);
  const sub = new WhepSubscriber({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    targetParticipantId: 'bob',
    kinds: 'audio',
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  const pc = await sub.start();
  const trans = pc.getTransceivers();
  assert.equal(trans.length, 1);
  assert.equal(trans[0].kind, 'audio');
  assert.equal(trans[0].direction, 'recvonly');
});

test('WhepSubscriber.stop() DELETEs and closes', async () => {
  FakeRTCPeerConnection.reset();
  let sawDelete = false;
  const fetch = async (url, init = {}) => {
    if ((init.method || 'GET') === 'DELETE') {
      sawDelete = true;
      return { ok: true, status: 204, statusText: '', headers: { get: () => null }, text: async () => '' };
    }
    return {
      ok: true, status: 201, statusText: '',
      headers: { get: (k) => k.toLowerCase() === 'location' ? '/api/whep/sub-abc' : null },
      text: async () => fakeAnswerSdp(['video']),
    };
  };
  const sub = new WhepSubscriber({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    targetParticipantId: 'bob',
    kinds: 'video',
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await sub.start();
  await sub.stop();
  assert.equal(sawDelete, true);
  assert.equal(sub.state, 'closed');
  assert.equal(sub.pc, null);
});
