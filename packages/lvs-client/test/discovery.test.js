import test from 'node:test';
import assert from 'node:assert/strict';

import { StageDiscovery } from '../src/discovery.js';
import { FakeWebSocket } from './_mocks.js';

test('StageDiscovery connects to /api/channels/:arn/ws and sends subscribe-channel', async () => {
  FakeWebSocket.reset();
  const d = new StageDiscovery({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    WebSocketImpl: FakeWebSocket,
  });
  await d.start();
  const ws = FakeWebSocket.instances[0];
  assert.equal(ws.url, 'wss://lvs.example/api/channels/arn%3Ac1/ws');
  assert.equal(ws.sent.length, 1);
  const frame = JSON.parse(ws.sent[0]);
  assert.equal(frame.type, 'subscribe-channel');
  assert.equal(frame.channelArn, 'arn:c1');
  assert.equal(frame.participantId, 'alice');
  assert.equal(frame.token, 'tok');
  d.stop();
});

test('StageDiscovery dispatches producer.added → producer.added event', async () => {
  FakeWebSocket.reset();
  const d = new StageDiscovery({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    WebSocketImpl: FakeWebSocket,
  });
  const seen = [];
  d.on('producer.added', (m) => seen.push(m));
  d.on('producer.removed', (m) => seen.push(['rem', m]));
  d.on('participant.left', (m) => seen.push(['left', m]));
  d.on('recording.state.changed', (m) => seen.push(['rec', m]));
  d.on('audio.level', (m) => seen.push(['audio', m]));
  await d.start();
  const ws = FakeWebSocket.instances[0];
  ws._deliver({ type: 'producer.added', participantId: 'bob' });
  ws._deliver({ type: 'producer.removed', participantId: 'bob' });
  ws._deliver({ type: 'participant.left', participantId: 'carol' });
  ws._deliver({ type: 'recording.state.changed', state: 'recording' });
  ws._deliver({ type: 'audio.level', participantId: 'bob', level: 0.42 });
  d.stop();
  assert.equal(seen.length, 5);
  assert.equal(seen[0].participantId, 'bob');
  assert.equal(seen[1][0], 'rem');
  assert.equal(seen[2][0], 'left');
  assert.equal(seen[3][0], 'rec');
  assert.equal(seen[4][0], 'audio');
});

test('StageDiscovery auto-reconnects after onclose unless stop()ed', async () => {
  FakeWebSocket.reset();
  const d = new StageDiscovery({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    WebSocketImpl: FakeWebSocket,
    reconnectMs: 5,
  });
  await d.start();
  assert.equal(FakeWebSocket.instances.length, 1);
  // Simulate transport close from the server side.
  FakeWebSocket.instances[0].onclose();
  // Allow the reconnect timer + microtask open to fire.
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(FakeWebSocket.instances.length, 2, 'reconnect should open a new WS');
  d.stop();
});

test('StageDiscovery.stop() prevents further reconnects', async () => {
  FakeWebSocket.reset();
  const d = new StageDiscovery({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    WebSocketImpl: FakeWebSocket,
    reconnectMs: 5,
  });
  await d.start();
  d.stop();
  // After stop(), an onclose fires through close() but should not reconnect.
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(FakeWebSocket.instances.length, 1);
});
