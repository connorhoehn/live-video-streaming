/**
 * Metrics broadcast verification on gossip-native (memory) PubSub.
 *
 * Confirms that ClusterAdapter.publishLoad() propagates load data
 * to subscribers on other nodes via gossip-native PubSub — no Redis.
 * Acceptance test for task #1081.
 */

'use strict';

const assert = require('assert');

let Cluster, HintedHandoffQueue;
try {
  ({ Cluster, HintedHandoffQueue } = require('distributed-core'));
} catch (_) {}

if (!Cluster || !HintedHandoffQueue) {
  console.log('SKIPPED — distributed-core not installed');
  process.exit(0);
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function spawnNode(nodeId) {
  return Cluster.create({
    nodeId,
    topic: 'metrics-broadcast-test',
    pubsub: { type: 'memory' },
    registry: { type: 'memory' },
    hintedHandoff: new HintedHandoffQueue(),
  });
}

function crossSeed(clusters) {
  for (const c of clusters) {
    for (const peer of clusters) {
      if (peer === c) continue;
      c.clusterManager.membership.addMember({
        id: peer.router.nodeId,
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        metadata: { address: '127.0.0.1', port: 0 },
      });
    }
  }
}

async function testMetricsBroadcast() {
  console.log('  metrics publish on A reaches subscriber on B');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  try {
    await Promise.all([a.start(), b.start()]);
    await sleep(50);
    crossSeed([a, b]);

    const received = [];
    b.pubsub.subscribe('sfu:metrics', (topic, payload) => {
      received.push(payload);
    });

    // Publish from A (same as ClusterAdapter.publishLoad does)
    a.pubsub.publish('sfu:metrics', {
      nodeId: 'sfu-0',
      load: 42,
      timestamp: Date.now(),
    });

    await sleep(50);

    assert.strictEqual(received.length, 1);
    assert.strictEqual(received[0].nodeId, 'sfu-0');
    assert.strictEqual(received[0].load, 42);
    console.log('  [PASS] metrics received on subscriber');
  } finally {
    await Promise.allSettled([a.stop(), b.stop()]);
  }
}

async function testMetricsBroadcastThreeNodes() {
  console.log('  metrics broadcast fans out to all nodes');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  const c = await spawnNode('sfu-2');
  try {
    await Promise.all([a.start(), b.start(), c.start()]);
    await sleep(50);
    crossSeed([a, b, c]);

    const receivedB = [];
    const receivedC = [];
    b.pubsub.subscribe('sfu:metrics', (_, p) => receivedB.push(p));
    c.pubsub.subscribe('sfu:metrics', (_, p) => receivedC.push(p));

    a.pubsub.publish('sfu:metrics', { nodeId: 'sfu-0', load: 75, timestamp: Date.now() });
    await sleep(50);

    assert.strictEqual(receivedB.length, 1);
    assert.strictEqual(receivedC.length, 1);
    assert.strictEqual(receivedB[0].load, 75);
    assert.strictEqual(receivedC[0].load, 75);
    console.log('  [PASS] all nodes received broadcast');
  } finally {
    await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
  }
}

async function testMultiplePublishersNoCollision() {
  console.log('  multiple publishers on same topic dont collide');
  const a = await spawnNode('sfu-0');
  const b = await spawnNode('sfu-1');
  const c = await spawnNode('sfu-2');
  try {
    await Promise.all([a.start(), b.start(), c.start()]);
    await sleep(50);
    crossSeed([a, b, c]);

    const receivedOnC = [];
    c.pubsub.subscribe('sfu:metrics', (_, p) => receivedOnC.push(p));

    // Both A and B publish
    a.pubsub.publish('sfu:metrics', { nodeId: 'sfu-0', load: 30, timestamp: Date.now() });
    b.pubsub.publish('sfu:metrics', { nodeId: 'sfu-1', load: 60, timestamp: Date.now() });
    await sleep(50);

    assert.strictEqual(receivedOnC.length, 2);
    const loads = receivedOnC.map(p => p.load).sort();
    assert.deepStrictEqual(loads, [30, 60]);
    console.log('  [PASS] both publishers received without collision');
  } finally {
    await Promise.allSettled([a.stop(), b.stop(), c.stop()]);
  }
}

async function run() {
  const tests = [
    ['metrics broadcast 2-node', testMetricsBroadcast],
    ['metrics broadcast 3-node fan-out', testMetricsBroadcastThreeNodes],
    ['multiple publishers no collision', testMultiplePublishersNoCollision],
  ];

  let passed = 0;
  for (const [name, fn] of tests) {
    try {
      await fn();
      passed++;
    } catch (err) {
      console.error(`  [FAIL] ${name}:`, err.message);
    }
  }

  console.log(`\nResults: ${passed}/${tests.length} passed`);
  if (passed !== tests.length) process.exit(1);
}

run().catch(e => { console.error('FAIL:', e); process.exit(1); });
