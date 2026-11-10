import test from 'node:test';
import assert from 'node:assert/strict';

import { StageDiscovery } from '../src/discovery.js';
import { VERSION } from '../src/version.js';
import { FakeWebSocket } from './_mocks.js';

test('StageDiscovery connects to /api/channels/:arn/ws?sdkVersion= and sends subscribe-channel', async () => {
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
  assert.equal(ws.url, `wss://lvs.example/api/channels/arn%3Ac1/ws?sdkVersion=lvs-client%2F${VERSION}`);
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

test('StageDiscovery sends lastEventId on reconnect to enable server gap-replay (hub#1245)', async () => {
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

  // First connection: subscribe-channel has NO lastEventId yet.
  const firstWs = FakeWebSocket.instances[0];
  const firstSub = JSON.parse(firstWs.sent[0]);
  assert.equal(firstSub.type, 'subscribe-channel');
  assert.equal(firstSub.lastEventId, undefined,
    'first connect must not include lastEventId');

  // Deliver two frames; client tracks the most recent eventId.
  firstWs._deliver({ type: 'producer.added', participantId: 'bob', eventId: 'sfu-A:7' });
  firstWs._deliver({ type: 'producer.added', participantId: 'carol', eventId: 'sfu-A:8' });

  // Simulate transport close → auto-reconnect.
  firstWs.onclose();
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(FakeWebSocket.instances.length, 2, 'reconnect should open new ws');

  const secondWs = FakeWebSocket.instances[1];
  const secondSub = JSON.parse(secondWs.sent[0]);
  assert.equal(secondSub.type, 'subscribe-channel');
  assert.equal(secondSub.lastEventId, 'sfu-A:8',
    'reconnect must echo the most recently observed eventId');

  d.stop();
});

test('StageDiscovery tracks lastEventId from replayed frames so a second reconnect does not re-replay', async () => {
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

  // First session sees eventId 3.
  FakeWebSocket.instances[0]._deliver({ type: 'producer.added', participantId: 'bob', eventId: 'sfu-A:3' });
  FakeWebSocket.instances[0].onclose();
  await new Promise((r) => setTimeout(r, 25));

  // Second connect echoes lastEventId=3; server replays 4 and 5.
  const second = FakeWebSocket.instances[1];
  assert.equal(JSON.parse(second.sent[0]).lastEventId, 'sfu-A:3');
  second._deliver({ type: 'producer.added', participantId: 'carol', eventId: 'sfu-A:4' });
  second._deliver({ type: 'producer.added', participantId: 'dave',  eventId: 'sfu-A:5' });

  // Another bounce — third connect should now echo 5, not 3.
  second.onclose();
  await new Promise((r) => setTimeout(r, 25));
  const third = FakeWebSocket.instances[2];
  assert.equal(JSON.parse(third.sent[0]).lastEventId, 'sfu-A:5',
    'lastEventId advances through replayed frames');

  d.stop();
});


test('StageDiscovery start() rejects with an Error when the socket errors before subscribing', async () => {
  class FailingWebSocket {
    constructor() {
      this.readyState = 0;
      // A browser reports a failed connect as a bare event, not an Error.
      queueMicrotask(() => { if (this.onerror) this.onerror({ type: 'error' }); });
    }
    send() {}
    close() { this.readyState = 3; }
  }
  const d = new StageDiscovery({
    httpOrigin: 'https://lvs.example',
    channelArn: 'arn:c1',
    token: 'tok',
    participantId: 'alice',
    WebSocketImpl: FailingWebSocket,
  });
  const emitted = [];
  d.on('error', (e) => emitted.push(e));
  await assert.rejects(d.start(), (err) => err instanceof Error && /stage socket error/.test(err.message));
  assert.ok(emitted[0] instanceof Error);
  d.stop();
});
