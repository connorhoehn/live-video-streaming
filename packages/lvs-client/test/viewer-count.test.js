// Channel viewer count delivered over the stage WS (`viewer-count.changed`).
import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsClient } from '../src/client.js';
import { StageDiscovery } from '../src/discovery.js';
import { FakeRTCPeerConnection, FakeWebSocket, makeFetchMock, makeTestJwt } from './_mocks.js';

function buildClient() {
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
  return client;
}

test('StageDiscovery forwards viewer-count.changed as a named event', async () => {
  FakeWebSocket.reset();
  const d = new StageDiscovery({
    httpOrigin: 'https://lvs.example', channelArn: 'arn:c1', token: 'tok',
    participantId: 'alice', WebSocketImpl: FakeWebSocket,
  });
  const seen = [];
  d.on('viewer-count.changed', (m) => seen.push(m));
  d.on('message', (m) => seen.push(['generic', m]));
  await d.start();
  FakeWebSocket.instances[0]._deliver({ type: 'viewer-count.changed', viewerCount: 3, approximate: false });
  d.stop();
  assert.deepEqual(seen, [{ type: 'viewer-count.changed', viewerCount: 3, approximate: false }]);
});

test('viewerCount is null until the first frame, then follows the server', async () => {
  const client = buildClient();
  await client.connect();
  assert.equal(client.viewerCount, null);
  assert.equal(client.viewerCountApproximate, false);
  const events = [];
  client.on('viewerCountChanged', (e) => events.push(e));
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'viewer-count.changed', channelArn: 'arn:c1', occurredAt: 't1', viewerCount: 12, approximate: false });
  ws._deliver({ type: 'viewer-count.changed', channelArn: 'arn:c1', occurredAt: 't2', viewerCount: 12500, approximate: true });
  assert.equal(client.viewerCount, 12500);
  assert.equal(client.viewerCountApproximate, true);
  assert.deepEqual(events, [
    { viewerCount: 12, approximate: false, channelArn: 'arn:c1', occurredAt: 't1' },
    { viewerCount: 12500, approximate: true, channelArn: 'arn:c1', occurredAt: 't2' },
  ]);
  client.destroy();
});

test('an unchanged count emits nothing; a change in approximate alone does', async () => {
  const client = buildClient();
  await client.connect();
  const events = [];
  client.on('viewerCountChanged', (e) => events.push([e.viewerCount, e.approximate]));
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'viewer-count.changed', viewerCount: 5, approximate: false });
  ws._deliver({ type: 'viewer-count.changed', viewerCount: 5, approximate: false });
  ws._deliver({ type: 'viewer-count.changed', viewerCount: 5, approximate: true });
  ws._deliver({ type: 'viewer-count.changed', viewerCount: 0, approximate: false });
  assert.deepEqual(events, [[5, false], [5, true], [0, false]]);
  client.destroy();
});

test('malformed counts are ignored and keep the last value', async () => {
  const client = buildClient();
  await client.connect();
  const events = [];
  client.on('viewerCountChanged', (e) => events.push(e.viewerCount));
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'viewer-count.changed', viewerCount: 7 });
  for (const bad of [-1, 1.5, '8', null, undefined, Number.NaN, Infinity]) {
    ws._deliver({ type: 'viewer-count.changed', viewerCount: bad });
  }
  assert.deepEqual(events, [7]);
  assert.equal(client.viewerCount, 7);
  assert.equal(client.viewerCountApproximate, false);
  client.destroy();
});
