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
