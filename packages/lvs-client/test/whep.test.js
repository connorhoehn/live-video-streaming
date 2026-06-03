import test from 'node:test';
import assert from 'node:assert/strict';

import { WhepSubscriber } from '../src/whep.js';
import { FakeRTCPeerConnection, FakeMediaStreamTrack, makeFetchMock, fakeAnswerSdp } from './_mocks.js';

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

test('WhepSubscriber.onTrack() before start() captures events that fire during setRemoteDescription', async () => {
  // Regression: the previous implementation attached `pc.addEventListener
  // ('track', …)` AFTER `await subscriber.start()`. setRemoteDescription
  // resolves, the browser dispatches the resulting `track` events as
  // queued microtasks, then JS continues — the addEventListener call
  // happens too late and every remote track is lost. The fix wires
  // `pc.ontrack` BEFORE setRemoteDescription, and exposes onTrack(handler)
  // so callers can register before they kick off the request.
  //
  // This test simulates the race by patching setRemoteDescription to
  // synchronously emit two `track` events the moment it's called. With
  // the fix, both events reach the handler. Without it (post-await
  // listener), zero events would be observed.
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{
    url: /\/whep\?/,
    status: 201,
    body: fakeAnswerSdp(['audio', 'video']),
    headers: { Location: '/x' },
  }]);
  const sub = new WhepSubscriber({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    targetParticipantId: 'bob',
    RTCPeerConnectionImpl: class extends FakeRTCPeerConnection {
      async setRemoteDescription(desc) {
        await super.setRemoteDescription(desc);
        this._emitTrack(new FakeMediaStreamTrack('audio', 'audio-1'));
        this._emitTrack(new FakeMediaStreamTrack('video', 'video-1'));
      }
    },
    fetchImpl: fetch,
  });
  const received = [];
  sub.onTrack((ev) => { received.push(ev.track.kind); });
  await sub.start();
  assert.deepEqual(received, ['audio', 'video']);
});

test('WhepSubscriber.onTrack() called after start() drains buffered track events', async () => {
  // Legacy callsite path: handler registered AFTER start. Anything
  // emitted in the meantime must still be delivered to the late
  // handler so old consumers keep working while they migrate.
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
    RTCPeerConnectionImpl: class extends FakeRTCPeerConnection {
      async setRemoteDescription(desc) {
        await super.setRemoteDescription(desc);
        this._emitTrack(new FakeMediaStreamTrack('audio', 'a-late'));
      }
    },
    fetchImpl: fetch,
  });
  await sub.start();
  const received = [];
  sub.onTrack((ev) => { received.push(ev.track.id); });
  assert.deepEqual(received, ['a-late']);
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

test('WhepSubscriber defaults rtcConfig to { iceServers: [] } (no STUN) — SFU-architecture correct default', async () => {
  // Regression for the "10-15s video freeze" bug: when lvs-client
  // defaulted to a public STUN server (stun.l.google.com), the browser
  // blocked on srflx candidate gathering against an unreachable
  // destination on loopback / private networks. Late-arriving UDP host
  // candidates got excluded from the non-trickle WHEP offer; ICE
  // selected the only pair that completed — TCP — and any packet loss
  // head-of-line-blocked all subsequent RTP. The SFU never needs
  // browser-side STUN; it only ever talks to the SFU's announced IP.
  // Consumers behind real NAT must opt-in via explicit `rtcConfig`.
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
    targetParticipantId: 'bob',
    kinds: 'video',
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await sub.start();
  const pc = FakeRTCPeerConnection.instances[0];
  assert.ok(pc.config, 'PC was constructed with a config object');
  assert.deepEqual(pc.config.iceServers, [],
    'default iceServers must be empty — no public STUN');
});

test('WhepSubscriber honors explicit rtcConfig (TURN opt-in path)', async () => {
  // Production NAT-traversing deployments pass `rtcConfig` explicitly,
  // typically fetched from the SFU's `/api/ice-servers` which honors
  // TURN_PUBLIC_URL. The explicit config must reach the PeerConnection
  // unchanged — no merging with defaults, no silent override.
  FakeRTCPeerConnection.reset();
  const fetch = makeFetchMock([{
    url: /\/whep\?/,
    status: 201,
    body: fakeAnswerSdp(['video']),
    headers: { Location: '/x' },
  }]);
  const explicit = {
    iceServers: [
      { urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' },
    ],
    iceTransportPolicy: 'relay',
  };
  const sub = new WhepSubscriber({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    targetParticipantId: 'bob',
    kinds: 'video',
    rtcConfig: explicit,
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    fetchImpl: fetch,
  });
  await sub.start();
  const pc = FakeRTCPeerConnection.instances[0];
  assert.deepEqual(pc.config, explicit,
    'explicit rtcConfig must be passed through unchanged');
});
