/**
 * Integration test for ClusterAdapter and MediaSoupLoadPlacement.
 * Tests the distributed-core integration without requiring MediaSoup workers.
 */
const assert = require('assert');

async function runTests() {
  // Use in-memory transport/pubsub for testing (no Redis required)
  const { Cluster, MetricsRegistry, FailureDetectorBridge } = require('distributed-core');
  const MediaSoupLoadPlacement = require('../src/placement/MediaSoupLoadPlacement');
  const MetricsManager = require('../src/managers/MetricsManager');

  let cluster;

  try {
    // --- Test 1: MediaSoupLoadPlacement ---
    console.log('\n--- MediaSoupLoadPlacement ---');

    const placement = new MediaSoupLoadPlacement();

    // No loads published yet — unknown nodes get load 0
    assert.strictEqual(placement.getNodeLoad('sfu1'), 0);
    console.log('[PASS] Unknown nodes return load 0');

    // Publish loads
    placement.updateNodeLoad('sfu1', 30);
    placement.updateNodeLoad('sfu2', 60);
    placement.updateNodeLoad('sfu3', 10);

    // Should select sfu3 (lowest load)
    const selected = placement.selectNode('rooms:test-room', 'sfu1', ['sfu1', 'sfu2', 'sfu3']);
    assert.strictEqual(selected, 'sfu3');
    console.log('[PASS] selectNode picks lowest-loaded node');

    // Ties break to localNodeId
    placement.updateNodeLoad('sfu2', 10);
    const tied = placement.selectNode('rooms:test-room', 'sfu3', ['sfu2', 'sfu3']);
    assert.strictEqual(tied, 'sfu3');
    console.log('[PASS] Ties break to local node');

    // Empty candidates returns localNodeId
    const empty = placement.selectNode('rooms:test', 'sfu1', []);
    assert.strictEqual(empty, 'sfu1');
    console.log('[PASS] Empty candidates returns local node');

    // --- Test 2: MetricsManager with MetricsRegistry bridge ---
    console.log('\n--- MetricsManager + MetricsRegistry bridge ---');

    const dcMetrics = new MetricsRegistry('test-node');
    const metricsManager = new MetricsManager('test-node', dcMetrics);

    // Set some transport stats
    metricsManager.addTransport('webrtc');
    metricsManager.addTransport('webrtc');
    metricsManager.addProducer();
    metricsManager.addConsumer();
    metricsManager.updateNodeStats({ participants: 3 });

    // Call getMetrics to trigger the bridge
    const metrics = metricsManager.getMetrics();
    assert.strictEqual(typeof metrics.nodeStats.load, 'number');
    assert.ok(metrics.nodeStats.load > 0, 'Load should be > 0 with active transports');

    // Verify MetricsRegistry was updated
    const snapshot = dcMetrics.getSnapshot();
    assert.strictEqual(snapshot.nodeId, 'test-node');
    // Find the sfu.node.load gauge
    const loadMetric = snapshot.metrics.find(m => m.name === 'sfu.node.load');
    assert.ok(loadMetric, 'sfu.node.load gauge should exist in MetricsRegistry');
    console.log(`[PASS] MetricsRegistry bridge works (load=${metrics.nodeStats.load})`);

    // --- Test 3: Load formula preserved ---
    console.log('\n--- Load formula ---');

    // Formula: min(100, (transports*2) + (producers*5) + (consumers*1) + (participants*2))
    // transports=2, producers=1, consumers=1, participants=3
    // = (2*2) + (1*5) + (1*1) + (3*2) = 4 + 5 + 1 + 6 = 16
    const expectedLoad = Math.min(100, (2 * 2) + (1 * 5) + (1 * 1) + (3 * 2));
    assert.strictEqual(metrics.nodeStats.load, expectedLoad);
    console.log(`[PASS] Load formula correct: expected=${expectedLoad}, actual=${metrics.nodeStats.load}`);

    // --- Test 4: ClusterScope with placement ---
    console.log('\n--- ClusterScope room ownership ---');

    cluster = await Cluster.createSingleNode({
      nodeId: 'sfu-test',
      registry: { type: 'memory' },
    });
    await cluster.start();

    const roomScope = cluster.scope('rooms');

    // Claim a room
    await roomScope.claim('lobby', { metadata: { maxParticipants: 10 } });
    assert.strictEqual(roomScope.isLocal('lobby'), true);
    console.log('[PASS] Room claimed via ClusterScope');

    // getEntity works
    const entity = roomScope.getEntity('lobby');
    assert.ok(entity, 'getEntity should return the entity');
    console.log('[PASS] getEntity returns entity record');

    // Release
    await roomScope.release('lobby');
    assert.strictEqual(roomScope.isLocal('lobby'), false);
    console.log('[PASS] Room released via ClusterScope');

    // Multiple scopes don't interfere
    const pipeScope = cluster.scope('pipes');
    await roomScope.claim('room-a');
    await pipeScope.claim('sfu1:sfu2');
    assert.strictEqual(roomScope.isLocal('room-a'), true);
    assert.strictEqual(pipeScope.isLocal('sfu1:sfu2'), true);
    assert.strictEqual(roomScope.isLocal('sfu1:sfu2'), false); // different scope
    await roomScope.release('room-a');
    await pipeScope.release('sfu1:sfu2');
    console.log('[PASS] Multiple ClusterScopes are isolated');

    await cluster.stop();
    cluster = null;

    console.log('\n=== All cluster adapter tests passed ===');
    process.exit(0);
  } catch (error) {
    console.error('\n[FAIL]', error.message);
    console.error(error.stack);
    if (cluster) await cluster.stop().catch(() => {});
    process.exit(1);
  }
}

runTests();
