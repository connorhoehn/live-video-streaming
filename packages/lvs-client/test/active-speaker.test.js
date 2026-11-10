// Server-side active speaker + audio levels (LVS ActiveSpeakerManager frames
// delivered over the stage WS).
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import { StageDiscovery } from '../src/discovery.js';
import { FakeRTCPeerConnection, FakeWebSocket, makeFetchMock, makeTestJwt, fakeAnswerSdp } from './_mocks.js';

function buildClient(extra = {}) {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const fetch = makeFetchMock([
    {
      url: /\/whep\?/, method: 'POST', status: 201,
      body: fakeAnswerSdp(['audio', 'video']),
      headers: { Location: '/api/channels/arn:c1/whep/sub-abc' },
    },
    { url: /\/whip\/|\/whep\//, method: 'DELETE', status: 204, body: '' },
  ]);
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: fetch,
    audioLevelHz: 0,
    ...extra,
  });
  return { client };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

test('StageDiscovery forwards active-speaker.changed as a named event', async () => {
  FakeWebSocket.reset();
  const d = new StageDiscovery({
    httpOrigin: 'https://lvs.example', channelArn: 'arn:c1', token: 'tok',
    participantId: 'alice', WebSocketImpl: FakeWebSocket,
  });
  const seen = [];
  d.on('active-speaker.changed', (m) => seen.push(m));
  d.on('message', (m) => seen.push(['generic', m]));
  await d.start();
  FakeWebSocket.instances[0]._deliver({ type: 'active-speaker.changed', participantId: 'bob', producerId: 'pb' });
  d.stop();
  assert.deepEqual(seen, [{ type: 'active-speaker.changed', participantId: 'bob', producerId: 'pb' }]);
});

test('activeSpeakerChanged names remote, local and nobody; repeats are dropped', async () => {
  const { client } = buildClient();
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob', kind: 'audio', producerId: 'pb' });
  await tick();
  const events = [];
  client.on('activeSpeakerChanged', (e) => events.push([e.participantId, e.participant && e.participant.id]));

  ws._deliver({ type: 'active-speaker.changed', participantId: 'bob', producerId: 'pb' });
  ws._deliver({ type: 'active-speaker.changed', participantId: 'bob', producerId: 'pb' });
  assert.equal(client.activeSpeakerId, 'bob');
  assert.equal(client.activeSpeaker.id, 'bob');
  ws._deliver({ type: 'active-speaker.changed', participantId: 'alice', producerId: 'pa' });
  assert.equal(client.activeSpeaker, client.localParticipant);
  ws._deliver({ type: 'active-speaker.changed', participantId: null, producerId: null });
  assert.equal(client.activeSpeaker, null);
  // Someone this client has not discovered yet: id known, participant not.
  ws._deliver({ type: 'active-speaker.changed', participantId: 'zed', producerId: 'pz' });
  assert.deepEqual(events, [['bob', 'bob'], ['alice', 'alice'], [null, null], ['zed', null]]);
  assert.equal(client.activeSpeakerId, 'zed');
  assert.equal(client.activeSpeaker, null);
  await client.leave();
});

test('batched audio.level sets every participant level; absent means silent', async () => {
  const { client } = buildClient();
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob', kind: 'audio', producerId: 'pb' });
  ws._deliver({ type: 'producer.added', participantId: 'carol', kind: 'audio', producerId: 'pc' });
  await tick();
  const changed = [];
  const reports = [];
  client.on('audioLevelChanged', (e) => changed.push([e.participant.id, e.audioLevel]));
  client.on('audioLevels', (e) => reports.push(e.levels.map((l) => [l.participant.id, l.audioLevel, l.volume])));

  ws._deliver({
    type: 'audio.level',
    levels: [
      { participantId: 'bob', producerId: 'pb', volume: -20, level: 0.1 },
      { participantId: 'alice', producerId: 'pa', volume: -30, level: 0.032 },
      { participantId: 'ghost', producerId: 'pg', volume: -10, level: 0.316 },
    ],
  });
  const bob = [...client.participants()].find((p) => p.id === 'bob');
  assert.equal(bob.audioLevel, 0.1);
  assert.equal(client.localParticipant.audioLevel, 0.032);
  assert.deepEqual(reports, [[['bob', 0.1, -20], ['alice', 0.032, -30]]]);
  assert.deepEqual(changed.sort(), [['alice', 0.032], ['bob', 0.1]]);

  // Nobody speaking: everyone drops to 0, once.
  changed.length = 0;
  ws._deliver({ type: 'audio.level', levels: [] });
  ws._deliver({ type: 'audio.level', levels: [] });
  assert.equal(bob.audioLevel, 0);
  assert.equal(client.localParticipant.audioLevel, 0);
  assert.deepEqual(changed.sort(), [['alice', 0], ['bob', 0]]);
  assert.deepEqual(reports.slice(1), [[], []]);
  await client.leave();
});

test('per-participant audio.level frames keep working', async () => {
  const { client } = buildClient();
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob', kind: 'audio', producerId: 'pb' });
  await tick();
  const changed = [];
  client.on('audioLevelChanged', (e) => changed.push([e.participant.id, e.audioLevel]));
  ws._deliver({ type: 'audio.level', participantId: 'bob', level: 0.42 });
  assert.deepEqual(changed, [['bob', 0.42]]);
  await client.leave();
});

test('once the server sends levels, getStats sampling stops writing audioLevel', async () => {
  const { client } = buildClient();
  await client.connect();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob', kind: 'audio', producerId: 'pb' });
  await tick();
  const bob = [...client.participants()].find((p) => p.id === 'bob');
  const stats = new Map([['r', { type: 'inbound-rtp', kind: 'audio', audioLevel: 0.9 }]]);
  const entry = { participant: bob, whep: { pc: { getStats: async () => stats } } };

  await client._sampleAudioLevel(entry);
  assert.equal(bob.audioLevel, 0.9, 'without server levels the sampler is the source');
  ws._deliver({ type: 'audio.level', levels: [{ participantId: 'bob', producerId: 'pb', volume: -40, level: 0.01 }] });
  await client._sampleAudioLevel(entry);
  assert.equal(bob.audioLevel, 0.01, 'server levels win');
  await client.leave();
});
