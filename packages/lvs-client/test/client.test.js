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
  makeResponse,
} from './_mocks.js';

// `routeOverrides` go first, so a test can shadow a default route (e.g. a
// WHIP POST that fails) without rebuilding the whole mock.
function buildClient(extra = {}, routeOverrides = []) {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const fetch = makeFetchMock([
    ...routeOverrides,
    {
      url: /\/whip(\?|$)/,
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
  const whipCalls = fetch.calls.filter((c) => /\/whip(\?|$)/.test(c.url));
  assert.equal(whipCalls.length, 1);
  assert.equal(client.localParticipant.tracks.length, 2);
  await client.leave();
});

test('LvsClient.publishScreenShare() opens a SEPARATE WHIP with :screen sub-pid', async () => {
  const { client, fetch } = buildClient();
  await client.connect();
  await client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  await client.publishScreenShare({ video: new FakeMediaStreamTrack('video', 'screen') });
  const whipCalls = fetch.calls.filter((c) => /\/whip(\?|$)/.test(c.url));
  assert.equal(whipCalls.length, 2, 'one WHIP per logical producer (camera + screen)');
  // Screen-share track is exposed with kind 'screen' on the SDK surface — no :screen suffix.
  const screenTrack = client.localParticipant.tracks.find((t) => t.kind === 'screen');
  assert.ok(screenTrack);
  assert.equal(screenTrack.isScreenShare, true);
  assert.equal(screenTrack.participantId, 'alice');
  assert.equal(screenTrack.sourceParticipantId, 'alice');
  await client.leave();
});

test('LvsClient.publishScreenShare() WHIP URL preserves the :screen suffix (omits memberId)', async () => {
  // Regression for the bug where the SDK sent BOTH ?participantId=alice:screen
  // AND ?memberId=alice on the screen WHIP. The SFU at api/channels/index.js:218
  // resolves the room key as `req.query.memberId || req.query.participantId`,
  // so sending both stripped the `:screen` suffix and registered the screen
  // producer under the camera's pid. Cascade: multi-tab fan-out dedup dropped
  // the screen producer, recording leg-pairing collapsed camera+screen onto
  // one tile, first-media SLI lost `kind=screen`. Fix: screen WHIP sends
  // participantId only. Camera WHIP still sends both (legacy/seat support).
  const memberId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const { client, fetch } = buildClient({
    token: makeTestJwt({
      participantId: 'alice',
      channelArn: 'arn:c1',
      mid: memberId,
    }),
  });
  await client.connect();
  await client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  await client.publishScreenShare({ video: new FakeMediaStreamTrack('video', 'screen') });
  const whipCalls = fetch.calls.filter((c) => /\/whip(\?|$)/.test(c.url));
  assert.equal(whipCalls.length, 2);
  const cameraUrl = new URL(whipCalls[0].url);
  const screenUrl = new URL(whipCalls[1].url);
  // Camera WHIP continues to send both for seat tracking.
  assert.equal(cameraUrl.searchParams.get('participantId'), 'alice');
  assert.equal(cameraUrl.searchParams.get('memberId'), memberId);
  // Screen WHIP MUST send the :screen-suffixed MEMBER identity and MUST
  // NOT send a bare memberId param (the SFU's `memberId || participantId`
  // precedence would strip the suffix). 2026-08-22: the suffix base is
  // the MEMBER id, not the api participantId — the camera keys producers
  // under mid, so `apiPid:screen` created a second base identity on
  // every subscriber (phantom avatar tile named like the sharer).
  assert.equal(screenUrl.searchParams.get('participantId'), `${memberId}:screen`);
  assert.equal(screenUrl.searchParams.get('memberId'), null,
    'screen WHIP must NOT send memberId (it would strip the :screen suffix at the SFU)');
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

test('LvsClient self-filter also matches the JWT memberId (mid claim)', async () => {
  // Regression for the producer-keyed-by-memberId path: the SFU's WHIP
  // handler prefers `?memberId=` over `?participantId=` (api/channels/
  // index.js:153), so when the client sends both, `producer.added`
  // events come back keyed by the memberId rather than the api pid.
  // The self-filter MUST match against `_memberId` too — otherwise the
  // local tab adds itself as a phantom remote (skew=2 + extra tile).
  const memberId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const { client } = buildClient({
    token: makeTestJwt({
      participantId: 'alice',
      channelArn: 'arn:c1',
      mid: memberId,
    }),
  });
  await client.connect();
  let joined = 0;
  client.on('participantJoined', () => joined++);
  const ws = FakeWebSocket.instances[0];
  // Both shapes are loopback: producer.added carrying the api pid
  // (legacy WHIP URL) and producer.added carrying the memberId (post-
  // Part-A WHIP URL with ?memberId=). Both must be dropped.
  ws._deliver({ type: 'producer.added', participantId: 'alice' });
  ws._deliver({ type: 'producer.added', participantId: memberId });
  ws._deliver({ type: 'producer.added', participantId: `${memberId}:screen` });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(joined, 0, 'no participantJoined emitted for own producers, by either id');
  assert.equal(client.participants().length, 0, 'no remote LvsParticipant entries created');
  await client.leave();
});

test('LvsClient WHEP excludeParticipantId uses memberId when present', async () => {
  // Companion to the self-filter test: WHEP must also exclude by
  // memberId so the SFU doesn't fan our own producer back to us.
  const memberId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const { client, fetch } = buildClient({
    token: makeTestJwt({
      participantId: 'alice',
      channelArn: 'arn:c1',
      mid: memberId,
    }),
  });
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob' });
  await new Promise((r) => setTimeout(r, 0));
  const whepCall = fetch.calls.find((c) => /\/whep\?/.test(c.url));
  assert.ok(whepCall, 'a WHEP must have been made for remote producer bob');
  const url = new URL(whepCall.url);
  assert.equal(url.searchParams.get('participantId'), 'bob');
  assert.equal(
    url.searchParams.get('excludeParticipantId'),
    memberId,
    'WHEP exclude key must be memberId (the SFU keys producers under it)',
  );
  await client.leave();
});

test('LvsClient WHEP track-event preserves ev.streams[0] as LvsTrack.inboundStream', async () => {
  // Regression for the "remote tile renders Avatar instead of video"
  // bug: lvs-client v0.3.2 used `ev.track` from the WHEP track event
  // but dropped `ev.streams[0]`. Downstream React layers then
  // hand-built `new MediaStream([t])` wrappers, which break the
  // browser's RTP→stream binding — `addtrack` / `mute` / `unmute`
  // events only fire on the receiver stream, not on hand-built ones.
  // Result: `MediaStreamTrack.muted` stays `true` forever and the
  // ui-components `streamHasUsableVideo` gate falls through to Avatar.
  //
  // Fix: capture `ev.streams[0]` on the inbound track event and pass
  // it to LvsTrack as `inboundStream`. lvs-react's `buildParticipantView`
  // then prefers this stream over a hand-built wrapper.
  const { client } = buildClient();
  await client.connect();
  const tracks = [];
  client.on('trackPublished', (e) => { if (!e.track.isLocal) tracks.push(e.track); });
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob' });
  await new Promise((r) => setTimeout(r, 0));
  const subPc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
  // Simulate the receiver-grouped stream the browser would emit.
  const receiverStream = { id: 'rx-1', _isFakeStream: true };
  subPc._emitTrack(new FakeMediaStreamTrack('audio'), [receiverStream]);
  subPc._emitTrack(new FakeMediaStreamTrack('video'), [receiverStream]);
  assert.equal(tracks.length, 2);
  assert.equal(tracks[0].inboundStream, receiverStream,
    'audio track must expose the same receiver-grouped MediaStream');
  assert.equal(tracks[1].inboundStream, receiverStream,
    'video track must expose the same receiver-grouped MediaStream');
  await client.leave();
});

test('LvsClient WHEP without ev.streams[] still works (back-compat)', async () => {
  // Mocks / older browsers may emit a track event with empty streams.
  // `inboundStream` must default to null and consumers must still get
  // a usable LvsTrack (just without the receiver-stream optimization).
  const { client } = buildClient();
  await client.connect();
  const tracks = [];
  client.on('trackPublished', (e) => { if (!e.track.isLocal) tracks.push(e.track); });
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob' });
  await new Promise((r) => setTimeout(r, 0));
  const subPc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
  subPc._emitTrack(new FakeMediaStreamTrack('audio')); // no streams arg
  assert.equal(tracks.length, 1);
  assert.equal(tracks[0].inboundStream, null);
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

// ─── F6 (2026-08-21): participant orphan-grace eviction ─────────────────────
//
// A remote participant whose LAST producer closes without a
// participant.left (tab crash, SFU reap) must not linger as a dead tile
// forever: after the grace window with no new producer, the client
// synthesizes participant-left. A producer re-appearing inside the
// window (camera toggle, refresh re-publish) cancels the eviction.

test('LvsClient evicts a participant after their last producer closes (orphan grace)', async () => {
  const { client } = buildClient({ participantOrphanGraceMs: 30 });
  await client.connect();
  const left = [];
  client.on('participantLeft', (e) => left.push(e.participant.id));
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p1' });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(client.participants().some((p) => p.id === 'bob'));

  ws._deliver({ type: 'producer.removed', participantId: 'bob', producerId: 'p1' });
  // Still present inside the grace window…
  assert.ok(client.participants().some((p) => p.id === 'bob'));
  await new Promise((r) => setTimeout(r, 80));
  // …gone after it.
  assert.deepEqual(left, ['bob']);
  assert.ok(!client.participants().some((p) => p.id === 'bob'));
  await client.leave();
});

test('LvsClient cancels orphan eviction when a producer re-appears in the grace window', async () => {
  const { client } = buildClient({ participantOrphanGraceMs: 60 });
  await client.connect();
  const left = [];
  client.on('participantLeft', (e) => left.push(e.participant.id));
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p1' });
  await new Promise((r) => setTimeout(r, 0));

  // Camera toggle: video producer closes, then a new one opens.
  ws._deliver({ type: 'producer.removed', participantId: 'bob', producerId: 'p1' });
  await new Promise((r) => setTimeout(r, 10));
  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p2' });
  await new Promise((r) => setTimeout(r, 100));

  assert.deepEqual(left, []);
  assert.ok(client.participants().some((p) => p.id === 'bob'));
  await client.leave();
});

test('LvsClient keeps a participant whose OTHER producer is still live', async () => {
  const { client } = buildClient({ participantOrphanGraceMs: 30 });
  await client.connect();
  const left = [];
  client.on('participantLeft', (e) => left.push(e.participant.id));
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-audio', kind: 'audio' });
  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-video', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));

  // Camera off: only the video producer closes — audio keeps bob alive.
  ws._deliver({ type: 'producer.removed', participantId: 'bob', producerId: 'p-video' });
  await new Promise((r) => setTimeout(r, 80));

  assert.deepEqual(left, []);
  assert.ok(client.participants().some((p) => p.id === 'bob'));
  await client.leave();
});

// ─── J1 (2026-08-22): a `:screen` departure must not evict the human ────────
//
// The SFU emits participant.left for the `${mid}:screen` sub-identity when a
// sharer stops sharing. normalizeParticipantId() strips the suffix, so the
// old handler deleted the sharer's CAMERA participant and they vanished from
// every peer's grid.

test('participant.left for a :screen id tears down only the screen sub, keeps the person', async () => {
  const { client } = buildClient();
  await client.connect();
  const left = [];
  client.on('participantLeft', (e) => left.push(e.participant.id));
  const ws = FakeWebSocket.instances[0];

  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-cam', kind: 'video' });
  ws._deliver({ type: 'producer.added', participantId: 'bob:screen', producerId: 'p-scr', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(client.participants().some((p) => p.id === 'bob'), 'bob present after publishing camera + screen');

  // Sharer stops sharing — the :screen room participant departs.
  ws._deliver({ type: 'participant.left', participantId: 'bob:screen' });
  await new Promise((r) => setTimeout(r, 0));

  assert.deepEqual(left, [], 'no participantLeft for the human');
  assert.ok(client.participants().some((p) => p.id === 'bob'), 'bob still in the call after stopping the share');

  // A REAL departure still removes them.
  ws._deliver({ type: 'participant.left', participantId: 'bob' });
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(left, ['bob']);
  assert.ok(!client.participants().some((p) => p.id === 'bob'));
  await client.leave();
});

// ─── Republish race (2026-08-22) ───────────────────────────────────────────
//
// A publisher that re-publishes (camera off→on does unpublish + publish; any
// full re-WHIP does the same) emits producer.added for the NEW producers and
// producer.removed for the OLD ones — in EITHER order. When `added` lands
// first it is skipped because the subscriber is still 'open', and the
// following `removed` tears that subscriber down: the peer is left with no
// subscriber and no further events to create one, so the tile stays black
// forever. Peers must re-subscribe when live producers remain.

test('re-subscribes when producer.added (new) is followed by producer.removed (old)', async () => {
  const { client, fetch } = buildClient();
  await client.connect();
  const ws = FakeWebSocket.instances[0];

  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-old', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));
  const afterFirst = fetch.calls.filter((c) => /\/whep\?/.test(c.url)).length;
  assert.equal(afterFirst, 1, 'initial subscribe');

  // Republish: NEW producer announced first, THEN the old one is removed.
  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-new', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));
  ws._deliver({ type: 'producer.removed', participantId: 'bob', producerId: 'p-old', kind: 'video' });
  // Re-subscribe is coalesced on a short timer so an audio+video removal
  // burst settles before we judge whether media still exists.
  await new Promise((r) => setTimeout(r, 400));

  const afterRepublish = fetch.calls.filter((c) => /\/whep\?/.test(c.url)).length;
  assert.ok(afterRepublish > afterFirst,
    `peer must re-subscribe after a republish (whep calls ${afterFirst} -> ${afterRepublish})`);
  await client.leave();
});

test('does NOT re-subscribe when the participant has no producers left', async () => {
  const { client, fetch } = buildClient();
  await client.connect();
  const ws = FakeWebSocket.instances[0];

  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p1', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));
  const before = fetch.calls.filter((c) => /\/whep\?/.test(c.url)).length;

  // Genuine departure — the last producer goes away and nothing replaces it.
  ws._deliver({ type: 'producer.removed', participantId: 'bob', producerId: 'p1', kind: 'video' });
  await new Promise((r) => setTimeout(r, 400));

  const after = fetch.calls.filter((c) => /\/whep\?/.test(c.url)).length;
  assert.equal(after, before, 'no resubscribe storm when the peer is actually gone');
  await client.leave();
});

// ─── Screen-share stop must not resub the dead :screen pid (2026-08-25) ────
//
// The republish-race resub judged liveness on the BASE participant, so a
// live camera green-lit a re-subscribe to `bob:screen` right after the
// screen producer was removed — a guaranteed-409 WHEP whose emitted error
// tore down otherwise-healthy calls in consumers that treat client errors
// as fatal (found by the media-effects audit; reproduced with no effects).

test('screen-share stop does NOT resub the :screen pid while the camera lives', async () => {
  const { client, fetch } = buildClient();
  const errors = [];
  client.on('error', (e) => errors.push(String(e?.message ?? e)));
  await client.connect();
  const ws = FakeWebSocket.instances[0];

  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-cam', kind: 'video' });
  ws._deliver({ type: 'producer.added', participantId: 'bob:screen', producerId: 'p-scr', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));
  const before = fetch.calls.filter((c) => /\/whep\?/.test(c.url)).length;

  // Sharer stops sharing: the :screen producer goes away, camera remains.
  ws._deliver({ type: 'producer.removed', participantId: 'bob:screen', producerId: 'p-scr', kind: 'video' });
  await new Promise((r) => setTimeout(r, 400));

  const after = fetch.calls.filter((c) => /\/whep\?/.test(c.url)).length;
  assert.equal(after, before,
    `no WHEP may target the removed :screen pid (whep calls ${before} -> ${after})`);
  assert.deepEqual(errors, [], 'no client error from a screen-share stop');
  await client.leave();
});

test('a REPLACED screen producer still re-subscribes the :screen pid', async () => {
  const { client, fetch } = buildClient();
  await client.connect();
  const ws = FakeWebSocket.instances[0];

  ws._deliver({ type: 'producer.added', participantId: 'bob:screen', producerId: 'scr-old', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));
  const before = fetch.calls.filter((c) => /\/whep\?/.test(c.url)).length;

  // Screen republish: new producer announced first (skipped — subscriber
  // open), then the old removed. Exact-pid liveness must allow the resub.
  ws._deliver({ type: 'producer.added', participantId: 'bob:screen', producerId: 'scr-new', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));
  ws._deliver({ type: 'producer.removed', participantId: 'bob:screen', producerId: 'scr-old', kind: 'video' });
  await new Promise((r) => setTimeout(r, 400));

  const after = fetch.calls.filter((c) => /\/whep\?/.test(c.url)).length;
  assert.ok(after > before,
    `screen republish must resub (whep calls ${before} -> ${after})`);
  await client.leave();
});

test('publishCamera/unpublishCamera are serialized: an unpublish+publish issued while a publish is starting leaves ONE publisher', async () => {
  const { client } = buildClient();
  await client.connect();
  // join's publish, still negotiating…
  const first = client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  // …when setCameraEnabled(true) falls back to enableCamera(): unpublish + publish.
  const un = client.unpublishCamera();
  const second = client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  await Promise.all([first, un, second]);
  const pcs = FakeRTCPeerConnection.instances;
  const open = pcs.filter((pc) => !pc._closed);
  assert.equal(pcs.length >= 2, true, 'two publishes ran');
  assert.equal(pcs[0]._closed, true, 'the first publisher was closed, not orphaned');
  assert.equal(client._publishedTracks.filter((t) => t.kind === 'video').length, 1);
  assert.equal(open.length, 1);
  await client.leave();
});

test('a publishCamera that rejects mid-flight: the queued unpublish is clean, the error propagates, the failed pc is closed, and the next publish works', async () => {
  let whipPosts = 0;
  const { client } = buildClient({}, [
    {
      url: /\/whip(\?|$)/,
      method: 'POST',
      handler: () => {
        whipPosts += 1;
        if (whipPosts === 1) return makeResponse({ status: 503, statusText: 'busy' });
        return makeResponse({
          status: 201,
          body: fakeAnswerSdp(['audio', 'video']),
          headers: { Location: '/api/channels/arn:c1/whip/abc' },
        });
      },
    },
  ]);
  const errors = [];
  client.on('error', (e) => errors.push(e));
  await client.connect();
  const first = client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  const un = client.unpublishCamera();
  await assert.rejects(first, /503/, 'the caller of the failed publish sees ITS error');
  await un; // nothing to stop — resolves, does not inherit the rejection
  assert.equal(errors.length, 1, 'one error event for the failed publish');
  assert.equal(client._cameraPublisher, null);
  assert.equal(client._publishedTracks.length, 0);
  assert.equal(FakeRTCPeerConnection.instances.length, 1);
  assert.equal(FakeRTCPeerConnection.instances[0]._closed, true, 'the failed publisher pc is closed, not leaked');
  // The lane is not stuck: the next publish runs and succeeds.
  const tracks = await client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  assert.equal(tracks.length, 1);
  assert.equal(FakeRTCPeerConnection.instances.filter((pc) => !pc._closed).length, 1);
  await client.leave();
});

test('whenCameraIdle() resolves after the in-flight publish (track then live), and after a rejected one', async () => {
  let whipPosts = 0;
  const { client } = buildClient({}, [
    {
      url: /\/whip(\?|$)/,
      method: 'POST',
      handler: () => {
        whipPosts += 1;
        if (whipPosts === 2) return makeResponse({ status: 500 });
        return makeResponse({
          status: 201,
          body: fakeAnswerSdp(['audio', 'video']),
          headers: { Location: '/api/channels/arn:c1/whip/abc' },
        });
      },
    },
  ]);
  client.on('error', () => {});
  await client.connect();
  await client.whenCameraIdle(); // idle before anything was published
  const first = client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  assert.equal(client.localParticipant.getTrack('video'), null, 'still negotiating');
  await client.whenCameraIdle();
  // This is what setCameraEnabled(true) ~15 ms after join sees now: the join
  // publisher's track, so it unmutes instead of republishing.
  assert.ok(client.localParticipant.getTrack('video'), 'publisher landed');
  await first;
  await client.unpublishCamera();
  const failed = client.publishCamera({ video: new FakeMediaStreamTrack('video') });
  await client.whenCameraIdle(); // never rejects
  await assert.rejects(failed, /500/);
  assert.equal(FakeRTCPeerConnection.instances.filter((pc) => !pc._closed).length, 0);
  await client.leave();
});

test('publishScreenShare/unpublishScreenShare are serialized the same way (one screen publisher, first closed)', async () => {
  const { client } = buildClient();
  await client.connect();
  const first = client.publishScreenShare({ video: new FakeMediaStreamTrack('video', 'screen') });
  const un = client.unpublishScreenShare();
  const second = client.publishScreenShare({ video: new FakeMediaStreamTrack('video', 'screen') });
  await Promise.all([first, un, second]);
  const pcs = FakeRTCPeerConnection.instances;
  assert.equal(pcs.length, 2);
  assert.equal(pcs[0]._closed, true, 'the first screen publisher was closed');
  assert.equal(pcs.filter((pc) => !pc._closed).length, 1);
  assert.equal(client._publishedTracks.filter((t) => t.kind === 'screen').length, 1);
  await client.leave();
});

test('publishCamera with the SAME tracks while the first publish is in flight is a no-op: one pc, the same LvsTracks', async () => {
  const { client, fetch } = buildClient();
  await client.connect();
  const audio = new FakeMediaStreamTrack('audio');
  const video = new FakeMediaStreamTrack('video');
  // join's publish, and a second caller replaying it before it settled
  // (StrictMode re-run, a sibling effect keyed on the same state…).
  const [first, second] = await Promise.all([
    client.publishCamera({ audio, video }),
    client.publishCamera({ audio, video }),
  ]);
  assert.equal(fetch.calls.filter((c) => /\/whip(\?|$)/.test(c.url)).length, 1, 'one WHIP negotiation');
  assert.equal(FakeRTCPeerConnection.instances.length, 1, 'exactly one peer connection');
  assert.equal(second.length, 2);
  assert.deepEqual(second, first, 'the second caller gets the live LvsTracks, not new ones');
  assert.equal(client._publishedTracks.length, 2);
  // A DIFFERENT track is still a caller error (unpublish or replaceCameraTrack first).
  await assert.rejects(
    client.publishCamera({ video: new FakeMediaStreamTrack('video') }),
    /already published/,
  );
  assert.equal(FakeRTCPeerConnection.instances.length, 1);
  await client.leave();
});

test('LvsClient: a leg that fails re-subscribing with 401 fails the client (error + state); other failures do not', async () => {
  const { client } = buildClient();
  await client.connect();
  const states = [];
  const errors = [];
  client.on('connectionStateChanged', (s) => states.push(s));
  client.on('error', (e) => errors.push(e));

  // A leg that fails for another reason (e.g. the publisher left) drops back to connected.
  const gone = { failureStatus: 404 };
  client._onLegState(gone, 'recovering');
  client._onLegState(gone, 'failed');
  assert.equal(client.connectionState, 'connected');
  assert.equal(errors.length, 0);

  // A 401 on the re-POST: LVS refused the token — the client goes failed.
  const refused = { failureStatus: 401 };
  client._onLegState(refused, 'recovering');
  client._onLegState(refused, 'failed');
  assert.equal(client.connectionState, 'failed');
  assert.deepEqual(states, ['reconnecting', 'connected', 'reconnecting', 'failed']);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].status, 401);
  assert.equal(errors[0].code, 'LVS_AUTH_REJECTED');

  // leave() still tears down from 'failed'.
  await client.leave();
  assert.equal(client.connectionState, 'disconnected');
});

// ─── A peer who leaves while our WHEP to them is in flight (2026-09-30) ────
//
// A subscribe starts on producer.added, but the POST only goes out after ICE
// gathering (up to 4 s headless). A peer who closes their tab in that window
// is gone by the time it lands: LVS answers 409. That failure is about ONE
// remote's media, not our session — emitting it as a client `error` made apps
// (which treat `error` as fatal) hang up: in realtime-examples a three-person
// group call ended for BOTH survivors ~4 s after the third tab was killed
// (e2e hangout/no-ghost-tiles, audit A10).

function gatedWhep409() {
  let release;
  const gate = new Promise((r) => { release = r; });
  return {
    release: () => release(),
    route: {
      url: /\/whep\?/,
      method: 'POST',
      handler: async () => {
        await gate;
        return makeResponse({ status: 409, statusText: 'Conflict' });
      },
    },
  };
}

test('a WHEP that 409s because the peer left mid-subscribe is not a client error', async () => {
  const w = gatedWhep409();
  const { client } = buildClient({}, [w.route]);
  const errors = [];
  client.on('error', (e) => errors.push(String(e?.message ?? e)));
  await client.connect();
  const ws = FakeWebSocket.instances[0];

  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-bob-v', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));
  // Bob's tab dies before the POST is answered.
  ws._deliver({ type: 'producer.removed', participantId: 'bob', producerId: 'p-bob-v', kind: 'video' });
  w.release();
  await new Promise((r) => setTimeout(r, 400));

  assert.deepEqual(errors, [], 'a subscribe to a departed peer must not surface as a session error');
  assert.equal(client.connectionState, 'connected');
  await client.leave();
});

test('a 409 that beats the producer.removed frame is not a client error either, and the next producer.added retries', async () => {
  const w = gatedWhep409();
  let posts = 0;
  const { client, fetch } = buildClient({}, [{
    url: /\/whep\?/,
    method: 'POST',
    handler: async (req) => {
      posts += 1;
      if (posts === 1) return w.route.handler(req);
      return makeResponse({
        status: 201,
        body: fakeAnswerSdp(['audio', 'video']),
        headers: { Location: '/api/channels/arn:c1/whep/sub-2' },
      });
    },
  }]);
  const errors = [];
  client.on('error', (e) => errors.push(String(e?.message ?? e)));
  await client.connect();
  const ws = FakeWebSocket.instances[0];

  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-bob-v', kind: 'video' });
  await new Promise((r) => setTimeout(r, 0));
  w.release();
  await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual(errors, [], '409 on a remote leg is not a session error');

  // Bob (re)announces: the failed leg is retried and opens.
  ws._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p-bob-v2', kind: 'video' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(fetch.calls.filter((c) => /\/whep\?/.test(c.url)).length, 2);
  assert.equal(client._subscribers.get('bob')?.state, 'open');
  assert.deepEqual(errors, []);
  await client.leave();
});

test('other subscribe failures (a 500) are still emitted', async () => {
  const { client } = buildClient({}, [{
    url: /\/whep\?/,
    method: 'POST',
    status: 500,
    statusText: 'Internal Server Error',
  }]);
  const errors = [];
  client.on('error', (e) => errors.push(String(e?.message ?? e)));
  await client.connect();
  FakeWebSocket.instances[0]._deliver({ type: 'producer.added', participantId: 'bob', producerId: 'p1', kind: 'video' });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(errors.length, 1);
  assert.match(errors[0], /500/);
  await client.leave();
});
