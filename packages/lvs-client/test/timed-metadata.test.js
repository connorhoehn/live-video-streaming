// Timed metadata (LVS `timed.metadata` stage frame, IVS PutMetadata) for
// WebRTC viewers.
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import { StageDiscovery } from '../src/discovery.js';
import { FakeRTCPeerConnection, FakeWebSocket, makeFetchMock, makeTestJwt } from './_mocks.js';

test('StageDiscovery forwards timed.metadata as a named event', async () => {
  FakeWebSocket.reset();
  const d = new StageDiscovery({
    httpOrigin: 'https://lvs.example', channelArn: 'arn:c1', token: 'tok',
    participantId: 'alice', WebSocketImpl: FakeWebSocket,
  });
  const seen = [];
  d.on('timed.metadata', (m) => seen.push(m));
  d.on('message', (m) => seen.push(['generic', m]));
  await d.start();
  const frame = { type: 'timed.metadata', channelArn: 'arn:c1', id: 'cue-1', payload: 'p', startDate: '2026-11-09T12:00:00.000Z' };
  FakeWebSocket.instances[0]._deliver(frame);
  d.stop();
  assert.deepEqual(seen, [frame]);
});

test('LvsClient emits timedMetadata with the raw payload', async () => {
  FakeRTCPeerConnection.reset();
  FakeWebSocket.reset();
  const client = new LvsClient({
    endpoint: 'https://lvs.example',
    token: makeTestJwt({ participantId: 'alice', channelArn: 'arn:c1' }),
    RTCPeerConnectionImpl: FakeRTCPeerConnection,
    WebSocketImpl: FakeWebSocket,
    fetchImpl: makeFetchMock([]),
    audioLevelHz: 0,
  });
  await client.connect();
  const events = [];
  client.on('timedMetadata', (e) => events.push(e));
  const ws = FakeWebSocket.instances[0];
  ws._deliver({
    type: 'timed.metadata', channelArn: 'arn:c1', eventId: 'sfu-0:7', sourceNodeId: 'sfu-0',
    occurredAt: '2026-11-09T12:00:00.000Z',
    id: 'poll-1', payload: '{"q":"Who wins?"}', startDate: '2026-11-09T12:00:01.000Z',
  });
  ws._deliver({ type: 'timed.metadata', channelArn: 'arn:c1' }); // malformed: ignored
  assert.deepEqual(events, [{
    id: 'poll-1', payload: '{"q":"Who wins?"}', startDate: '2026-11-09T12:00:01.000Z', channelArn: 'arn:c1',
  }]);
  await client.leave();
});
