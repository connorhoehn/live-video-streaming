/**
 * Tests for EntityRegistryMeshAdapter — verifies the drop-in replacement for
 * RedisMeshState correctly maps pipe/producer/stream/node operations to
 * distributed-core EntityRegistry scopes.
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
      _started: true,
      pipeScope: cluster.scope('pipes'),
      producerScope: cluster.scope('pipeproducers'),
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
    fakeAdapter._started = false;
    assert.strictEqual(adapter.connected, false);
    fakeAdapter._started = true;
    console.log('[PASS] connected reflects cluster started state');

    // ─── Test 2: storePipeTransport + getPipeTransport ─────────────
    console.log('\n--- Pipe Transport store/get ---');
    const stored = await adapter.storePipeTransport('sfu-test', 'sfu2', {
      id: 'pipe-tx-1',
      ip: '127.0.0.1',
      port: 40000,
      srtpParameters: { cryptoSuite: 'AES_CM_128_HMAC_SHA1_80', keyBase64: 'abc123' },
    });
    assert.strictEqual(stored, true);

    const retrieved = await adapter.getPipeTransport('sfu-test', 'sfu2');
    assert.ok(retrieved, 'getPipeTransport should return the stored transport');
    assert.strictEqual(retrieved.id, 'pipe-tx-1');
    assert.strictEqual(retrieved.ip, '127.0.0.1');
    assert.strictEqual(retrieved.port, 40000);
    assert.deepStrictEqual(retrieved.srtpParameters, {
      cryptoSuite: 'AES_CM_128_HMAC_SHA1_80',
      keyBase64: 'abc123',
    });
    console.log('[PASS] Pipe transport round-trips correctly');

    // Non-existent pipe returns null
    const missing = await adapter.getPipeTransport('sfu-test', 'sfu99');
    assert.strictEqual(missing, null);
    console.log('[PASS] Missing pipe transport returns null');

    // ─── Test 3: getAllPipeTransports ───────────────────────────────
    console.log('\n--- getAllPipeTransports ---');
    const allPipes = await adapter.getAllPipeTransports();
    assert.strictEqual(allPipes.length, 1);
    assert.strictEqual(allPipes[0].id, 'pipe-tx-1');
    console.log('[PASS] getAllPipeTransports returns all pipes');

    const filteredPipes = await adapter.getAllPipeTransports('sfu-test');
    assert.strictEqual(filteredPipes.length, 1);
    const noMatch = await adapter.getAllPipeTransports('sfu99');
    assert.strictEqual(noMatch.length, 0);
    console.log('[PASS] getAllPipeTransports filters by source node');

    // ─── Test 4: storePipeProducer + getPipeProducer ───────────────
    console.log('\n--- Pipe Producer store/get ---');
    await adapter.storePipeProducer({
      pipeProducerId: 'pp-1',
      originalProducerId: 'orig-1',
      sourceNode: 'sfu-test',
      targetNode: 'sfu2',
      transportId: 'pipe-tx-1',
      kind: 'video',
      roomId: 'room-1',
      participantId: 'user-1',
    });

    const producer = await adapter.getPipeProducer('orig-1', 'sfu2');
    assert.ok(producer, 'getPipeProducer should return the stored producer');
    assert.strictEqual(producer.pipeProducerId, 'pp-1');
    assert.strictEqual(producer.originalProducerId, 'orig-1');
    assert.strictEqual(producer.kind, 'video');
    assert.strictEqual(producer.roomId, 'room-1');
    console.log('[PASS] Pipe producer round-trips correctly');

    // ─── Test 5: setPipeProducer (keyed by custom key) ─────────────
    console.log('\n--- setPipeProducer with custom key ---');
    await adapter.setPipeProducer('producer:sfu-test:sfu2:orig-2', {
      pipeProducerId: 'pp-2',
      originalProducerId: 'orig-2',
      sourceNodeId: 'sfu-test',
      targetNodeId: 'sfu2',
      roomId: 'room-1',
      participantId: 'user-1',
      kind: 'audio',
      rtpParameters: { codecs: [] },
      streamId: 'room-1_user-1',
      streamName: "user-1's stream",
      localTransportId: 'pipe-tx-1',
      remoteTransportId: null,
    });

    // Verify via raw registry (key should be "pipeproducers:sfu-test:sfu2:orig-2")
    const rawEntity = cluster.registry.getEntity('pipeproducers:sfu-test:sfu2:orig-2');
    assert.ok(rawEntity, 'Entity should exist in raw registry');
    assert.strictEqual(rawEntity.metadata.pipeProducerId, 'pp-2');
    console.log('[PASS] setPipeProducer strips producer: prefix and stores correctly');

    // ─── Test 6: getPipeProducersBySource ──────────────────────────
    console.log('\n--- getPipeProducersBySource ---');
    const bySource = await adapter.getPipeProducersBySource('sfu-test');
    // Should find both pipe producers (orig-1 and orig-2) since both have sourceNode/sourceNodeId = sfu-test
    assert.strictEqual(bySource.length, 2);
    const ids = bySource.map(p => p.originalProducerId).sort();
    assert.deepStrictEqual(ids, ['orig-1', 'orig-2']);
    console.log('[PASS] getPipeProducersBySource returns producers for source node');

    // No results for unknown source
    const noSource = await adapter.getPipeProducersBySource('sfu99');
    assert.strictEqual(noSource.length, 0);
    console.log('[PASS] getPipeProducersBySource returns [] for unknown source');

    // ─── Test 7: removePipeProducer ────────────────────────────────
    console.log('\n--- removePipeProducer ---');
    const removed = await adapter.removePipeProducer('orig-1', 'sfu2');
    assert.strictEqual(removed, true);
    const afterRemove = await adapter.getPipeProducer('orig-1', 'sfu2');
    assert.strictEqual(afterRemove, null);
    console.log('[PASS] removePipeProducer releases entity');

    // ─── Test 8: registerStream + getActiveStreams ──────────────────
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

    // ─── Test 9: getActiveNodes (from cluster membership) ──────────
    console.log('\n--- getActiveNodes ---');
    const nodes = await adapter.getActiveNodes();
    assert.strictEqual(nodes.length, 2);
    assert.strictEqual(nodes[0].id, 'sfu-test');
    console.log('[PASS] getActiveNodes returns cluster membership');

    // ─── Test 10: no-op methods don't throw ────────────────────────
    console.log('\n--- No-op cleanup methods ---');
    await adapter.connect();
    await adapter.disconnect();
    await adapter.clearNodeState();
    const validated = await adapter.validatePipeTransports('sfu-test', ['pipe-tx-1']);
    assert.strictEqual(validated, 0);
    const cleaned = await adapter.cleanupStaleNodePipes('sfu2');
    assert.strictEqual(cleaned, 0);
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
