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

function setupServer({ arn, roomManager, nodeId, env, denyList } = {}) {
  // Apply env overrides (heartbeat interval, replay buffer size/TTL) BEFORE
  // freshRequire of stageWsServer — the module reads them at load time so
  // tests can shrink the heartbeat interval down to <100ms.
  const prevEnv = {};
  if (env) {
    for (const k of Object.keys(env)) {
      prevEnv[k] = process.env[k];
      process.env[k] = env[k];
    }
  }

  // Re-require so each test starts from clean module state (keys cache,
  // _jwksCache in bearerAuth, etc.).
  freshRequire('../src/auth/keys');
  freshRequire('../src/auth/participantTokens');
  const ba = freshRequire('../src/auth/bearerAuth');
  if (ba._resetJwksCache) ba._resetJwksCache();

  const StreamEventsHub = freshRequire('../src/ws/streamEvents');
  const stageWsServer = freshRequire('../src/ws/stageWsServer');

  // Restore env after module load so other tests aren't affected by lingering
  // overrides.
  for (const k of Object.keys(prevEnv)) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }

  const streamEventsHub = new StreamEventsHub();
  // Wire a nodeId so emit() stamps `${nodeId}:${seq}` eventIds — the
  // gap-replay path requires this prefix to compare client lastEventId
  // against locally-buffered frames.
  if (nodeId) {
    const fakePubsub = { subscribe: () => 'sub', publish: () => Promise.resolve() };
    streamEventsHub.setClusterAdapter({ pubsub: fakePubsub }, nodeId);
  }

  const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  stageWsServer.attach(httpServer, { streamEventsHub, roomManager, nodeId, denyList });

  return { httpServer, streamEventsHub, stageWsServer };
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

  // v3.1: getRoomProducers is now called TWICE per subscribe — once
  // to build the atomic snapshot folded into the `subscribed` ack
  // (Agent 2 audit), once for the legacy per-frame producer.added
  // replay still emitted for older lvs-client versions. Both passes
  // use the SAME self-exclusion contract.
  assert.strictEqual(calls.length, 2, 'getRoomProducers called twice: snapshot + legacy replay');
  for (const c of calls) {
    assert.strictEqual(c.roomArn, arn);
    assert.strictEqual(c.selfParticipantId, 'p-alice');
  }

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

  // v3.1: 2 calls (snapshot + legacy replay). Both must still query
  // even on an empty room so the late joiner sees the same answer.
  assert.strictEqual(calls.length, 2, 'getRoomProducers still queried twice even when empty');
  for (const c of calls) {
    assert.strictEqual(c.selfParticipantId, 'p-solo');
  }

  const added = messages.filter((m) => m.type === 'producer.added');
  assert.strictEqual(added.length, 0,
    `expected no producer.added frames; got ${JSON.stringify(added)}`);
  assert.strictEqual(messages.length, 1,
    `expected only the subscribed ack; got ${JSON.stringify(messages)}`);

  ws.close();
  await new Promise((r) => httpServer.close(r));
}

// ── hub#1245: gap-replay buffer + heartbeat ────────────────────────────

async function testGapReplayWithMatchingNodeId() {
  // Same-pod reconnect: client carries lastEventId from this pod's seq, so
  // the server replays only the frames it missed during the gap.
  const arn = 'arn:test:stage-gap-A';
  const nodeId = 'sfu-test-A';
  const { httpServer, streamEventsHub } = setupServer({ arn, nodeId });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'subscriber' });

  const port = await listen(httpServer);

  // First session — receive 3 events, record the most recent eventId.
  const c1 = openWs(port, arn);
  await waitFor(c1.ws, 'open');
  c1.ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'p-alice', token }));
  await waitForMessage(c1.messages, (m) => m.type === 'subscribed');

  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-1', participantId: 'p-bob',     kind: 'video' });
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-2', participantId: 'p-carol',   kind: 'audio' });
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-3', participantId: 'p-dan',     kind: 'video' });

  await waitForMessage(c1.messages, (m) => m.type === 'producer.added' && m.producerId === 'pr-3');
  const lastSeen = c1.messages.filter((m) => m.eventId).pop().eventId;
  assert.match(lastSeen, /^sfu-test-A:\d+$/, `expected nodeId-prefixed eventId; got ${lastSeen}`);

  // Disconnect — frames 4 and 5 happen while client is offline.
  c1.ws.close();
  await new Promise((r) => setTimeout(r, 30));
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-4', participantId: 'p-eve',  kind: 'video' });
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-5', participantId: 'p-faye', kind: 'audio' });

  // Reconnect, carry lastEventId — server should replay pr-4 + pr-5.
  const c2 = openWs(port, arn);
  await waitFor(c2.ws, 'open');
  c2.ws.send(JSON.stringify({
    type: 'subscribe-channel',
    channelArn: arn,
    participantId: 'p-alice',
    token,
    lastEventId: lastSeen,
  }));

  await waitForMessage(c2.messages, (m) => m.type === 'subscribed');
  const replay4 = await waitForMessage(c2.messages, (m) => m.type === 'producer.added' && m.producerId === 'pr-4');
  const replay5 = await waitForMessage(c2.messages, (m) => m.type === 'producer.added' && m.producerId === 'pr-5');
  assert.ok(replay4.eventId, 'replayed frame must carry the original eventId');
  assert.ok(replay5.eventId);

  // Settle and confirm only the two missed frames were delivered (no
  // re-replay of pr-1..3, no extras).
  await new Promise((r) => setTimeout(r, 50));
  const added = c2.messages.filter((m) => m.type === 'producer.added');
  assert.strictEqual(added.length, 2,
    `expected exactly 2 replayed frames; got ${JSON.stringify(added)}`);

  c2.ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function testGapReplaySkippedForCrossPodLastEventId() {
  // Cross-pod failover: client's lastEventId comes from a different pod.
  // Server cannot compare seqs across pods, so gap-replay is skipped.
  // Producer-state replay (separate path) is left to reconverge the view.
  const arn = 'arn:test:stage-gap-X';
  const nodeId = 'sfu-test-X';
  const { httpServer, streamEventsHub } = setupServer({ arn, nodeId });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'subscriber' });
  const port = await listen(httpServer);

  // Buffer a frame.
  const seeder = openWs(port, arn);
  await waitFor(seeder.ws, 'open');
  seeder.ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'seeder', token }));
  await waitForMessage(seeder.messages, (m) => m.type === 'subscribed');
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-seed', participantId: 'p-z', kind: 'video' });
  await waitForMessage(seeder.messages, (m) => m.type === 'producer.added');
  seeder.ws.close();
  await new Promise((r) => setTimeout(r, 30));

  // New client claims a lastEventId from a DIFFERENT pod.
  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');
  ws.send(JSON.stringify({
    type: 'subscribe-channel',
    channelArn: arn,
    participantId: 'p-alice',
    token,
    lastEventId: 'sfu-OTHER:1',
  }));
  await waitForMessage(messages, (m) => m.type === 'subscribed');

  // Wait long enough for any (incorrect) gap-replay to have fired.
  await new Promise((r) => setTimeout(r, 80));
  const replayed = messages.filter((m) => m.type === 'producer.added');
  assert.strictEqual(replayed.length, 0,
    `cross-pod lastEventId must not trigger gap-replay; got ${JSON.stringify(replayed)}`);

  ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function testBufferOverflowDropsOldestFrames() {
  // Buffer capped at 3 for this test — emit 5 frames, reconnect with the
  // ORIGINAL lastEventId (1). Only the most recent 3 (3, 4, 5) survive in
  // the buffer; client should receive those 3, not 4 (would require id=2
  // to still be present, which was evicted).
  const arn = 'arn:test:stage-overflow';
  const nodeId = 'sfu-test-O';
  const { httpServer, streamEventsHub } = setupServer({
    arn, nodeId, env: { STAGE_WS_REPLAY_BUFFER_SIZE: '3' },
  });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'subscriber' });
  const port = await listen(httpServer);

  // Initial session captures eventId=1.
  const c1 = openWs(port, arn);
  await waitFor(c1.ws, 'open');
  c1.ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'p', token }));
  await waitForMessage(c1.messages, (m) => m.type === 'subscribed');
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-1', participantId: 'a', kind: 'video' });
  const first = await waitForMessage(c1.messages, (m) => m.type === 'producer.added');
  assert.equal(first.eventId, `${nodeId}:1`);
  c1.ws.close();
  await new Promise((r) => setTimeout(r, 30));

  // 4 more frames while offline — buffer evicts id=1 and id=2, keeps 3/4/5.
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-2', participantId: 'b', kind: 'video' });
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-3', participantId: 'c', kind: 'video' });
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-4', participantId: 'd', kind: 'video' });
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-5', participantId: 'e', kind: 'video' });

  // Reconnect with lastEventId=1.
  const c2 = openWs(port, arn);
  await waitFor(c2.ws, 'open');
  c2.ws.send(JSON.stringify({
    type: 'subscribe-channel', channelArn: arn, participantId: 'p', token,
    lastEventId: `${nodeId}:1`,
  }));
  await waitForMessage(c2.messages, (m) => m.type === 'subscribed');
  await new Promise((r) => setTimeout(r, 80));

  const got = c2.messages
    .filter((m) => m.type === 'producer.added')
    .map((m) => m.producerId)
    .sort();
  assert.deepStrictEqual(got, ['pr-3', 'pr-4', 'pr-5'],
    `buffer-size=3 should yield only the 3 most recent; got ${JSON.stringify(got)}`);

  c2.ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function testNoGapReplayWhenLastEventIdIsCurrent() {
  // Reconnect with the most recent eventId — server has nothing newer to
  // replay; client receives only the `subscribed` ack.
  const arn = 'arn:test:stage-no-gap';
  const nodeId = 'sfu-test-N';
  const { httpServer, streamEventsHub } = setupServer({ arn, nodeId });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'subscriber' });
  const port = await listen(httpServer);

  const c1 = openWs(port, arn);
  await waitFor(c1.ws, 'open');
  c1.ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'p', token }));
  await waitForMessage(c1.messages, (m) => m.type === 'subscribed');
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-1', participantId: 'a', kind: 'video' });
  const seen = await waitForMessage(c1.messages, (m) => m.type === 'producer.added');
  c1.ws.close();
  await new Promise((r) => setTimeout(r, 30));

  // Reconnect with the latest eventId — should NOT receive a replay frame.
  const c2 = openWs(port, arn);
  await waitFor(c2.ws, 'open');
  c2.ws.send(JSON.stringify({
    type: 'subscribe-channel', channelArn: arn, participantId: 'p', token,
    lastEventId: seen.eventId,
  }));
  await waitForMessage(c2.messages, (m) => m.type === 'subscribed');
  await new Promise((r) => setTimeout(r, 80));
  const added = c2.messages.filter((m) => m.type === 'producer.added');
  assert.strictEqual(added.length, 0,
    `current lastEventId should yield no replay; got ${JSON.stringify(added)}`);

  c2.ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function testHeartbeatKeepsConnectionAliveAndPongsAreTracked() {
  // Aggressive ping interval (50ms) — confirm a normal Node ws client (which
  // auto-pongs) survives multiple ping cycles without being terminated.
  const arn = 'arn:test:stage-heartbeat';
  const { httpServer } = setupServer({ arn, env: { STAGE_WS_PING_INTERVAL_MS: '50' } });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'subscriber' });
  const port = await listen(httpServer);

  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');
  ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'p', token }));
  await waitForMessage(messages, (m) => m.type === 'subscribed');

  // Track pong frames received by our test client — `ws` auto-responds to
  // pings, but it also emits a 'ping' event so we can count them.
  let pingsReceived = 0;
  ws.on('ping', () => { pingsReceived += 1; });

  // Wait ~3 ping intervals.
  await new Promise((r) => setTimeout(r, 175));

  assert.ok(pingsReceived >= 2,
    `expected at least 2 server pings in 175ms (interval=50ms); got ${pingsReceived}`);
  assert.strictEqual(ws.readyState, 1,
    'normally-pong-ing client must not be terminated by heartbeat sweep');

  ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function testHeartbeatTerminatesStaleClient() {
  // Suppress the auto-pong by intercepting the ping event on the test
  // client — simulates a dead browser that the TCP socket hasn't yet noticed.
  // The server's next sweep (50ms later) sees isAlive===false and terminates.
  const arn = 'arn:test:stage-heartbeat-stale';
  const { httpServer } = setupServer({ arn, env: { STAGE_WS_PING_INTERVAL_MS: '50' } });
  const pt = require('../src/auth/participantTokens');
  const token = pt.sign({ arn, role: 'subscriber' });
  const port = await listen(httpServer);

  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');
  ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId: 'p', token }));
  await waitForMessage(messages, (m) => m.type === 'subscribed');

  // Monkey-patch `pong` send to be a no-op so the server never observes our
  // liveness. Need to also drop the auto-pong response. `ws` library lets
  // us prevent it by overriding the internal pong method.
  ws.pong = () => { /* silenced — simulate dead client */ };

  // Wait long enough for: tick1 marks isAlive=false, tick2 terminates.
  // 50ms interval ⇒ wait ~140ms.
  const closeP = waitFor(ws, 'close', 600);
  await closeP;
  assert.notStrictEqual(ws.readyState, 1, 'stale client must be terminated');

  await new Promise((r) => httpServer.close(r));
}

// Kicked participants cannot resubscribe: the denylist (arn + id) is
// checked against every identity the token carries, so a re-minted token
// with a new per-call participantId is still refused.
function fakeDenyList(entries) {
  return { connected: true, isDenied: async (arn, id) => entries.includes(`${arn}|${id}`) };
}

// makeToken runs after setupServer: it re-requires the signing keys.
async function subscribeOutcome(arn, denyList, makeToken, participantId) {
  const { httpServer } = setupServer({ arn, denyList });
  const token = makeToken(require('../src/auth/participantTokens'));
  const port = await listen(httpServer);
  const { ws, messages } = openWs(port, arn);
  await waitFor(ws, 'open');
  ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId, token }));
  const outcome = await Promise.race([
    waitFor(ws, 'close', 2000).then(([code]) => ({ closed: code })),
    waitForMessage(messages, (m) => m.type === 'subscribed', 2000).then(() => ({ subscribed: true })),
  ]);
  try { ws.close(); } catch (_) { /* */ }
  await new Promise((r) => httpServer.close(r));
  return { outcome, messages };
}

async function testDenylistedTokenIdentityIsRejected() {
  const arn = 'arn:test:stage-deny';
  // Kicked under per-call id user-1-k1; the fresh token keeps sub user-1.
  const fresh = (pt) => pt.sign({ arn, role: 'publisher', userId: 'user-1', participantId: 'user-1-k2' });
  const bySub = await subscribeOutcome(arn, fakeDenyList([`${arn}|user-1`]), fresh, 'user-1-k2');
  assert.strictEqual(bySub.outcome.closed, 4403, JSON.stringify(bySub));
  const err = bySub.messages.find((m) => m.type === 'error');
  assert.strictEqual(err && err.code, 403);

  const { deriveMemberId } = require('../src/auth/memberId');
  const byMid = await subscribeOutcome(arn, fakeDenyList([`${arn}|${deriveMemberId(arn, 'user-1')}`]), fresh, 'user-1-k2');
  assert.strictEqual(byMid.outcome.closed, 4403, JSON.stringify(byMid));
}

async function testDenylistOtherChannelOrUserStillSubscribes() {
  const arn = 'arn:test:stage-deny-2';
  const token = (pt) => pt.sign({ arn, role: 'subscriber', userId: 'user-2', participantId: 'user-2-k1' });
  const res = await subscribeOutcome(arn, fakeDenyList(['arn:other|user-2', `${arn}|user-1`]), token, 'user-2-k1');
  assert.deepStrictEqual(res.outcome, { subscribed: true });
}

// A kick closes the kicked person's already-open stage sockets, on every
// pod: the denylist add made on one pod reaches the others over pub/sub.
// Real DenyList instances (one per pod) over a shared in-memory Redis and
// bus; the socket lives on pod B, the kick is made on pod A.
function sharedDenyListBackend() {
  const store = new Map();
  const client = {
    async set(k, v, opts = {}) {
      if (opts.NX && store.has(k)) return null;
      store.set(k, String(v));
      return 'OK';
    },
    async get(k) { return store.has(k) ? store.get(k) : null; },
    async del(k) { return store.delete(k) ? 1 : 0; },
  };
  const handlers = new Map();
  const pubsub = {
    subscribe(topic, fn) { if (!handlers.has(topic)) handlers.set(topic, []); handlers.get(topic).push(fn); return `sub-${topic}`; },
    async publish(topic, payload) { for (const fn of handlers.get(topic) || []) fn(topic, payload); },
  };
  const DenyList = require('../src/services/denyList');
  const pod = (nodeId) => new DenyList({ redisMesh: { connected: true, client }, clusterAdapter: { pubsub }, nodeId });
  return { pod, store };
}

async function testKickClosesOpenStageSocketsOnEveryPod() {
  const arn = 'arn:test:stage-kick';
  const backend = sharedDenyListBackend();
  const podA = backend.pod('pod-a');
  const podB = backend.pod('pod-b');
  const { httpServer, stageWsServer } = setupServer({ arn, denyList: podB });
  const pt = require('../src/auth/participantTokens');
  const port = await listen(httpServer);

  async function subscribe(token, participantId) {
    const c = openWs(port, arn);
    await waitFor(c.ws, 'open');
    c.ws.send(JSON.stringify({ type: 'subscribe-channel', channelArn: arn, participantId, token }));
    await waitForMessage(c.messages, (m) => m.type === 'subscribed');
    return c;
  }
  const kicked = await subscribe(pt.sign({ arn, role: 'publisher', userId: 'user-k', participantId: 'user-k-call1' }), 'user-k-call1');
  const kickedTab2 = await subscribe(pt.sign({ arn, role: 'subscriber', userId: 'user-k', participantId: 'user-k-call1' }), 'user-k-call1');
  const bystander = await subscribe(pt.sign({ arn, role: 'publisher', userId: 'user-b', participantId: 'user-b-call1' }), 'user-b-call1');

  const closes = [waitFor(kicked.ws, 'close', 2000), waitFor(kickedTab2.ws, 'close', 2000)];
  // Kicked by per-call participant id, on the other pod.
  assert.strictEqual(await podA.add(arn, 'user-k-call1', { reason: 'kick' }), true);
  const [[code1], [code2]] = await Promise.all(closes);
  assert.strictEqual(code1, stageWsServer.CLOSE_KICKED);
  assert.strictEqual(code2, stageWsServer.CLOSE_KICKED);
  assert.strictEqual(stageWsServer.CLOSE_KICKED, 4410);
  const err = kicked.messages.find((m) => m.type === 'error');
  assert.strictEqual(err && err.code, 403);

  // Bystander untouched.
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(bystander.ws.readyState, WebSocket.OPEN);

  // The kicked token's other identities are denied too, so a re-minted
  // token (new per-call id, same user) is refused on subscribe.
  const { deriveMemberId } = require('../src/auth/memberId');
  assert.strictEqual(await podA.isDenied(arn, 'user-k'), true);
  assert.strictEqual(await podA.isDenied(arn, deriveMemberId(arn, 'user-k')), true);
  const again = openWs(port, arn);
  await waitFor(again.ws, 'open');
  again.ws.send(JSON.stringify({
    type: 'subscribe-channel', channelArn: arn, participantId: 'user-k-call2',
    token: pt.sign({ arn, role: 'publisher', userId: 'user-k', participantId: 'user-k-call2' }),
  }));
  const [code3] = await waitFor(again.ws, 'close', 2000);
  assert.strictEqual(code3, 4403);

  // A kick in another channel, or of a screen share, closes nothing here.
  await podA.add('arn:test:other', 'user-b-call1');
  await podA.add(arn, 'user-b-call1:screen');
  await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(bystander.ws.readyState, WebSocket.OPEN);

  bystander.ws.close();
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
  results.push(await runTest('denylisted token identity is refused (4403)', testDenylistedTokenIdentityIsRejected));
  results.push(await runTest('denylist for another channel/user does not refuse', testDenylistOtherChannelOrUserStillSubscribes));
  results.push(await runTest('a kick closes the kicked person\'s open stage sockets on every pod (4410)', testKickClosesOpenStageSocketsOnEveryPod));

  console.log('\n=== stage WS resilience (hub#1245) ===');
  results.push(await runTest('gap-replay sends missed frames on same-pod reconnect', testGapReplayWithMatchingNodeId));
  results.push(await runTest('cross-pod lastEventId skips gap-replay safely', testGapReplaySkippedForCrossPodLastEventId));
  results.push(await runTest('buffer overflow drops oldest frames; only the cap survives', testBufferOverflowDropsOldestFrames));
  results.push(await runTest('reconnect at current eventId triggers no gap-replay', testNoGapReplayWhenLastEventIdIsCurrent));
  results.push(await runTest('server ping keeps a pong-responsive client connected', testHeartbeatKeepsConnectionAliveAndPongsAreTracked));
  results.push(await runTest('heartbeat sweep terminates a client that stops ponging', testHeartbeatTerminatesStaleClient));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
