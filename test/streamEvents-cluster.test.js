/**
 * Cross-pod fan-out test for StreamEventsHub.setClusterAdapter().
 *
 * Models the scenario the IVS shim depends on:
 *   - Publisher's WHIP lands on pod-A.
 *   - A viewer's /ws subscriber connected on pod-B must receive
 *     producer.added without waiting for a mesh pipe.
 *
 * Two hubs sharing a fake clusterAdapter.pubsub. Hub-A emits; Hub-B's
 * local subscribers must receive. Hub-A's OWN local subscribers must also
 * receive (local fanout still works). Echo-suppression: hub-A must NOT
 * re-fan its own publish back to itself a second time.
 *
 * Run with: node test/streamEvents-cluster.test.js
 */

'use strict';

const assert = require('assert');
const StreamEventsHub = require('../src/ws/streamEvents');

// ── Fake clusterAdapter.pubsub: in-memory single-process broker ──────────
function makeFakePubsub() {
  const handlers = new Map(); // topic -> Set<handler>
  return {
    subscribe(topic, handler) {
      let set = handlers.get(topic);
      if (!set) { set = new Set(); handlers.set(topic, set); }
      set.add(handler);
      return `sub-${Math.random()}`;
    },
    async publish(topic, payload) {
      const set = handlers.get(topic);
      if (!set) return;
      for (const h of set) {
        try { h(topic, payload); } catch (_) { /* */ }
      }
    },
  };
}

function makeMockSocket(id) {
  return { id, received: [], emit(_event, msg) { this.received.push(msg); } };
}

function runTest(name, fn) {
  try {
    fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// ── Tests ────────────────────────────────────────────────────────────────

function testCrossPodFanOut() {
  const pubsub = makeFakePubsub();
  const hubA = new StreamEventsHub();
  const hubB = new StreamEventsHub();
  hubA.setClusterAdapter({ pubsub }, 'sfu-A');
  hubB.setClusterAdapter({ pubsub }, 'sfu-B');

  const arn = 'arn:test:cross-pod';
  const sockA = makeMockSocket('A1');
  const sockB = makeMockSocket('B1');
  hubA.subscribe(arn, sockA);
  hubB.subscribe(arn, sockB);

  // Publisher's WHIP lands on hub-A.
  hubA.emit(arn, 'producer.added', { producerId: 'p1', participantId: 'u1', kind: 'video' });

  // Local fanout on A.
  assert.strictEqual(sockA.received.length, 1, 'hub-A local subscriber should receive');
  assert.strictEqual(sockA.received[0].type, 'producer.added');
  assert.strictEqual(sockA.received[0].data.producerId, 'p1');

  // Cross-pod fanout to B.
  assert.strictEqual(sockB.received.length, 1, 'hub-B local subscriber should receive cross-pod');
  assert.strictEqual(sockB.received[0].type, 'producer.added');
  assert.strictEqual(sockB.received[0].channelArn, arn);
  assert.strictEqual(sockB.received[0].sourceNodeId, 'sfu-A');
  assert.strictEqual(sockB.received[0].data.producerId, 'p1');
}

function testEchoSuppression() {
  // hub-A must NOT receive its own emit as a second local fanout via the
  // cluster bus. (Otherwise every emit would double-deliver to local subs.)
  const pubsub = makeFakePubsub();
  const hubA = new StreamEventsHub();
  hubA.setClusterAdapter({ pubsub }, 'sfu-A');

  const arn = 'arn:test:echo';
  const sock = makeMockSocket('only');
  hubA.subscribe(arn, sock);

  hubA.emit(arn, 'producer.added', { producerId: 'p1' });

  assert.strictEqual(sock.received.length, 1, 'should only get the local emit, not also the bus echo');
}

function testPodWithoutSubscribersStaysQuiet() {
  // hub-B has no /ws subscribers for this arn. Cross-pod fanout arrives but
  // no local sockets to deliver to — should be a silent no-op.
  const pubsub = makeFakePubsub();
  const hubA = new StreamEventsHub();
  const hubB = new StreamEventsHub();
  hubA.setClusterAdapter({ pubsub }, 'sfu-A');
  hubB.setClusterAdapter({ pubsub }, 'sfu-B');

  // hub-B subscribes a socket to a DIFFERENT arn.
  const arnHot = 'arn:test:hot';
  const arnCold = 'arn:test:cold';
  const sockB = makeMockSocket('B1');
  hubB.subscribe(arnCold, sockB);

  hubA.emit(arnHot, 'producer.added', { producerId: 'p1' });

  assert.strictEqual(sockB.received.length, 0, 'cold-arn subscriber should not receive hot-arn events');
}

function testWorksWithoutClusterAdapter() {
  // If setClusterAdapter() is never called (single-pod / test mode), the hub
  // still behaves correctly — pure local fanout, no errors.
  const hub = new StreamEventsHub();
  const sock = makeMockSocket('s1');
  hub.subscribe('arn:test:nocluster', sock);
  hub.emit('arn:test:nocluster', 'producer.added', { producerId: 'p1' });
  assert.strictEqual(sock.received.length, 1);
}

function testSetClusterAdapterIsIdempotent() {
  // Calling setClusterAdapter twice must not double-subscribe (which would
  // cause every cross-pod event to deliver twice to local subscribers).
  const pubsub = makeFakePubsub();
  const hub = new StreamEventsHub();
  hub.setClusterAdapter({ pubsub }, 'sfu-X');
  hub.setClusterAdapter({ pubsub }, 'sfu-X');

  const remote = new StreamEventsHub();
  remote.setClusterAdapter({ pubsub }, 'sfu-Y');

  const sock = makeMockSocket('local');
  hub.subscribe('arn:test:idempotent', sock);

  remote.emit('arn:test:idempotent', 'producer.added', { producerId: 'p1' });

  assert.strictEqual(sock.received.length, 1, 'should receive once, not twice');
}

function testNullClusterAdapterIsNoop() {
  // Defensive: null/undefined adapter must not crash.
  const hub = new StreamEventsHub();
  hub.setClusterAdapter(null, 'sfu-A');
  hub.setClusterAdapter(undefined, 'sfu-A');
  hub.setClusterAdapter({}, 'sfu-A'); // no .pubsub
  const sock = makeMockSocket('s1');
  hub.subscribe('arn:test:nullcluster', sock);
  hub.emit('arn:test:nullcluster', 'producer.added', { producerId: 'p1' });
  assert.strictEqual(sock.received.length, 1, 'local fanout still works');
}

// ── Main ─────────────────────────────────────────────────────────────────

const results = [
  runTest('cross-pod fan-out: hub-A emit → hub-B local subscriber', testCrossPodFanOut),
  runTest('echo suppression: own emit does not double-deliver locally', testEchoSuppression),
  runTest('pod with no matching subscribers stays quiet', testPodWithoutSubscribersStaysQuiet),
  runTest('works without setClusterAdapter (single-pod mode)', testWorksWithoutClusterAdapter),
  runTest('setClusterAdapter is idempotent', testSetClusterAdapterIsIdempotent),
  runTest('null/empty adapter is a no-op', testNullClusterAdapterIsNoop),
];

const passed = results.filter(Boolean).length;
console.log(`\n${passed}/${results.length} passed`);
process.exit(passed === results.length ? 0 : 1);
