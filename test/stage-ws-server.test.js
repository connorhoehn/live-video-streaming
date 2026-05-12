/**
 * Integration tests for the Stage discovery WS endpoint (hub#146 G1).
 *
 * Verifies that the `/api/channels/:arn/ws` endpoint the web-broadcast-shim
 * Stage SDK opens after join() (a) authenticates the JWT, (b) subscribes
 * the connection to the per-channel StreamEventsHub, and (c) translates
 * producer.added / producer.removed / participant.left events into the
 * flat JSON frames the shim's _handleWsMessage() / normalizeParticipant()
 * expect.
 *
 * Run with: node test/stage-ws-server.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const { WebSocket } = require('ws');

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function freshRequire(p) {
  delete require.cache[require.resolve(p)];
  return require(p);
}

function setupServer({ arn, roomManager } = {}) {
  // Re-require so each test starts from clean module state (keys cache,
  // _jwksCache in bearerAuth, etc.).
  freshRequire('../src/auth/keys');
  freshRequire('../src/auth/participantTokens');
  const ba = freshRequire('../src/auth/bearerAuth');
  if (ba._resetJwksCache) ba._resetJwksCache();

  const StreamEventsHub = freshRequire('../src/ws/streamEvents');
  const stageWsServer = freshRequire('../src/ws/stageWsServer');

  const streamEventsHub = new StreamEventsHub();
  const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  stageWsServer.attach(httpServer, { streamEventsHub, roomManager });

  return { httpServer, streamEventsHub };
}

async function listen(httpServer) {
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return httpServer.address().port;
}

function openWs(port, arn) {
  const path = `/api/channels/${encodeURIComponent(arn)}/ws`;
  const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`);
  const messages = [];
  ws.on('message', (raw) => {
    try { messages.push(JSON.parse(raw.toString())); } catch (_) { /* */ }
  });
  return { ws, messages };
}

function waitFor(ws, event, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timeout waiting for ${event}`)), timeoutMs);
    ws.once(event, (...args) => { clearTimeout(t); resolve(args); });
  });
}

async function waitForMessage(messages, pred, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const m = messages.find(pred);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`timeout waiting for message; got ${JSON.stringify(messages)}`);
}

// ── Tests ──────────────────────────────────────────────────────────────

async function testSubscribeAndReceiveProducerAdded() {
  const arn = 'arn:test:stage-1';
  const { httpServer, streamEventsHub } = setupServer({ arn });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'publisher' });

  const port = await listen(httpServer);
  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');

  ws.send(JSON.stringify({
    type: 'subscribe-channel',
    channelArn: arn,
    participantId: 'p-alice',
    token,
  }));

  await waitForMessage(messages, (m) => m.type === 'subscribed');

  // Emit a producer.added on the hub — the connected client should receive
  // a flattened frame matching what the shim consumes.
  streamEventsHub.emit(arn, 'producer.added', {
    producerId: 'pr-1',
    participantId: 'p-bob',
    kind: 'video',
    isPiped: false,
  });

  const added = await waitForMessage(messages, (m) => m.type === 'producer.added');
  assert.strictEqual(added.channelArn, arn);
  assert.strictEqual(added.producerId, 'pr-1');
  assert.strictEqual(added.participantId, 'p-bob');
  assert.strictEqual(added.kind, 'video');

  // Disconnect drops the subscription.
  ws.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(streamEventsHub.subscriberCount(arn), 0,
    'subscriber should be removed on close');

  await new Promise((r) => httpServer.close(r));
}

async function testProducerRemovedAndParticipantLeft() {
  const arn = 'arn:test:stage-2';
  const { httpServer, streamEventsHub } = setupServer({ arn });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'subscriber' });

  const port = await listen(httpServer);
  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');
  ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'viewer', token }));
  await waitForMessage(messages, (m) => m.type === 'subscribed');

  streamEventsHub.emit(arn, 'producer.removed', { producerId: 'pr-1', participantId: 'p-bob', kind: 'video' });
  streamEventsHub.emit(arn, 'participant.left', { participantId: 'p-bob' });

  const removed = await waitForMessage(messages, (m) => m.type === 'producer.removed');
  assert.strictEqual(removed.producerId, 'pr-1');
  assert.strictEqual(removed.participantId, 'p-bob');

  const left = await waitForMessage(messages, (m) => m.type === 'participant.left');
  assert.strictEqual(left.participantId, 'p-bob');

  ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function testInvalidTokenIsRejected() {
  const arn = 'arn:test:stage-3';
  const { httpServer } = setupServer({ arn });

  const port = await listen(httpServer);
  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');

  ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'x', token: 'not-a-jwt' }));

  // Server should send an error frame and close.
  const closed = waitFor(ws, 'close', 2000);
  await closed;

  const err = messages.find((m) => m.type === 'error');
  assert.ok(err, `expected error frame; got ${JSON.stringify(messages)}`);
  assert.strictEqual(err.code, 401);

  await new Promise((r) => httpServer.close(r));
}

async function testArnMismatchIsRejected() {
  const arn = 'arn:test:stage-4';
  const otherArn = 'arn:test:other';
  const { httpServer } = setupServer({ arn });
  const pt = require('../src/auth/participantTokens');
  // Token issued for a DIFFERENT arn than the URL path.
  const token = pt.sign({ arn: otherArn, role: 'publisher' });

  const port = await listen(httpServer);
  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');
  ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'x', token }));

  await waitFor(ws, 'close', 2000);
  const err = messages.find((m) => m.type === 'error');
  assert.ok(err, `expected error frame; got ${JSON.stringify(messages)}`);
  assert.strictEqual(err.code, 403);

  await new Promise((r) => httpServer.close(r));
}

async function testParseUrlExtraction() {
  // Path-matching contract: the upgrade listener returns early (lets other
  // handlers — chat, socket.io — claim their own URLs) unless the path is
  // exactly /api/channels/:arn/ws. Exercised here at the parseUrl level
  // so we don't need a co-mounted handler in the test.
  const { parseUrl } = require('../src/ws/stageWsServer');
  assert.strictEqual(parseUrl('/api/channels/arn%3Atest/ws').arn, 'arn:test');
  assert.strictEqual(parseUrl('/api/channels/abc/ws/').arn, 'abc');
  assert.strictEqual(parseUrl('/socket.io/?EIO=4'), null);
  assert.strictEqual(parseUrl('/api/channels/abc/chat/socket'), null);
  assert.strictEqual(parseUrl('/api/channels/abc/whip'), null);
  assert.strictEqual(parseUrl('/ws'), null);
}

async function testLateJoinerReceivesReplayedProducers() {
  // Locks the late-joiner replay contract in stageWsServer (the live-patched
  // path on lines ~130-155). When subscribe-channel arrives and the channel
  // already has producers, the server must synthesize per-producer
  // `producer.added` frames so the joining Stage SDK can auto-subscribe.
  const arn = 'arn:test:stage-replay';
  const calls = [];
  const roomManager = {
    getRoomProducers(roomArn, selfParticipantId) {
      calls.push({ roomArn, selfParticipantId });
      return [
        { id: 'pr-existing-vid', participantId: 'p-bob',     kind: 'video' },
        { id: 'pr-existing-aud', participantId: 'p-charlie', kind: 'audio' },
      ];
    },
  };
  const { httpServer, streamEventsHub } = setupServer({ arn, roomManager });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'subscriber' });

  const port = await listen(httpServer);
  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');

  ws.send(JSON.stringify({
    type: 'subscribe-channel',
    channelArn: arn,
    participantId: 'p-alice',
    token,
  }));

  // Ack arrives first.
  await waitForMessage(messages, (m) => m.type === 'subscribed');

  // Both synthetic producer.added frames are replayed.
  const vid = await waitForMessage(
    messages,
    (m) => m.type === 'producer.added' && m.producerId === 'pr-existing-vid',
  );
  const aud = await waitForMessage(
    messages,
    (m) => m.type === 'producer.added' && m.producerId === 'pr-existing-aud',
  );

  // Self-exclusion contract: getRoomProducers called with the joiner's own id
  // so the SDK doesn't get a frame for its own producer.
  assert.strictEqual(calls.length, 1, 'getRoomProducers should be called once');
  assert.strictEqual(calls[0].roomArn, arn);
  assert.strictEqual(calls[0].selfParticipantId, 'p-alice');

  // Frame shape must match _fanOutLocal (makeHubSubscriber.emit) output:
  // flat top-level fields, channelArn, occurredAt.
  for (const frame of [vid, aud]) {
    assert.strictEqual(frame.type, 'producer.added');
    assert.strictEqual(frame.channelArn, arn);
    assert.ok(frame.occurredAt, 'occurredAt should be present');
    assert.ok(typeof frame.producerId === 'string', 'producerId at top level');
    assert.ok(typeof frame.participantId === 'string', 'participantId at top level');
    assert.ok(typeof frame.kind === 'string', 'kind at top level');
  }
  assert.strictEqual(vid.participantId, 'p-bob');
  assert.strictEqual(vid.kind, 'video');
  assert.strictEqual(aud.participantId, 'p-charlie');
  assert.strictEqual(aud.kind, 'audio');

  // No extra replay frames beyond ack + 2 producers within a short settle window.
  await new Promise((r) => setTimeout(r, 80));
  const replayCount = messages.filter((m) => m.type === 'producer.added').length;
  assert.strictEqual(replayCount, 2, `expected exactly 2 replayed frames; got ${replayCount}`);

  ws.close();
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(streamEventsHub.subscriberCount(arn), 0);
  await new Promise((r) => httpServer.close(r));
}

async function testNoReplayWhenRoomEmpty() {
  // Negative case: empty getRoomProducers result => only the `subscribed`
  // ack arrives, no synthetic frames.
  const arn = 'arn:test:stage-replay-empty';
  const calls = [];
  const roomManager = {
    getRoomProducers(roomArn, selfParticipantId) {
      calls.push({ roomArn, selfParticipantId });
      return [];
    },
  };
  const { httpServer } = setupServer({ arn, roomManager });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'publisher' });

  const port = await listen(httpServer);
  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');

  ws.send(JSON.stringify({
    type: 'subscribe-channel',
    channelArn: arn,
    participantId: 'p-solo',
    token,
  }));

  await waitForMessage(messages, (m) => m.type === 'subscribed');

  // Settle window — any spurious replay frames would land here.
  await new Promise((r) => setTimeout(r, 80));

  assert.strictEqual(calls.length, 1, 'getRoomProducers still queried even when empty');
  assert.strictEqual(calls[0].selfParticipantId, 'p-solo');

  const added = messages.filter((m) => m.type === 'producer.added');
  assert.strictEqual(added.length, 0,
    `expected no producer.added frames; got ${JSON.stringify(added)}`);
  assert.strictEqual(messages.length, 1,
    `expected only the subscribed ack; got ${JSON.stringify(messages)}`);

  ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function main() {
  console.log('\n=== stage WS discovery (hub#146 G1) ===');
  const results = [];
  results.push(await runTest('subscribe-channel + producer.added round-trip', testSubscribeAndReceiveProducerAdded));
  results.push(await runTest('producer.removed + participant.left forwarded', testProducerRemovedAndParticipantLeft));
  results.push(await runTest('invalid token closes connection with 401', testInvalidTokenIsRejected));
  results.push(await runTest('arn mismatch closes connection with 403', testArnMismatchIsRejected));
  results.push(await runTest('parseUrl claims only /api/channels/:arn/ws', testParseUrlExtraction));
  results.push(await runTest('late joiner receives replayed producer.added frames', testLateJoinerReceivesReplayedProducers));
  results.push(await runTest('empty room => no replay, only subscribed ack', testNoReplayWhenRoomEmpty));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
