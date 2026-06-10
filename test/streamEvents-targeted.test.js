/**
 * Wave 6 Stream D — StreamEventsHub membership-aware unicast tests.
 *
 * Covers:
 *   - emit(arn, ...) resolves pods via RoomMembership and calls
 *     peerMessaging.sendToPeer(podId, 'stream-events', msg) for each
 *     viewer-holding pod (skipping self).
 *   - Self never appears in the recipient set even if RoomMembership
 *     returns it.
 *   - Back-compat: missing roomMembership OR peerMessaging falls back to
 *     pubsub broadcast (the legacy path).
 *   - STREAM_EVENTS_TRANSPORT='pubsub' bypasses the peer path entirely.
 *   - STREAM_EVENTS_TRANSPORT='peer' skips the legacy pubsub broadcast
 *     when both deps are wired.
 *   - Receive-side eventId dedup: dual delivery (pubsub + peer) for the
 *     same eventId only fans out once to the local subscribers.
 *   - registerPeerDispatcher wires the inbound handler and delivery
 *     reaches the per-arn subscribers (not wildcards).
 *
 * Run with: node test/streamEvents-targeted.test.js
 */

'use strict';

const assert = require('assert');

function freshHub(envTransport) {
  // Reset env + require cache so STREAM_EVENTS_TRANSPORT is re-parsed at
  // construction time.
  if (envTransport === undefined) {
    delete process.env.STREAM_EVENTS_TRANSPORT;
  } else {
    process.env.STREAM_EVENTS_TRANSPORT = envTransport;
  }
  delete require.cache[require.resolve('../src/ws/streamEvents')];
  const StreamEventsHub = require('../src/ws/streamEvents');
  return new StreamEventsHub();
}

function makeFakePubsub() {
  const handlers = new Map(); // topic -> Set<handler>
  const published = []; // [{topic, payload}]
  return {
    handlers,
    published,
    subscribe(topic, handler) {
      let set = handlers.get(topic);
      if (!set) { set = new Set(); handlers.set(topic, set); }
      set.add(handler);
      return `sub-${Math.random()}`;
    },
    async publish(topic, payload) {
      published.push({ topic, payload });
      const set = handlers.get(topic);
      if (!set) return;
      for (const h of set) {
        try { h(topic, payload); } catch (_) { /* */ }
      }
    },
  };
}

function makeFakePeerMessaging() {
  const sends = []; // [{peerId, topic, payload}]
  return {
    sends,
    async sendToPeer(peerId, topic, payload) {
      sends.push({ peerId, topic, payload });
    },
  };
}

function makeFakeRoomMembership(map) {
  // map: arn -> array of pod ids
  return {
    async getViewerPodsForArn(arn) {
      const arr = map.get(arn);
      return new Set(arr || []);
    },
  };
}

function makeMockSocket() {
  return { received: [], emit(_e, msg) { this.received.push(msg); } };
}

function makeFakePeerDispatcher() {
  const handlers = new Map();
  return {
    handlers,
    handle(topic, fn) { handlers.set(topic, fn); return this; },
    // Test helper: deliver as if a peer sent us this payload.
    _deliver(topic, payload, from = 'sfu-peer') {
      const h = handlers.get(topic);
      if (h) h(payload, from, topic);
    },
  };
}

function runTest(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { console.log(`PASS  ${name}`); return true; })
    .catch((err) => {
      console.error(`FAIL  ${name}: ${err && err.message}`);
      if (err && err.stack) console.error(err.stack);
      return false;
    });
}

// ── Tests ────────────────────────────────────────────────────────────────

async function testTargetedDeliveryToViewerPodsOnly() {
  const hub = freshHub('peer');
  const pubsub = makeFakePubsub();
  const pm = makeFakePeerMessaging();
  const rm = makeFakeRoomMembership(new Map([
    ['arn:test:hot', ['sfu-A', 'sfu-B', 'sfu-C']],
  ]));

  hub.setClusterAdapter({ pubsub }, 'sfu-A');
  hub.setRoomMembership(rm);
  hub.setPeerMessaging(pm);

  hub.emit('arn:test:hot', 'producer.added', { producerId: 'p1' });

  // Give the async resolution a tick.
  await new Promise(r => setImmediate(r));

  // Self (sfu-A) skipped.
  const targets = pm.sends.filter(s => s.topic === 'stream-events').map(s => s.peerId).sort();
  assert.deepStrictEqual(targets, ['sfu-B', 'sfu-C'],
    `expected unicast to sfu-B + sfu-C, got: ${JSON.stringify(targets)}`);

  // Payload shape mirrors the legacy pubsub envelope.
  const sample = pm.sends[0].payload;
  assert.strictEqual(sample.type, 'producer.added');
  assert.strictEqual(sample.channelArn, 'arn:test:hot');
  assert.strictEqual(sample.sourceNodeId, 'sfu-A');
  assert.ok(sample.eventId, 'eventId must be stamped');

  // In 'peer' mode the legacy CLUSTER_TOPIC publish is skipped — only the
  // wildcard topic appears in the pubsub trail.
  const clusterPublishes = pubsub.published.filter(p => p.topic === 'stream-events');
  assert.strictEqual(clusterPublishes.length, 0,
    `peer mode should not broadcast to CLUSTER_TOPIC, got ${clusterPublishes.length}`);
  const wildcardPublishes = pubsub.published.filter(p => p.topic === 'stream-events-wildcard');
  assert.strictEqual(wildcardPublishes.length, 1,
    'wildcard topic should always be used in peer mode');
}

async function testBackCompatNoRoomMembershipFallsBackToPubsub() {
  // Without roomMembership wired, peer path silently degrades to pubsub
  // broadcast — matches the old behavior so a partial wiring at boot
  // doesn't drop events.
  const hub = freshHub('dual');
  const pubsub = makeFakePubsub();
  const pm = makeFakePeerMessaging();

  hub.setClusterAdapter({ pubsub }, 'sfu-A');
  hub.setPeerMessaging(pm); // intentionally NO setRoomMembership

  hub.emit('arn:test:fallback', 'producer.added', { producerId: 'p1' });
  await new Promise(r => setImmediate(r));

  assert.strictEqual(pm.sends.length, 0, 'no peer unicasts without RoomMembership');
  const clusterPublishes = pubsub.published.filter(p => p.topic === 'stream-events');
  assert.strictEqual(clusterPublishes.length, 1, 'should fall back to legacy pubsub publish');
}

async function testBackCompatNoPeerMessagingFallsBackToPubsub() {
  const hub = freshHub('dual');
  const pubsub = makeFakePubsub();
  const rm = makeFakeRoomMembership(new Map([
    ['arn:test:nopm', ['sfu-A', 'sfu-B']],
  ]));

  hub.setClusterAdapter({ pubsub }, 'sfu-A');
  hub.setRoomMembership(rm); // intentionally NO setPeerMessaging

  hub.emit('arn:test:nopm', 'producer.added', { producerId: 'p1' });
  await new Promise(r => setImmediate(r));

  const clusterPublishes = pubsub.published.filter(p => p.topic === 'stream-events');
  assert.strictEqual(clusterPublishes.length, 1, 'should fall back to legacy pubsub publish');
}

async function testPubsubOnlyTransportDoesNotInvokePeerMessaging() {
  const hub = freshHub('pubsub');
  const pubsub = makeFakePubsub();
  const pm = makeFakePeerMessaging();
  const rm = makeFakeRoomMembership(new Map([
    ['arn:test:pubsuborig', ['sfu-A', 'sfu-B', 'sfu-C']],
  ]));

  hub.setClusterAdapter({ pubsub }, 'sfu-A');
  hub.setRoomMembership(rm);
  hub.setPeerMessaging(pm);

  hub.emit('arn:test:pubsuborig', 'producer.added', { producerId: 'p1' });
  await new Promise(r => setImmediate(r));

  assert.strictEqual(pm.sends.length, 0,
    'transport=pubsub must not call peerMessaging.sendToPeer');
  const clusterPublishes = pubsub.published.filter(p => p.topic === 'stream-events');
  assert.strictEqual(clusterPublishes.length, 1, 'pubsub mode publishes legacy topic');
  const wildcardPublishes = pubsub.published.filter(p => p.topic === 'stream-events-wildcard');
  assert.strictEqual(wildcardPublishes.length, 0,
    'pubsub mode does not publish the wildcard topic');
}

async function testDualTransportPublishesBoth() {
  const hub = freshHub('dual');
  const pubsub = makeFakePubsub();
  const pm = makeFakePeerMessaging();
  const rm = makeFakeRoomMembership(new Map([
    ['arn:test:dual', ['sfu-A', 'sfu-B']],
  ]));

  hub.setClusterAdapter({ pubsub }, 'sfu-A');
  hub.setRoomMembership(rm);
  hub.setPeerMessaging(pm);

  hub.emit('arn:test:dual', 'producer.added', { producerId: 'p1' });
  await new Promise(r => setImmediate(r));

  assert.strictEqual(pm.sends.length, 1, 'dual emits one peer unicast (sfu-B)');
  assert.strictEqual(pm.sends[0].peerId, 'sfu-B');
  const clusterPublishes = pubsub.published.filter(p => p.topic === 'stream-events');
  assert.strictEqual(clusterPublishes.length, 1, 'dual ALSO publishes legacy topic');
}

async function testReceiveSideEventIdDedup() {
  // The 'dual' delivery race is the case this guards. A single hub instance
  // playing the receiver: a peer payload arrives first, then a pubsub copy
  // with the same eventId arrives — the second copy must NOT fan out a
  // duplicate event to the local subscriber.
  const hub = freshHub('dual');
  const pubsub = makeFakePubsub();
  hub.setClusterAdapter({ pubsub }, 'sfu-receiver');
  const dispatcher = makeFakePeerDispatcher();
  hub.registerPeerDispatcher(dispatcher);

  const sock = makeMockSocket();
  hub.subscribe('arn:test:dedup', sock);

  const msg = {
    type: 'producer.added',
    channelArn: 'arn:test:dedup',
    occurredAt: new Date().toISOString(),
    sourceNodeId: 'sfu-source',
    eventId: 'sfu-source:42',
    data: { producerId: 'p1' },
  };

  // Peer path delivers first.
  dispatcher._deliver('stream-events', msg);
  // Then the pubsub path delivers the same envelope.
  await pubsub.publish('stream-events', msg);

  assert.strictEqual(sock.received.length, 1,
    `dedup should drop the second copy, got ${sock.received.length}`);
}

async function testPeerDispatcherDeliversToPerArnSubsNotWildcards() {
  const hub = freshHub('peer');
  const pubsub = makeFakePubsub();
  hub.setClusterAdapter({ pubsub }, 'sfu-recv');
  const dispatcher = makeFakePeerDispatcher();
  hub.registerPeerDispatcher(dispatcher);

  const perArnSock = makeMockSocket();
  const wildcardSock = makeMockSocket();
  hub.subscribe('arn:test:dispatch', perArnSock);
  hub.subscribeAll(wildcardSock);

  const msg = {
    type: 'producer.added',
    channelArn: 'arn:test:dispatch',
    occurredAt: new Date().toISOString(),
    sourceNodeId: 'sfu-source',
    eventId: 'sfu-source:7',
    data: { producerId: 'p1' },
  };
  dispatcher._deliver('stream-events', msg);

  assert.strictEqual(perArnSock.received.length, 1, 'per-arn subscriber should receive');
  assert.strictEqual(wildcardSock.received.length, 0,
    'wildcard subscriber must NOT receive via peer path (they ride the wildcard pubsub topic)');
}

async function testPeerPathSkipsSourceNodeIdEcho() {
  const hub = freshHub('peer');
  const pubsub = makeFakePubsub();
  hub.setClusterAdapter({ pubsub }, 'sfu-me');
  const dispatcher = makeFakePeerDispatcher();
  hub.registerPeerDispatcher(dispatcher);

  const sock = makeMockSocket();
  hub.subscribe('arn:test:echo', sock);

  // Simulate a peer redelivering our own publish (shouldn't happen, but
  // belt-and-braces — mirrors the pubsub echo suppression).
  dispatcher._deliver('stream-events', {
    type: 'producer.added',
    channelArn: 'arn:test:echo',
    sourceNodeId: 'sfu-me',
    eventId: 'sfu-me:1',
    data: { producerId: 'p1' },
  });

  assert.strictEqual(sock.received.length, 0,
    'must drop incoming peer payload with sourceNodeId === self');
}

async function testEmptyViewerSetIsNoOp() {
  const hub = freshHub('peer');
  const pubsub = makeFakePubsub();
  const pm = makeFakePeerMessaging();
  const rm = makeFakeRoomMembership(new Map()); // no entries

  hub.setClusterAdapter({ pubsub }, 'sfu-A');
  hub.setRoomMembership(rm);
  hub.setPeerMessaging(pm);

  hub.emit('arn:test:empty', 'producer.added', { producerId: 'p1' });
  await new Promise(r => setImmediate(r));

  assert.strictEqual(pm.sends.length, 0,
    'empty viewer pod set must not issue any unicast send');
}

// ── Main ─────────────────────────────────────────────────────────────────

async function main() {
  const results = [];
  results.push(await runTest('peer transport: emit targets only viewer pods, skips self', testTargetedDeliveryToViewerPodsOnly));
  results.push(await runTest('back-compat: missing roomMembership falls back to pubsub', testBackCompatNoRoomMembershipFallsBackToPubsub));
  results.push(await runTest('back-compat: missing peerMessaging falls back to pubsub', testBackCompatNoPeerMessagingFallsBackToPubsub));
  results.push(await runTest('pubsub transport: never calls peerMessaging', testPubsubOnlyTransportDoesNotInvokePeerMessaging));
  results.push(await runTest('dual transport: both pubsub + peer unicast issued', testDualTransportPublishesBoth));
  results.push(await runTest('receive-side dedup: dual delivery for same eventId fans out once', testReceiveSideEventIdDedup));
  results.push(await runTest('peer-path delivery: per-arn subs only, not wildcards', testPeerDispatcherDeliversToPerArnSubsNotWildcards));
  results.push(await runTest('peer-path delivery: sourceNodeId echo suppressed', testPeerPathSkipsSourceNodeIdEcho));
  results.push(await runTest('peer transport: empty viewer pod set is a no-op', testEmptyViewerSetIsNoOp));

  const passed = results.filter(Boolean).length;
  console.log(`\n${passed}/${results.length} passed`);
  // Restore env so subsequent tests don't see the override.
  delete process.env.STREAM_EVENTS_TRANSPORT;
  process.exit(passed === results.length ? 0 : 1);
}

main();
