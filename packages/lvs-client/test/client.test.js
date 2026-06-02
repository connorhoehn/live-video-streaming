import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import {
  FakeRTCPeerConnection,
  FakeWebSocket,
  FakeMediaStreamTrack,
  makeFetchMock,
  makeTestJwt,
  fakeAnswerSdp,
} from './_mocks.js';

function buildClient(extra = {}) {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const fetch = makeFetchMock([
    {
      url: /\/whip$/,
      method: 'POST',
      status: 201,
      body: fakeAnswerSdp(['audio', 'video']),
      headers: { Location: '/api/channels/arn:c1/whip/abc' },
    },
    {
      url: /\/whep\?/,
      method: 'POST',
      status: 201,
      body: fakeAnswerSdp(['audio', 'video']),
      headers: { Location: '/api/channels/arn:c1/whep/sub-abc' },
    },
    {
      url: /\/whip\/|\/whep\//,
      method: 'DELETE',
      status: 204,
      body: '',
    },
  ]);
  const token = makeTestJwt({
    participantId: 'alice',
    channelArn: 'arn:c1',
  });
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token,
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0, // disable polling in tests
    ...extra,
  });
  return { client, fetch };
}

test('LvsClient derives participantId + channelArn from JWT claims', () => {
  const { client } = buildClient();
  assert.equal(client.participantId, 'alice');
  assert.equal(client.channelArn, 'arn:c1');
  assert.equal(client.connectionState, 'disconnected');
});

test('LvsClient.connect() opens the WS and transitions to connected', async () => {
  const { client } = buildClient();
  const states = [];
  client.on('connectionStateChanged', (s) => states.push(s));
  await client.connect();
  assert.equal(client.connectionState, 'connected');
  assert.deepEqual(states, ['connecting', 'connected']);
  await client.leave();
});

test('LvsClient.publishCamera() POSTs WHIP and emits trackPublished for each kind', async () => {
  const { client, fetch } = buildClient();
  await client.connect();
  const audio = new FakeMediaStreamTrack('audio');
  const video = new FakeMediaStreamTrack('video');
  const published = [];
  client.on('trackPublished', (e) => published.push(e));
  const tracks = await client.publishCamera({ audio, video });
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].kind, 'audio');
  assert.equal(tracks[1].kind, 'video');
  assert.equal(tracks[0].isLocal, true);
  assert.equal(published.length, 2);
  // WHIP was called once with both tracks.
  const whipCalls = fetch.calls.filter((c) => c.url.endsWith('/whip'));
  assert.equal(whipCalls.length, 1);
  assert.equal(client.localParticipant.tracks.length, 2);
  await client.leave();
});

test('LvsClient.publishScreenShare() opens a SEPARATE WHIP with :screen sub-pid', async () => {
  const { client, fetch } = buildClient();
  await client.connect();
  await client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  await client.publishScreenShare({ video: new FakeMediaStreamTrack('video', 'screen') });
  const whipCalls = fetch.calls.filter((c) => c.url.endsWith('/whip'));
  assert.equal(whipCalls.length, 2, 'one WHIP per logical producer (camera + screen)');
  // Screen-share track is exposed with kind 'screen' on the SDK surface — no :screen suffix.
  const screenTrack = client.localParticipant.tracks.find((t) => t.kind === 'screen');
  assert.ok(screenTrack);
  assert.equal(screenTrack.isScreenShare, true);
  assert.equal(screenTrack.participantId, 'alice');
  assert.equal(screenTrack.sourceParticipantId, 'alice');
  await client.leave();
});

test('LvsClient handles producer.added → emits participantJoined + auto-subscribes via WHEP', async () => {
  const { client, fetch } = buildClient();
  await client.connect();
  const joined = [];
  const subTracks = [];
  client.on('participantJoined', (e) => joined.push(e.participant.id));
  client.on('trackPublished', (e) => {
    if (!e.track.isLocal) subTracks.push(e.track);
  });
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob' });
  // Allow the auto-subscribe promise chain to flush.
  await new Promise((r) => setTimeout(r, 0));
  // Emulate the remote tracks arriving on the new subscriber's pc.
  const subPc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
  subPc._emitTrack(new FakeMediaStreamTrack('audio'));
  subPc._emitTrack(new FakeMediaStreamTrack('video'));
  assert.deepEqual(joined, ['bob']);
  const whepCalls = fetch.calls.filter((c) => /\/whep\?/.test(c.url));
  assert.equal(whepCalls.length, 1);
  assert.equal(new URL(whepCalls[0].url).searchParams.get('participantId'), 'bob');
  assert.equal(new URL(whepCalls[0].url).searchParams.get('excludeParticipantId'), 'alice');
  assert.equal(subTracks.length, 2);
  assert.equal(subTracks[0].kind, 'audio');
  assert.equal(subTracks[1].kind, 'video');
  await client.leave();
});

test('LvsClient maps :screen producer to track.kind="screen" on the SDK surface', async () => {
  const { client } = buildClient();
  await client.connect();
  const subTracks = [];
  client.on('trackPublished', (e) => { if (!e.track.isLocal) subTracks.push(e.track); });
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob:screen' });
  await new Promise((r) => setTimeout(r, 0));
  const subPc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
  subPc._emitTrack(new FakeMediaStreamTrack('video'));
  const screen = subTracks.find((t) => t.kind === 'screen');
  assert.ok(screen, 'remote :screen producer should surface as kind="screen"');
  assert.equal(screen.participantId, 'bob');
  assert.equal(screen.sourceParticipantId, 'bob');
  assert.equal(screen.isScreenShare, true);
  // The base participant identity is the human, not bob:screen.
  const bob = client.participants().find((p) => p.id === 'bob');
  assert.ok(bob);
  assert.equal(bob.hasScreenShare, true);
  await client.leave();
});

test('LvsClient ignores own producer.added (loopback safety)', async () => {
  const { client } = buildClient();
  await client.connect();
  let joined = 0;
  client.on('participantJoined', () => joined++);
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'alice' });
  ws._deliver({ type: 'producer.added', participantId: 'alice:screen' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(joined, 0);
  await client.leave();
});

test('LvsClient handles producer.removed → teardown', async () => {
  const { client } = buildClient();
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob' });
  await new Promise((r) => setTimeout(r, 0));
  const subPc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
  subPc._emitTrack(new FakeMediaStreamTrack('audio'));
  const unpubs = [];
  client.on('trackUnpublished', (e) => unpubs.push(e));
  ws._deliver({ type: 'producer.removed', participantId: 'bob' });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(unpubs.length, 1);
  assert.equal(unpubs[0].track.kind, 'audio');
  await client.leave();
});

test('LvsClient.participantLeft tears down both camera + :screen subscribers', async () => {
  const { client } = buildClient();
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob' });
  ws._deliver({ type: 'producer.added', participantId: 'bob:screen' });
  await new Promise((r) => setTimeout(r, 0));
  const left = [];
  client.on('participantLeft', (e) => left.push(e.participant.id));
  ws._deliver({ type: 'participant.left', participantId: 'bob' });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(left, ['bob']);
  assert.equal(client.participants().length, 0);
  await client.leave();
});

test('LvsClient.recordingStateChanged fires from WS', async () => {
  const { client } = buildClient();
  await client.connect();
  const events = [];
  client.on('recordingStateChanged', (e) => events.push(e));
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'recording.state.changed', state: 'recording', recordingId: 'rec-1' });
  assert.equal(events.length, 1);
  assert.equal(events[0].state, 'recording');
  assert.equal(events[0].recordingId, 'rec-1');
  await client.leave();
});

test('LvsClient forwards generic stage-WS messages via `message` event (Wave 6 contract)', async () => {
  const { client } = buildClient();
  await client.connect();
  const messages = [];
  client.on('message', (m) => messages.push(m));
  const ws = FakeWebSocket.instances[0];
  // member.owner.changed isn't a named verb in StageDiscovery; it should
  // surface via the generic `message` event so useLVSHangout's Wave 6
  // listener can pick it up without an SDK version bump.
  ws._deliver({
    type: 'member.owner.changed',
    memberId: 'mid-alice',
    userId: 'alice',
    ownerClientId: 'tab-A',
    participantId: 'alice',
  });
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, 'member.owner.changed');
  assert.equal(messages[0].memberId, 'mid-alice');
  await client.leave();
});

test('LvsClient.memberId + userId read JWT mid/sub claims (Wave 6 contract)', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const token = makeTestJwt({
    participantId: 'alice-tab1',
    mid: 'b6c1f0ec-6f0a-5f3a-a9e5-1e2d3c4b5a69',
    sub: 'cognito-sub-alice',
    arn: 'arn:c1',
    role: 'publisher',
  });
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token,
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: () => { throw new Error('not used'); },
  });
  assert.equal(client.memberId, 'b6c1f0ec-6f0a-5f3a-a9e5-1e2d3c4b5a69');
  assert.equal(client.userId, 'cognito-sub-alice');
});

test('LvsClient.memberId + userId are null on legacy tokens (Wave 6 back-compat)', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const token = makeTestJwt({ participantId: 'legacy-tab', arn: 'arn:c1', role: 'subscriber' });
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token,
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: () => { throw new Error('not used'); },
  });
  assert.equal(client.memberId, null);
  assert.equal(client.userId, null);
});

test('LvsClient.leave() tears down publishers, subscribers, discovery', async () => {
  const { client } = buildClient();
  await client.connect();
  await client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob' });
  await new Promise((r) => setTimeout(r, 0));
  await client.leave();
  assert.equal(client.connectionState, 'disconnected');
  assert.equal(client.participants().length, 0);
  assert.equal(client.localParticipant.tracks.length, 0);
});

test('LvsClient rejects when endpoint is missing or token has no arn', () => {
  assert.throws(() => new LvsClient({ token: 'x' }), /endpoint/);
  assert.throws(() => new LvsClient({ endpoint: 'https://x' }), /token/);
  // Token with no arn claim and no override:
  const tokNoArn = makeTestJwt({ participantId: 'x' });
  assert.throws(
    () => new LvsClient({ endpoint: 'https://x', token: tokNoArn }),
    /channelArn/,
  );
});

test('LvsClient with autoSubscribe=false does not WHEP automatically', async () => {
  const { client, fetch } = buildClient({ autoSubscribe: false });
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob' });
  await new Promise((r) => setTimeout(r, 0));
  const whepCalls = fetch.calls.filter((c) => /\/whep\?/.test(c.url));
  assert.equal(whepCalls.length, 0);
  // participantJoined still fires.
  assert.equal(client.participants().length, 1);
  await client.leave();
});
