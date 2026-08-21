/**
 * Producer-state primitive — client integration.
 *
 * Locks the consumer contract for the extensible producer-state envelope:
 *   1. Incoming `producer.added` with `state` populates the producer index
 *      so a late-arriving WHEP 'track' event applies the state at LvsTrack
 *      construction.
 *   2. Incoming `producer.state-changed` updates the matching remote
 *      LvsTrack(s) and re-emits `producerStateChanged`.
 *   3. `LvsClient.setProducerState(producerId, patch)` PATCHes the server.
 *   4. `LvsClient.setLocalTrackMuted(kind, muted)` flips local
 *      mediaStreamTrack.enabled immediately and PATCHes when the local
 *      producerId is known; otherwise reports `queued: true`.
 */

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

function buildClient(extra = {}, extraResponses = []) {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const fetch = makeFetchMock([
    ...extraResponses,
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
  const token = makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' });
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token,
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    ...extra,
  });
  return { client, fetch };
}

test('producer.added with state populates the index; remote track inherits muted', async () => {
  const { client } = buildClient();
  await client.connect();
  const subTracks = [];
  client.on('trackPublished', (e) => { if (!e.track.isLocal) subTracks.push(e.track); });

  const ws = FakeWebSocket.instances[0];
  // producer.added carries the initial state envelope (e.g. server replay).
  ws._deliver({
    type: 'producer.added',
    participantId: 'bob',
    producerId: 'prod-audio-bob',
    kind: 'audio',
    state: { muted: true },
  });
  await new Promise((r) => setTimeout(r, 0));

  // Track event fires AFTER producer.added (the replay-then-WHEP race).
  const subPc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
  subPc._emitTrack(new FakeMediaStreamTrack('audio'));

  assert.equal(subTracks.length, 1);
  assert.equal(subTracks[0].kind, 'audio');
  assert.equal(subTracks[0].muted, true, 'track inherits state.muted from buffered envelope');
  await client.leave();
});

test('producer.state-changed updates matching remote track + emits producerStateChanged', async () => {
  const { client } = buildClient();
  await client.connect();
  const subTracks = [];
  const stateEvents = [];
  client.on('trackPublished', (e) => { if (!e.track.isLocal) subTracks.push(e.track); });
  client.on('producerStateChanged', (e) => stateEvents.push(e));

  const ws = FakeWebSocket.instances[0];
  ws._deliver({
    type: 'producer.added',
    participantId: 'bob',
    producerId: 'prod-audio-bob',
    kind: 'audio',
    state: { muted: false },
  });
  await new Promise((r) => setTimeout(r, 0));
  const subPc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
  subPc._emitTrack(new FakeMediaStreamTrack('audio'));

  assert.equal(subTracks[0].muted, false);

  // Bob mutes audio. Server fans out producer.state-changed.
  ws._deliver({
    type: 'producer.state-changed',
    participantId: 'bob',
    producerId: 'prod-audio-bob',
    kind: 'audio',
    state: { muted: true },
  });

  assert.equal(subTracks[0].muted, true, 'remote track applies state update');
  assert.equal(stateEvents.length, 1);
  assert.equal(stateEvents[0].producerId, 'prod-audio-bob');
  assert.deepEqual(stateEvents[0].state, { muted: true });
  await client.leave();
});

test('producer.state-changed of a different kind does NOT mutate other-kind tracks', async () => {
  const { client } = buildClient();
  await client.connect();
  const subTracks = [];
  client.on('trackPublished', (e) => { if (!e.track.isLocal) subTracks.push(e.track); });

  const ws = FakeWebSocket.instances[0];
  ws._deliver({
    type: 'producer.added', participantId: 'bob',
    producerId: 'prod-audio-bob', kind: 'audio', state: { muted: false },
  });
  ws._deliver({
    type: 'producer.added', participantId: 'bob',
    producerId: 'prod-video-bob', kind: 'video', state: { muted: false },
  });
  await new Promise((r) => setTimeout(r, 0));
  const subPc = FakeRTCPeerConnection.instances[FakeRTCPeerConnection.instances.length - 1];
  subPc._emitTrack(new FakeMediaStreamTrack('audio'));
  subPc._emitTrack(new FakeMediaStreamTrack('video'));

  ws._deliver({
    type: 'producer.state-changed', participantId: 'bob',
    producerId: 'prod-audio-bob', kind: 'audio', state: { muted: true },
  });

  const audio = subTracks.find((t) => t.kind === 'audio');
  const video = subTracks.find((t) => t.kind === 'video');
  assert.equal(audio.muted, true);
  assert.equal(video.muted, false, 'video track unaffected by audio mute');
  await client.leave();
});

test('setProducerState() PATCHes the server', async () => {
  const { client, fetch } = buildClient({}, [
    {
      url: /\/producers\/.*\/state$/,
      method: 'PATCH',
      status: 200,
      body: JSON.stringify({
        producerId: 'prod-x', participantId: 'alice', kind: 'audio',
        state: { muted: true }, changed: true,
      }),
    },
  ]);
  await client.connect();
  const result = await client.setProducerState('prod-x', { muted: true });
  assert.equal(result.changed, true);
  assert.deepEqual(result.state, { muted: true });

  const patches = fetch.calls.filter((c) => (c.init && c.init.method === 'PATCH') && /\/state$/.test(c.url));
  assert.equal(patches.length, 1);
  assert.match(patches[0].url, /\/api\/channels\/arn%3Ac1\/producers\/prod-x\/state$/);
  assert.equal(JSON.parse(patches[0].init.body).muted, true);
  await client.leave();
});

test('setLocalTrackMuted() flips enabled immediately + PATCHes once producerId known', async () => {
  const { client, fetch } = buildClient({}, [
    {
      url: /\/producers\/.*\/state$/,
      method: 'PATCH',
      status: 200,
      body: JSON.stringify({
        producerId: 'prod-audio-alice', participantId: 'alice', kind: 'audio',
        state: { muted: true }, changed: true,
      }),
    },
  ]);
  await client.connect();
  const audio = new FakeMediaStreamTrack('audio');
  const video = new FakeMediaStreamTrack('video');
  await client.publishCamera({ audio, video });

  // Before producer.added arrives the call still queues (instant UX) but
  // can't PATCH yet — producer ID is unknown.
  const queued = await client.setLocalTrackMuted('audio', true);
  assert.equal(queued.queued, true);
  assert.equal(audio.enabled, false, 'instant local feedback even when queued');

  // Server now confirms the producer; lvs-client caches the producerId.
  const ws = FakeWebSocket.instances[0];
  ws._deliver({
    type: 'producer.added',
    participantId: 'alice',
    producerId: 'prod-audio-alice',
    kind: 'audio',
    state: { muted: false },
  });
  await new Promise((r) => setTimeout(r, 0));

  // The queued mute FLUSHES as soon as the self-echo lands (2026-08-21):
  // previously the pre-echo toggle was lost forever and peers kept
  // rendering live video. One reconciliation PATCH fires on echo.
  const flushPatches = fetch.calls.filter((c) => (c.init && c.init.method === 'PATCH') && /\/state$/.test(c.url));
  assert.equal(flushPatches.length, 1, 'queued mute reconciles on producer.added echo');

  // Toggle again — explicit PATCH on top of the flush.
  const patched = await client.setLocalTrackMuted('audio', true);
  assert.equal(patched.changed, true);
  assert.equal(audio.enabled, false);

  const patches = fetch.calls.filter((c) => (c.init && c.init.method === 'PATCH') && /\/state$/.test(c.url));
  assert.equal(patches.length, 2);
  await client.leave();
});

test('producer.removed clears the index + the local producerId cache', async () => {
  const { client } = buildClient({}, [
    {
      url: /\/producers\/.*\/state$/,
      method: 'PATCH',
      status: 200,
      body: JSON.stringify({
        producerId: 'prod-audio-alice', participantId: 'alice', kind: 'audio',
        state: { muted: true }, changed: true,
      }),
    },
  ]);
  await client.connect();
  const audio = new FakeMediaStreamTrack('audio');
  await client.publishCamera({ audio });
  const ws = FakeWebSocket.instances[0];
  ws._deliver({
    type: 'producer.added', participantId: 'alice',
    producerId: 'prod-audio-alice', kind: 'audio', state: { muted: false },
  });
  await new Promise((r) => setTimeout(r, 0));

  // Sanity: local cache populated → PATCH fires (not queued).
  const before = await client.setLocalTrackMuted('audio', true);
  assert.equal(before.changed, true);

  ws._deliver({
    type: 'producer.removed', participantId: 'alice',
    producerId: 'prod-audio-alice', kind: 'audio',
  });

  // After removal, the local producer cache should be empty again.
  const after = await client.setLocalTrackMuted('audio', false);
  assert.equal(after.queued, true, 'producerId cache cleared on producer.removed');
  await client.leave();
});
