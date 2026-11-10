/**
 * Integration tests for GET /api/cluster/snapshot.
 *
 * Validates:
 *   1. Kernel-sourced members (ALIVE/SUSPECT/DEAD statuses)
 *   2. Redis fallback when kernel unavailable
 *   3. Empty-member source="none" fallback
 *   4. dcore_* metric aggregation (owned/orphaned/duplicate-claim/lock counts)
 *   5. CORS headers + Cache-Control
 *   6. Stable JSON shape per module doc (lines 8-17)
 */

const assert = require('assert');
const snapshotHandler = require('../src/api/cluster/snapshot');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    headersSent: false,
    setHeader(k, v) { headers[k] = v; },
    getHeader(k) { return headers[k]; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.headersSent = true; return this; },
  };
  return res;
}

function makeReq() {
  return { method: 'GET', url: '/api/cluster/snapshot' };
}

function mockKernel({ members = null } = {}) {
  if (!members) return null;
  return {
    clusterManager: {
      getMembership() {
        return {
          values() {
            return members;
          },
        };
      },
    },
  };
}

function mockRedisMesh({ nodes = null, throwError = false } = {}) {
  if (throwError) {
    return {
      async getActiveNodes() {
        throw new Error('redis unavailable');
      },
    };
  }
  if (!nodes) return null;
  return {
    async getActiveNodes() {
      return nodes;
    },
  };
}

function mockClusterMetrics({ values = {}, appMetrics = [] } = {}) {
  const metrics = [
    {
      name: 'dcore_router_owned_locally',
      values: [{ value: values.owned || 0 }],
    },
    {
      name: 'dcore_router_orphaned_total',
      values: [{ value: values.orphaned || 0 }],
    },
    {
      name: 'dcore_router_duplicate_claim_total',
      values: [{ value: values.duplicate || 0 }],
    },
    {
      name: 'dcore_lock_held_locally',
      values: [{ value: values.locks || 0 }],
    },
    ...appMetrics,
  ];
  return {
    register: {
      async getMetricsAsJSON() {
        return metrics;
      },
    },
  };
}

/**
 * Build mock prom-client metric rows matching what the live registry emits.
 *  - whip: { <outcome>: count } total counts on sfu_whip_duration_seconds_count.
 *  - fanout: array of skew values across active arn_hash series.
 *  - finalize: array of { le, count } cumulative bucket rows on the
 *    sfu_recording_finalize_seconds histogram, plus the matching _count.
 *  - podCount: scalar sfu_pod_transport_count.
 */
function mockAppMetricRows({ whip, fanout, finalize, podCount, composeQueueDepth, screenSharePublishersActive } = {}) {
  const rows = [];
  if (whip) {
    // One _count row per outcome label observeWhip() records.
    const whipVals = [];
    for (const [outcome, value] of Object.entries(whip)) {
      if (typeof value !== 'number') continue;
      whipVals.push({ metricName: 'sfu_whip_duration_seconds_count', labels: { outcome }, value });
    }
    rows.push({ name: 'sfu_whip_duration_seconds', values: whipVals });
  }
  if (Array.isArray(fanout)) {
    rows.push({
      name: 'sfu_session_consumer_wiring_skew',
      values: fanout.map((skew, i) => ({
        labels: { arn_hash: `arn-${i}` },
        value: skew,
      })),
    });
  }
  if (finalize && Array.isArray(finalize.buckets)) {
    const finalizeVals = finalize.buckets.map((b) => ({
      metricName: 'sfu_recording_finalize_seconds_bucket',
      labels: { le: String(b.le), destination: 'local', outcome: 'ok' },
      value: b.count,
    }));
    if (typeof finalize.total === 'number') {
      finalizeVals.push({
        metricName: 'sfu_recording_finalize_seconds_count',
        labels: { destination: 'local', outcome: 'ok' },
        value: finalize.total,
      });
    }
    rows.push({ name: 'sfu_recording_finalize_seconds', values: finalizeVals });
  }
  if (typeof podCount === 'number') {
    rows.push({
      name: 'sfu_pod_transport_count',
      values: [{ labels: {}, value: podCount }],
    });
  }
  if (typeof composeQueueDepth === 'number') {
    rows.push({
      name: 'lvs_compose_queue_depth',
      values: [{ labels: {}, value: composeQueueDepth }],
    });
  }
  if (typeof screenSharePublishersActive === 'number') {
    rows.push({
      name: 'sfu_screen_share_publishers_active',
      values: [{ labels: {}, value: screenSharePublishersActive }],
    });
  }
  return rows;
}

// ── Tests ────────────────────────────────────────────────────────────────────

async function testKernelSourcedMembers() {
  console.log('  Kernel-sourced members with mixed statuses');
  const deps = {
    kernel: mockKernel({
      members: [
        { id: 'node-a', status: 'ALIVE' },
        { id: 'node-b', status: 'SUSPECT' },
        { id: 'node-c', status: 'DEAD' },
      ],
    }),
    clusterMetrics: mockClusterMetrics({
      values: { owned: 42, orphaned: 3, duplicate: 1, locks: 2 },
    }),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 200, 'expected 200');
  assert.strictEqual(res.body.source, 'kernel', 'expected kernel source');
  assert.strictEqual(res.body.members.length, 3, 'expected 3 members');
  assert.strictEqual(res.body.members[0].nodeId, 'node-a');
  assert.strictEqual(res.body.members[0].status, 'ALIVE');
  assert.strictEqual(res.body.members[1].nodeId, 'node-b');
  assert.strictEqual(res.body.members[1].status, 'SUSPECT');
  assert.strictEqual(res.body.members[2].nodeId, 'node-c');
  assert.strictEqual(res.body.members[2].status, 'DEAD');
  assert.strictEqual(res.body.ownedLocally, 42);
  assert.strictEqual(res.body.orphanedTotal, 3);
  assert.strictEqual(res.body.duplicateClaimTotal, 1);
  assert.strictEqual(res.body.lockHeldLocally, 2);
  assert.ok(res.body.ts, 'expected timestamp');
  assert.ok(/^\d{4}-\d{2}-\d{2}T/.test(res.body.ts), 'expected ISO8601 timestamp');
}

async function testRedisFallbackWhenKernelUnavailable() {
  console.log('  Redis fallback when kernel unavailable');
  const deps = {
    kernel: null,
    redisMesh: mockRedisMesh({
      nodes: [
        { id: 'redis-node-1' },
        { nodeId: 'redis-node-2' },
      ],
    }),
    clusterMetrics: mockClusterMetrics({
      values: { owned: 10, orphaned: 0, duplicate: 0, locks: 1 },
    }),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.source, 'redis', 'expected redis source');
  assert.strictEqual(res.body.members.length, 2);
  assert.strictEqual(res.body.members[0].nodeId, 'redis-node-1');
  assert.strictEqual(res.body.members[0].status, 'ALIVE', 'redis nodes always ALIVE');
  assert.strictEqual(res.body.members[1].nodeId, 'redis-node-2');
  assert.strictEqual(res.body.members[1].status, 'ALIVE');
  assert.strictEqual(res.body.ownedLocally, 10);
}

async function testNoneFallbackWhenBothUnavailable() {
  console.log('  source="none" fallback when both unavailable');
  const deps = {
    kernel: null,
    redisMesh: null,
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.source, 'none', 'expected none source');
  assert.strictEqual(res.body.members.length, 0, 'expected empty member list');
  assert.strictEqual(res.body.ownedLocally, 0);
  assert.strictEqual(res.body.orphanedTotal, 0);
}

async function testMetricsUnavailableGracefulDefault() {
  console.log('  Metrics unavailable → graceful zero defaults');
  const deps = {
    kernel: mockKernel({ members: [{ id: 'node-x', status: 'ALIVE' }] }),
    clusterMetrics: null, // no metrics module
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.ownedLocally, 0, 'expected zero default');
  assert.strictEqual(res.body.orphanedTotal, 0);
  assert.strictEqual(res.body.duplicateClaimTotal, 0);
  assert.strictEqual(res.body.lockHeldLocally, 0);
}

async function testCorsHeaders() {
  console.log('  CORS headers present');
  const deps = {
    kernel: mockKernel({ members: [{ id: 'node-z', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.getHeader('Access-Control-Allow-Origin'), '*');
  assert.strictEqual(res.getHeader('Access-Control-Allow-Headers'), '*');
  assert.strictEqual(res.getHeader('Access-Control-Allow-Methods'), 'GET, OPTIONS');
  assert.strictEqual(res.getHeader('Cache-Control'), 'no-cache');
}

async function testStableJsonShape() {
  console.log('  Stable JSON shape per module doc');
  const deps = {
    kernel: mockKernel({ members: [{ id: 'stable-node', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics({
      values: { owned: 99, orphaned: 5, duplicate: 2, locks: 3 },
    }),
    appMetrics: { register: { async getMetricsAsJSON() { return []; } } },
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  const keys = Object.keys(res.body).sort();
  assert.deepStrictEqual(
    keys,
    ['duplicateClaimTotal', 'integrationHealth', 'lockHeldLocally', 'members', 'orphanedTotal', 'ownedLocally', 'source', 'ts'],
    'expected stable keys'
  );
  assert.ok(Array.isArray(res.body.members), 'members must be array');
  assert.ok(typeof res.body.ownedLocally === 'number');
  assert.ok(typeof res.body.orphanedTotal === 'number');
  assert.ok(typeof res.body.duplicateClaimTotal === 'number');
  assert.ok(typeof res.body.lockHeldLocally === 'number');
  assert.ok(['kernel', 'redis', 'none'].includes(res.body.source), 'source must be enum value');
  assert.ok(typeof res.body.ts === 'string', 'ts must be string');
  const ih = res.body.integrationHealth;
  assert.ok(ih && typeof ih === 'object', 'integrationHealth must be object');
  assert.ok(typeof ih.whipSuccessRate === 'number');
  assert.ok(typeof ih.consumerWiringSkewMax === 'number');
  // DEPRECATED alias retained until 2026-08-01; must mirror the new field.
  assert.ok(typeof ih.fanoutSkewMax === 'number');
  assert.strictEqual(ih.fanoutSkewMax, ih.consumerWiringSkewMax,
    'fanoutSkewMax (deprecated) must mirror consumerWiringSkewMax');
  assert.ok(typeof ih.recordingFinalizeP95Sec === 'number');
  assert.ok(typeof ih.admissionGateUtilization === 'number');
  assert.ok(typeof ih.composeQueueDepth === 'number',
    'composeQueueDepth field present + numeric (added 2026-06-07)');
  assert.ok(typeof ih.screenSharePublishersActive === 'number',
    'screenSharePublishersActive field present + numeric (added 2026-06-07)');
}

async function testIntegrationHealthEmpty() {
  console.log('  integrationHealth defaults when no app metrics present');
  const deps = {
    kernel: mockKernel({ members: [{ id: 'node', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
    appMetrics: { register: { async getMetricsAsJSON() { return []; } } },
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  const ih = res.body.integrationHealth;
  assert.strictEqual(ih.whipSuccessRate, 1.0, 'no traffic → healthy (1.0)');
  assert.strictEqual(ih.consumerWiringSkewMax, 0, 'no series → 0 deviation');
  assert.strictEqual(ih.fanoutSkewMax, 0, 'deprecated alias mirrors new field');
  assert.strictEqual(ih.recordingFinalizeP95Sec, 0, 'no observations → 0');
  assert.strictEqual(ih.admissionGateUtilization, 0, 'no pod count → 0');
  assert.strictEqual(ih.composeQueueDepth, 0, 'no compose-queue gauge → 0 (idle)');
  assert.strictEqual(ih.screenSharePublishersActive, 0, 'no screen-share gauge → 0 (idle)');
}

async function whipRateFor(whip) {
  const rows = mockAppMetricRows({ whip });
  const deps = {
    kernel: mockKernel({ members: [{ id: 'n', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
    appMetrics: { register: { async getMetricsAsJSON() { return rows; } } },
  };
  const res = makeRes();
  await snapshotHandler(deps)(makeReq(), res);
  return res.body.integrationHealth.whipSuccessRate;
}

async function testWhipSuccessRateCalculation() {
  console.log('  whipSuccessRate = success / (success + server_error + rejected_capacity)');
  const rate = await whipRateFor({ success: 90, server_error: 6, rejected_capacity: 4 });
  assert.ok(Math.abs(rate - 0.9) < 1e-9, `expected 0.9, got ${rate}`);
}

async function testWhipSuccessRateIgnoresRoutingAndClientOutcomes() {
  console.log('  whipSuccessRate ignores client_error, unavailable, redirected and proxied');
  const rate = await whipRateFor({
    success: 95, server_error: 5,
    client_error: 50, unavailable: 20, redirected: 30, proxied: 40,
  });
  assert.ok(Math.abs(rate - 0.95) < 1e-9, `expected 0.95 (routing and client outcomes excluded), got ${rate}`);
  const onlyRouting = await whipRateFor({ proxied: 10, redirected: 3, client_error: 2 });
  assert.strictEqual(onlyRouting, 1, 'no success/failure outcomes counted → 1.0');
}

async function testFanoutSkewMaxReportsWorstChannel() {
  console.log('  consumerWiringSkewMax returns the worst-channel deviation');
  // 4 active channels — three healthy (skew=1.0) and one at 0.6 (40% deviation).
  const rows = mockAppMetricRows({ fanout: [1.0, 1.0, 1.0, 0.6] });
  const deps = {
    kernel: mockKernel({ members: [{ id: 'n', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
    appMetrics: { register: { async getMetricsAsJSON() { return rows; } } },
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.ok(Math.abs(res.body.integrationHealth.consumerWiringSkewMax - 0.4) < 1e-9,
    `expected 0.4 (= 1 - 0.6), got ${res.body.integrationHealth.consumerWiringSkewMax}`);
  // DEPRECATED alias retained until 2026-08-01.
  assert.strictEqual(res.body.integrationHealth.fanoutSkewMax,
    res.body.integrationHealth.consumerWiringSkewMax,
    'fanoutSkewMax (deprecated) must mirror consumerWiringSkewMax');
}

async function testRecordingFinalizeP95Interpolation() {
  console.log('  recordingFinalizeP95Sec interpolated across buckets');
  // Cumulative buckets: 19 obs in [0,30s], 1 obs in (30s,60s]. p95 of 20 obs
  // is the 19th observation — sits at the boundary of the 30s bucket.
  // Linear interpolation across the (30s,60s] bucket: target=19 obs.
  // prevLe=30, prevCount=19, curLe=60, curCount=20. (19-19)/(20-19) = 0,
  // p95 = 30 + 0 * 30 = 30.
  const rows = mockAppMetricRows({
    finalize: {
      buckets: [
        { le: 1, count: 0 },
        { le: 5, count: 0 },
        { le: 10, count: 5 },
        { le: 30, count: 19 },
        { le: 60, count: 20 },
        { le: 120, count: 20 },
        { le: 300, count: 20 },
        { le: 600, count: 20 },
        { le: '+Inf', count: 20 },
      ],
      total: 20,
    },
  });
  const deps = {
    kernel: mockKernel({ members: [{ id: 'n', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
    appMetrics: { register: { async getMetricsAsJSON() { return rows; } } },
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  const p95 = res.body.integrationHealth.recordingFinalizeP95Sec;
  assert.ok(p95 >= 30 && p95 <= 60, `expected p95 in [30,60], got ${p95}`);
}

async function testAdmissionGateUtilizationRatio() {
  console.log('  admissionGateUtilization = podCount / MAX_TRANSPORTS_PER_POD');
  const prev = process.env.MAX_TRANSPORTS_PER_POD;
  process.env.MAX_TRANSPORTS_PER_POD = '400';
  try {
    const rows = mockAppMetricRows({ podCount: 320 });
    const deps = {
      kernel: mockKernel({ members: [{ id: 'n', status: 'ALIVE' }] }),
      clusterMetrics: mockClusterMetrics(),
      appMetrics: { register: { async getMetricsAsJSON() { return rows; } } },
    };
    const handler = snapshotHandler(deps);
    const res = makeRes();
    await handler(makeReq(), res);
    assert.ok(Math.abs(res.body.integrationHealth.admissionGateUtilization - 0.8) < 1e-9,
      `expected 0.8, got ${res.body.integrationHealth.admissionGateUtilization}`);
  } finally {
    if (prev === undefined) delete process.env.MAX_TRANSPORTS_PER_POD;
    else process.env.MAX_TRANSPORTS_PER_POD = prev;
  }
}

async function testComposeQueueDepthGauge() {
  console.log('  composeQueueDepth pulled from lvs_compose_queue_depth gauge');
  const rows = mockAppMetricRows({ composeQueueDepth: 3 });
  const deps = {
    kernel: mockKernel({ members: [{ id: 'n', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
    appMetrics: { register: { async getMetricsAsJSON() { return rows; } } },
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.body.integrationHealth.composeQueueDepth, 3,
    `expected 3, got ${res.body.integrationHealth.composeQueueDepth}`);
}

async function testComposeQueueDepthMissingGaugeIsZero() {
  console.log('  composeQueueDepth = 0 when gauge series absent (idle pipeline)');
  const rows = mockAppMetricRows({ podCount: 10 }); // no composeQueueDepth row
  const deps = {
    kernel: mockKernel({ members: [{ id: 'n', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
    appMetrics: { register: { async getMetricsAsJSON() { return rows; } } },
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.body.integrationHealth.composeQueueDepth, 0);
}

async function testComposeQueueDepthNegativeIsClamped() {
  console.log('  composeQueueDepth clamps negatives to 0 (defensive)');
  // A buggy emitter that wrote a negative value shouldn't crash the
  // operator panel.
  const rows = mockAppMetricRows({ composeQueueDepth: -2 });
  const deps = {
    kernel: mockKernel({ members: [{ id: 'n', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
    appMetrics: { register: { async getMetricsAsJSON() { return rows; } } },
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.body.integrationHealth.composeQueueDepth, 0);
}

async function testScreenSharePublishersActiveGauge() {
  console.log('  screenSharePublishersActive pulled from sfu_screen_share_publishers_active gauge');
  const rows = mockAppMetricRows({ screenSharePublishersActive: 4 });
  const deps = {
    kernel: mockKernel({ members: [{ id: 'n', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
    appMetrics: { register: { async getMetricsAsJSON() { return rows; } } },
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.body.integrationHealth.screenSharePublishersActive, 4);
}

async function testScreenShareNegativeClampedToZero() {
  console.log('  screenSharePublishersActive negative → clamped to 0 (defensive)');
  const rows = mockAppMetricRows({ screenSharePublishersActive: -3 });
  const deps = {
    kernel: mockKernel({ members: [{ id: 'n', status: 'ALIVE' }] }),
    clusterMetrics: mockClusterMetrics(),
    appMetrics: { register: { async getMetricsAsJSON() { return rows; } } },
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.body.integrationHealth.screenSharePublishersActive, 0);
}

async function testKernelMemberWithoutStatus() {
  console.log('  Kernel member without explicit status defaults to ALIVE');
  const deps = {
    kernel: mockKernel({
      members: [{ id: 'no-status-node' }],
    }),
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.body.members[0].status, 'ALIVE', 'expected ALIVE default');
}

async function testRedisNodeWithIdVariant() {
  console.log('  Redis nodes support both id and nodeId fields');
  const deps = {
    kernel: null,
    redisMesh: mockRedisMesh({
      nodes: [{ id: 'id-field' }, { nodeId: 'nodeId-field' }],
    }),
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.body.members.length, 2);
  assert.strictEqual(res.body.members[0].nodeId, 'id-field');
  assert.strictEqual(res.body.members[1].nodeId, 'nodeId-field');
}

async function testErrorResponseWhen500() {
  console.log('  500 error response when redis throws');
  const deps = {
    kernel: null,
    redisMesh: mockRedisMesh({ throwError: true }),
    clusterMetrics: mockClusterMetrics(),
  };
  const handler = snapshotHandler(deps);
  const res = makeRes();
  await handler(makeReq(), res);
  assert.strictEqual(res.statusCode, 500);
  assert.ok(res.body.error, 'expected error message');
  assert.ok(res.body.error.includes('redis unavailable'));
}

// ── Runner ───────────────────────────────────────────────────────────────────

async function run() {
  console.log('Running /api/cluster/snapshot tests...');
  await testKernelSourcedMembers();
  await testRedisFallbackWhenKernelUnavailable();
  await testNoneFallbackWhenBothUnavailable();
  await testMetricsUnavailableGracefulDefault();
  await testCorsHeaders();
  await testStableJsonShape();
  await testIntegrationHealthEmpty();
  await testWhipSuccessRateCalculation();
  await testWhipSuccessRateIgnoresRoutingAndClientOutcomes();
  await testFanoutSkewMaxReportsWorstChannel();
  await testRecordingFinalizeP95Interpolation();
  await testAdmissionGateUtilizationRatio();
  await testComposeQueueDepthGauge();
  await testComposeQueueDepthMissingGaugeIsZero();
  await testComposeQueueDepthNegativeIsClamped();
  await testScreenSharePublishersActiveGauge();
  await testScreenShareNegativeClampedToZero();
  await testKernelMemberWithoutStatus();
  await testRedisNodeWithIdVariant();
  await testErrorResponseWhen500();
  console.log('✅ All /api/cluster/snapshot tests passed\n');
}

if (require.main === module) {
  run().catch((err) => {
    console.error('Test failed:', err);
    process.exit(1);
  });
}

module.exports = { run };
