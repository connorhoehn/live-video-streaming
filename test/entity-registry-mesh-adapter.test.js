/**
 * Tests for EntityRegistryMeshAdapter — verifies that stream-routing and
 * node-membership operations correctly map onto distributed-core
 * EntityRegistry scopes.
 *
 * The pipe-transport / pipe-producer surface of this adapter was removed
 * alongside hub#1007 — only the stream + cluster-membership half is exercised
 * here.
 */
const assert = require('assert');
const { Cluster } = require('distributed-core');

// We import ClusterAdapter to get the real scopes wired up, but use an
// in-memory single-node cluster (no Redis required).
const ClusterAdapter = require('../src/services/cluster-adapter');
const EntityRegistryMeshAdapter = require('../src/services/entity-registry-mesh-adapter');

async function runTests() {
  let cluster;

  try {
    // Boot a single-node cluster with in-memory registry for testing
    cluster = await Cluster.createSingleNode({
      nodeId: 'sfu-test',
      registry: { type: 'memory' },
    });
    await cluster.start();

    // Build a minimal ClusterAdapter-like object that the adapter needs.
    // We duck-type just the properties the adapter accesses.
    const fakeAdapter = {
      nodeId: 'sfu-test',
      started: true,
      streamScope: cluster.scope('streams'),
      registry: cluster.registry,
      getAliveNodes() {
        return [
          { id: 'sfu-test', nodeId: 'sfu-test', host: 'localhost', port: 3001, status: 'active', load: 0 },
          { id: 'sfu2', nodeId: 'sfu2', host: 'localhost', port: 3002, status: 'active', load: 0 },
        ];
      },
    };

    const adapter = new EntityRegistryMeshAdapter(fakeAdapter);

    // ─── Test 1: connected property ────────────────────────────────
    console.log('\n--- connected property ---');
    assert.strictEqual(adapter.connected, true);
    fakeAdapter.started = false;
    assert.strictEqual(adapter.connected, false);
    fakeAdapter.started = true;
    console.log('[PASS] connected reflects cluster started state');

    // ─── Test 2: registerStream + getActiveStreams ──────────────────
    console.log('\n--- Stream register/get ---');
    await adapter.registerStream({
      streamId: 'stream-1',
      participantId: 'user-1',
      roomId: 'room-1',
      sourceNode: 'sfu-test',
      hasAudio: true,
      hasVideo: true,
      audioProducerId: 'ap-1',
      videoProducerId: 'vp-1',
    });

    await adapter.registerStream({
      streamId: 'stream-2',
      participantId: 'user-2',
      roomId: 'room-2',
      sourceNode: 'sfu-test',
      hasAudio: true,
      hasVideo: false,
    });

    const allStreams = await adapter.getActiveStreams();
    assert.strictEqual(allStreams.length, 2);
    console.log('[PASS] getActiveStreams returns all streams');

    const room1Streams = await adapter.getActiveStreams('room-1');
    assert.strictEqual(room1Streams.length, 1);
    assert.strictEqual(room1Streams[0].streamId, 'stream-1');
    assert.strictEqual(room1Streams[0].hasAudio, true);
    assert.strictEqual(room1Streams[0].hasVideo, true);
    assert.strictEqual(room1Streams[0].audioProducerId, 'ap-1');
    console.log('[PASS] getActiveStreams filters by room');

    // ─── Test 3: getActiveNodes (from cluster membership) ──────────
    console.log('\n--- getActiveNodes ---');
    const nodes = await adapter.getActiveNodes();
    assert.strictEqual(nodes.length, 2);
    assert.strictEqual(nodes[0].id, 'sfu-test');
    console.log('[PASS] getActiveNodes returns cluster membership');

    // ─── Test 4: no-op cleanup methods don't throw ──────────────────
    console.log('\n--- No-op cleanup methods ---');
    await adapter.connect();
    await adapter.disconnect();
    await adapter.cleanupExpiredData();
    await adapter.updateNodeStatus({ id: 'sfu-test', host: 'localhost', port: 3001 });
    console.log('[PASS] All no-op cleanup methods return without error');

    await cluster.stop();
    cluster = null;

    console.log('\n=== All EntityRegistryMeshAdapter tests passed ===');
    process.exit(0);
  } catch (error) {
    console.error('\n[FAIL]', error.message);
    console.error(error.stack);
    if (cluster) await cluster.stop().catch(() => {});
    process.exit(1);
  }
}

runTests();
