/**
 * Stage WS delivery of the server-side active-speaker frames.
 *
 *   - attach() points TransportManager.activeSpeakers at streamEventsHub, so
 *     frames the manager sends reach subscribed stage sockets;
 *   - active-speaker.changed reaches the speaker's OWN socket (other frames
 *     naming the subscriber are self-filtered);
 *   - audio.level / active-speaker.changed are live-only: never gap-replayed
 *     and never evict producer frames from the replay buffer;
 *   - a socket subscribing mid-call is told the current dominant speaker.
 *
 * The manager here is the real ActiveSpeakerManager with its sink driven by
 * hand (no mediasoup); test/managers/active-speaker-mediasoup.test.js covers
 * the worker side.
 *
 * Run with: node test/stage-ws-active-speaker.test.js
 */

'use strict';

const assert = require('assert');
const http = require('http');
const { WebSocket } = require('ws');

process.env.LOG_LEVEL = process.env.LOG_LEVEL || 'silent';

const StreamEventsHub = require('../src/ws/streamEvents');
const stageWsServer = require('../src/ws/stageWsServer');
const pt = require('../src/auth/participantTokens');
const { ActiveSpeakerManager } = require('../src/managers/ActiveSpeakerManager');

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function setup({ nodeId } = {}) {
  const streamEventsHub = new StreamEventsHub();
  if (nodeId) {
    streamEventsHub.setClusterAdapter({ pubsub: { subscribe: () => 'sub', publish: () => Promise.resolve() } }, nodeId);
  }
  const activeSpeakers = new ActiveSpeakerManager({ config: { enabled: true } });
  const transportManager = { activeSpeakers };
  const httpServer = http.createServer((_req, res) => { res.writeHead(404); res.end(); });
  stageWsServer.attach(httpServer, { streamEventsHub, transportManager, nodeId });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  return { httpServer, streamEventsHub, activeSpeakers, port: httpServer.address().port };
}

async function subscribe(port, arn, participantId, extra = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/api/channels/${encodeURIComponent(arn)}/ws`);
  const messages = [];
  ws.on('message', (raw) => { try { messages.push(JSON.parse(raw.toString())); } catch (_) { /* */ } });
  await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
  ws.send(JSON.stringify({
    type: 'subscribe-channel', channelArn: arn, participantId,
    token: pt.sign({ arn, role: 'publisher' }), ...extra,
  }));
  await waitForMessage(messages, (m) => m.type === 'subscribed');
  return { ws, messages };
}

async function waitForMessage(messages, pred, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const m = messages.find(pred);
    if (m) return m;
    await sleep(15);
  }
  throw new Error(`timeout waiting for message; got ${JSON.stringify(messages)}`);
}

async function testFramesReachSubscribersIncludingTheSpeaker() {
  const arn = 'arn:test:as-1';
  const { httpServer, activeSpeakers, port } = await setup();
  assert.strictEqual(typeof activeSpeakers._sink, 'function', 'attach() must give the manager a sink');
  const alice = await subscribe(port, arn, 'p-alice');
  const bob = await subscribe(port, arn, 'p-bob');

  activeSpeakers._send(arn, 'active-speaker.changed', { participantId: 'p-alice', producerId: 'pa' });
  activeSpeakers._send(arn, 'audio.level', {
    levels: [{ participantId: 'p-alice', producerId: 'pa', volume: -20, level: 0.1 }],
  });
  for (const c of [alice, bob]) {
    const dom = await waitForMessage(c.messages, (m) => m.type === 'active-speaker.changed');
    assert.strictEqual(dom.participantId, 'p-alice');
    assert.strictEqual(dom.producerId, 'pa');
    assert.strictEqual(dom.channelArn, arn);
    const lvl = await waitForMessage(c.messages, (m) => m.type === 'audio.level');
    assert.deepStrictEqual(lvl.levels, [{ participantId: 'p-alice', producerId: 'pa', volume: -20, level: 0.1 }]);
  }
  // The self-filter still applies to other frames naming the subscriber.
  activeSpeakers._send(arn, 'participant.left', { participantId: 'p-alice' });
  await waitForMessage(bob.messages, (m) => m.type === 'participant.left');
  await sleep(50);
  assert.ok(!alice.messages.some((m) => m.type === 'participant.left'), 'participant.left must stay self-filtered');

  alice.ws.close();
  bob.ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function testLiveOnlyFramesAreNotGapReplayed() {
  const arn = 'arn:test:as-2';
  const nodeId = 'sfu-as';
  const { httpServer, streamEventsHub, port } = await setup({ nodeId });
  const c1 = await subscribe(port, arn, 'p-carol');
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-1', participantId: 'p-bob', kind: 'audio' });
  await waitForMessage(c1.messages, (m) => m.type === 'producer.added');
  const lastSeen = c1.messages.filter((m) => m.eventId).pop().eventId;
  c1.ws.close();
  await sleep(30);

  // While offline: a producer frame between many live-only frames — more
  // than the default 200-entry buffer, so buffering them would evict pr-2.
  for (let i = 0; i < 150; i++) streamEventsHub.emit(arn, 'audio.level', { levels: [] });
  streamEventsHub.emit(arn, 'producer.added', { producerId: 'pr-2', participantId: 'p-dan', kind: 'audio' });
  for (let i = 0; i < 150; i++) {
    streamEventsHub.emit(arn, 'active-speaker.changed', { participantId: 'p-dan', producerId: 'pr-2' });
  }

  const c2 = await subscribe(port, arn, 'p-carol', { lastEventId: lastSeen });
  await waitForMessage(c2.messages, (m) => m.type === 'producer.added' && m.producerId === 'pr-2');
  await sleep(50);
  const live = c2.messages.filter((m) => m.type === 'audio.level' || m.type === 'active-speaker.changed');
  assert.deepStrictEqual(live, [], 'live-only frames must not be gap-replayed');
  c2.ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function testMidCallSubscriberIsBriefed() {
  const arn = 'arn:test:as-3';
  const { httpServer, activeSpeakers, port } = await setup();
  activeSpeakers.getDominantSpeaker = (a) => (a === arn
    ? { participantId: 'p-erin', producerId: 'pe', userId: 'user-erin' } : null);
  const c = await subscribe(port, arn, 'p-frank');
  const dom = await waitForMessage(c.messages, (m) => m.type === 'active-speaker.changed');
  assert.strictEqual(dom.participantId, 'p-erin');
  assert.strictEqual(dom.userId, 'user-erin');
  assert.ok(!dom.eventId, 'the briefing is not a hub event');

  const other = await subscribe(port, 'arn:test:as-quiet', 'p-frank');
  await sleep(50);
  assert.ok(!other.messages.some((m) => m.type === 'active-speaker.changed'), 'no briefing without a speaker');
  c.ws.close();
  other.ws.close();
  await new Promise((r) => httpServer.close(r));
}

async function main() {
  console.log('\n=== stage WS active speaker ===');
  const results = [];
  results.push(await runTest('frames reach every subscriber, the speaker included', testFramesReachSubscribersIncludingTheSpeaker));
  results.push(await runTest('audio.level / active-speaker.changed are never gap-replayed', testLiveOnlyFramesAreNotGapReplayed));
  results.push(await runTest('a mid-call subscriber is told the current dominant speaker', testMidCallSubscriberIsBriefed));
  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
