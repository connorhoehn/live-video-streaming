/**
 * Smoke test: verify distributed-core CJS imports work and core primitives
 * function correctly in this project's runtime environment.
 */
const assert = require('assert');

async function runSmokeTests() {
  let cluster;

  try {
    // 1. CJS require resolves
    const {
      Cluster,
      MetricsRegistry,
      ResourceRouter,
      ClusterScope,
      HashPlacement,
      LeastLoadedPlacement,
      AutoReclaimPolicy,
      FailureDetectorBridge,
      RebalanceManager,
    } = require('distributed-core');

    console.log('[PASS] CJS require("distributed-core") resolves');

    // 2. MetricsRegistry works
    const metrics = new MetricsRegistry('test-node');
    metrics.counter('test.counter').inc();
    metrics.counter('test.counter').inc();
    metrics.gauge('test.gauge').set(42);
    metrics.histogram('test.latency').observe(15);

    const snapshot = metrics.getSnapshot();
    assert.strictEqual(snapshot.nodeId, 'test-node');
    console.log('[PASS] MetricsRegistry counter/gauge/histogram work');

    // 3. Cluster.createSingleNode boots
    cluster = await Cluster.createSingleNode({
      nodeId: 'smoke-test',
      registry: { type: 'memory' },
    });
    await cluster.start();
    assert.strictEqual(cluster.router !== undefined, true);
    assert.strictEqual(cluster.registry !== undefined, true);
    assert.strictEqual(cluster.lock !== undefined, true);
    assert.strictEqual(cluster.pubsub !== undefined, true);
    console.log('[PASS] Cluster.createSingleNode boots and exposes primitives');

    // 4. ResourceRouter claim/isLocal/release
    const handle = await cluster.router.claim('room:test-1');
    assert.strictEqual(cluster.router.isLocal('room:test-1'), true);
    console.log('[PASS] ResourceRouter.claim + isLocal work');

    await cluster.router.release('room:test-1');
    assert.strictEqual(cluster.router.isLocal('room:test-1'), false);
    console.log('[PASS] ResourceRouter.release works');

    // 5. ClusterScope domain isolation
    const scope = cluster.scope('rooms');
    await scope.claim('lobby');
    assert.strictEqual(scope.isLocal('lobby'), true);
    // The underlying entity ID should be prefixed
    assert.strictEqual(cluster.router.isLocal('rooms:lobby'), true);
    await scope.release('lobby');
    assert.strictEqual(scope.isLocal('lobby'), false);
    console.log('[PASS] ClusterScope domain isolation works');

    // 6. Placement strategies instantiate
    const hash = new HashPlacement();
    const leastLoaded = new LeastLoadedPlacement();
    assert.strictEqual(typeof hash.selectNode, 'function');
    assert.strictEqual(typeof leastLoaded.selectNode, 'function');
    console.log('[PASS] Placement strategies instantiate correctly');

    await cluster.stop();
    cluster = null;

    console.log('\n=== All smoke tests passed ===');
    process.exit(0);
  } catch (error) {
    console.error('\n[FAIL]', error.message);
    console.error(error.stack);
    if (cluster) await cluster.stop().catch(() => {});
    process.exit(1);
  }
}

runSmokeTests();
