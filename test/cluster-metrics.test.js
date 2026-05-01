/**
 * Unit tests for src/observability/cluster-metrics.js.
 *
 * Verifies that every metric is registered with the shared prom-client
 * registry and that the /metrics output contains the expected names with
 * zero values until phase wiring lands.
 */

const assert = require('assert');

async function main() {
  let failed = 0;
  const tests = [];

  tests.push(['cluster-metrics – every metric is registered on the shared registry', async () => {
    const cm = require('../src/observability/cluster-metrics');
    const { register } = cm;

    const expected = [
      'dcore_cluster_size',
      'dcore_failure_node_status',
      'dcore_router_owned_locally',
      'dcore_router_orphaned_total',
      'dcore_router_duplicate_claim_total',
      'dcore_lock_held_locally',
      'dcore_election_leader'
    ];

    for (const name of expected) {
      const m = register.getSingleMetric(name);
      assert.ok(m, `expected ${name} to be registered on the shared registry`);
    }

    // Module re-exports the same registry.
    assert.strictEqual(cm.register, register, 'cluster-metrics.register should equal the shared register');
  }]);

  tests.push(['cluster-metrics – /metrics output contains zero-valued entries', async () => {
    const { register } = require('../src/observability/cluster-metrics');
    const text = await register.metrics();

    // Unlabeled gauges/counters should appear with a value of 0 right away.
    for (const line of [
      'dcore_cluster_size',
      'dcore_router_owned_locally',
      'dcore_router_orphaned_total',
      'dcore_router_duplicate_claim_total',
      'dcore_lock_held_locally'
    ]) {
      const re = new RegExp(`^${line}\\b[^\\n]*\\s0\\b`, 'm');
      assert.ok(re.test(text), `expected ${line} 0 in /metrics output`);
    }

    // Labeled metrics are present in HELP/TYPE headers even before any labels are set.
    assert.ok(text.includes('dcore_failure_node_status'), 'expected dcore_failure_node_status to appear in /metrics');
    assert.ok(text.includes('dcore_election_leader'), 'expected dcore_election_leader to appear in /metrics');
  }]);

  tests.push(['cluster-metrics – setters update values without throwing', async () => {
    const cm = require('../src/observability/cluster-metrics');
    const { register } = cm;

    cm.setClusterSize(3);
    cm.setOwnedLocally(7);
    cm.setLockHeldLocally(2);
    cm.setMemberStatus('sfu1', 2);
    cm.setMemberStatus('sfu2', 1);
    cm.setElectionLeader('coordinator', true);
    cm.setElectionLeader('rooms', false);
    cm.incOrphaned();
    cm.incDuplicateClaim();

    const json = await register.getMetricsAsJSON();
    const byName = Object.fromEntries(json.map((m) => [m.name, m]));

    const clusterSizeVal = byName['dcore_cluster_size'].values[0].value;
    assert.strictEqual(clusterSizeVal, 3, 'dcore_cluster_size should equal 3');

    const ownedVal = byName['dcore_router_owned_locally'].values[0].value;
    assert.strictEqual(ownedVal, 7, 'dcore_router_owned_locally should equal 7');

    const lockVal = byName['dcore_lock_held_locally'].values[0].value;
    assert.strictEqual(lockVal, 2, 'dcore_lock_held_locally should equal 2');

    const statuses = byName['dcore_failure_node_status'].values;
    const sfu1 = statuses.find((v) => v.labels.node === 'sfu1');
    const sfu2 = statuses.find((v) => v.labels.node === 'sfu2');
    assert.ok(sfu1 && sfu1.value === 2, 'sfu1 should be ALIVE (2)');
    assert.ok(sfu2 && sfu2.value === 1, 'sfu2 should be SUSPECT (1)');

    const leaders = byName['dcore_election_leader'].values;
    const coord = leaders.find((v) => v.labels.group === 'coordinator');
    const rooms = leaders.find((v) => v.labels.group === 'rooms');
    assert.ok(coord && coord.value === 1, 'coordinator group should report leader=1');
    assert.ok(rooms && rooms.value === 0, 'rooms group should report leader=0');

    const orphaned = byName['dcore_router_orphaned_total'].values[0].value;
    assert.ok(orphaned >= 1, 'dcore_router_orphaned_total should have incremented');

    const dup = byName['dcore_router_duplicate_claim_total'].values[0].value;
    assert.ok(dup >= 1, 'dcore_router_duplicate_claim_total should have incremented');
  }]);

  // ── metrics-bridge: kernel vs Redis source ────────────────────────────────

  tests.push(['metrics-bridge – statusToValue maps ALIVE/SUSPECT/DEAD → 2/1/0', async () => {
    const { statusToValue } = require('../src/cluster/metrics-bridge');
    assert.strictEqual(statusToValue('ALIVE'), 2);
    assert.strictEqual(statusToValue('alive'), 2);
    assert.strictEqual(statusToValue('SUSPECT'), 1);
    assert.strictEqual(statusToValue('DEAD'), 0);
    // Unknown / missing values default to optimistic ALIVE — never emit a
    // confusing gauge value mid-migration.
    assert.strictEqual(statusToValue(undefined), 2);
    assert.strictEqual(statusToValue(''), 2);
    assert.strictEqual(statusToValue('weird'), 2);
  }]);

  tests.push(['metrics-bridge – kernel source: SUSPECT/DEAD propagate', async () => {
    const { updateClusterMetrics } = require('../src/cluster/metrics-bridge');
    const captured = { sizes: [], statuses: [], owned: [] };
    const clusterMetrics = {
      setClusterSize: (n) => captured.sizes.push(n),
      setMemberStatus: (node, status) => captured.statuses.push({ node, status }),
      setOwnedLocally: (n) => captured.owned.push(n),
    };
    const kernel = {
      clusterManager: {
        getMembership: () => new Map([
          ['A', { id: 'A', status: 'ALIVE' }],
          ['B', { id: 'B', status: 'SUSPECT' }],
          ['C', { id: 'C', status: 'DEAD' }],
        ]),
      },
    };
    const result = await updateClusterMetrics({ kernel, clusterMetrics });

    assert.strictEqual(result.source, 'kernel');
    assert.strictEqual(result.memberCount, 3);
    assert.deepStrictEqual(captured.sizes, [3]);
    const byNode = Object.fromEntries(captured.statuses.map((e) => [e.node, e.status]));
    assert.strictEqual(byNode.A, 2, 'A should be ALIVE (2)');
    assert.strictEqual(byNode.B, 1, 'B should be SUSPECT (1)');
    assert.strictEqual(byNode.C, 0, 'C should be DEAD (0)');
  }]);

  tests.push(['metrics-bridge – falls back to Redis when kernel absent', async () => {
    const { updateClusterMetrics } = require('../src/cluster/metrics-bridge');
    const captured = { sizes: [], statuses: [] };
    const clusterMetrics = {
      setClusterSize: (n) => captured.sizes.push(n),
      setMemberStatus: (node, status) => captured.statuses.push({ node, status }),
      setOwnedLocally: () => {},
    };
    const redisMesh = {
      getActiveNodes: async () => [{ id: 'sfu1' }, { nodeId: 'sfu2' }],
    };
    const result = await updateClusterMetrics({ redisMesh, clusterMetrics });

    assert.strictEqual(result.source, 'redis');
    assert.strictEqual(result.memberCount, 2);
    // Redis fallback hardcodes ALIVE (2) — same as the pre-kernel behavior.
    for (const e of captured.statuses) {
      assert.strictEqual(e.status, 2, `redis-derived nodes should report ALIVE; got ${e.status} for ${e.node}`);
    }
  }]);

  tests.push(['metrics-bridge – kernel preferred over Redis when both present', async () => {
    const { updateClusterMetrics } = require('../src/cluster/metrics-bridge');
    let redisCalled = false;
    const clusterMetrics = {
      setClusterSize: () => {}, setMemberStatus: () => {}, setOwnedLocally: () => {},
    };
    const kernel = {
      clusterManager: {
        getMembership: () => new Map([['K', { id: 'K', status: 'ALIVE' }]]),
      },
    };
    const redisMesh = {
      getActiveNodes: async () => { redisCalled = true; return [{ id: 'R' }]; },
    };
    const result = await updateClusterMetrics({ kernel, redisMesh, clusterMetrics });
    assert.strictEqual(result.source, 'kernel');
    assert.strictEqual(redisCalled, false, 'redisMesh should not be queried when kernel is present');
  }]);

  tests.push(['metrics-bridge – channelOwnership.list() count surfaces as setOwnedLocally', async () => {
    const { updateClusterMetrics } = require('../src/cluster/metrics-bridge');
    const captured = { owned: [] };
    const clusterMetrics = {
      setClusterSize: () => {}, setMemberStatus: () => {},
      setOwnedLocally: (n) => captured.owned.push(n),
    };
    const channelOwnership = { list: () => ['arn1', 'arn2', 'arn3'] };
    const kernel = {
      clusterManager: {
        getMembership: () => new Map([['A', { id: 'A', status: 'ALIVE' }]]),
      },
    };
    await updateClusterMetrics({ kernel, channelOwnership, clusterMetrics });
    assert.deepStrictEqual(captured.owned, [3]);
  }]);

  tests.push(['metrics-bridge – no kernel and no redis returns source=none', async () => {
    const { updateClusterMetrics } = require('../src/cluster/metrics-bridge');
    const noopMetrics = {
      setClusterSize: () => {}, setMemberStatus: () => {}, setOwnedLocally: () => {},
    };
    const result = await updateClusterMetrics({ clusterMetrics: noopMetrics });
    assert.strictEqual(result.source, 'none');
    assert.strictEqual(result.memberCount, 0);
  }]);

  for (const [name, fn] of tests) {
    try {
      console.log(`\n--- ${name} ---`);
      await fn();
      console.log('  [OK]');
    } catch (err) {
      console.error(`  [FAIL] ${name}: ${err.message}`);
      failed++;
    }
  }

  console.log(`\n========================================`);
  console.log(`Results: ${tests.length - failed}/${tests.length} passed`);
  console.log(`========================================\n`);

  process.exit(failed > 0 ? 1 : 0);
}

main();
