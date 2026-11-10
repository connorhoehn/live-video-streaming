// GET /api/cluster/snapshot
//
// Operator-facing JSON snapshot of cluster state. Mirrors the Prometheus
// dcore_* metrics that already drive the Grafana panel, but in a structured
// shape an admin UI / CLI can consume without re-implementing prom-text
// parsing.
//
// Response shape (stable; consumers may pin):
//   {
//     "members": [{"nodeId": str, "status": "ALIVE|SUSPECT|DEAD"}],
//     "ownedLocally": int,
//     "orphanedTotal": int,
//     "duplicateClaimTotal": int,
//     "lockHeldLocally": int,
//     "integrationHealth": {
//       "whipSuccessRate": number in [0,1],         // success / (success + server_error + rejected_capacity)
//       "consumerWiringSkewMax": number in [0,1],   // max(1 - actual/expected)
//       "fanoutSkewMax": number in [0,1],           // DEPRECATED JSON alias of consumerWiringSkewMax (Prometheus gauge alias removed Wave 7 Stream 2.3)
//       "recordingFinalizeP95Sec": number,          // p95 from histogram buckets
//       "admissionGateUtilization": number in [0,Inf),  // pod_count / pod_cap
//       "composeQueueDepth": number in [0,Inf),         // lvs_compose_queue_depth gauge (this pod, summed if multi-series)
//       "screenSharePublishersActive": number in [0,Inf) // sfu_screen_share_publishers_active gauge (this pod)
//     },
//     "source": "kernel" | "redis" | "none",
//     "ts": ISO8601
//   }
//
// Integration health is derived from the local prom-client registry. No
// external Prometheus query — all four signals come from `register.getMetricsAsJSON()`
// (cumulative counters for whip outcomes, gauges for fanout-skew + pod transport
// count, histogram buckets for the recording finalize tail). The "5m" label
// that prometheus alert rules use to window these is computed by Prometheus
// itself at query time; the snapshot just exposes the current per-process
// cumulative state so the UI panel can show a live single-pod read.
//
// Source resolution mirrors src/cluster/metrics-bridge.js:
//   - When COORDINATION_KERNEL=on AND the kernel is wired, members come
//     from cluster.clusterManager.getMembership() (real ALIVE/SUSPECT/DEAD).
//   - Else, fall back to redisMesh.getActiveNodes() (every node ALIVE).
//   - If neither, return an empty member list with source="none".
//
// CORS open. Read-only. Cheap (single Redis hash read or kernel snapshot).

'use strict';

const log = require('../../log').child({ subsystem: 'api-cluster' });
const STATUS_NUM_TO_STR = { 0: 'DEAD', 1: 'SUSPECT', 2: 'ALIVE' };

function corsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
}

function readKernelMembers(kernel) {
  if (!kernel || !kernel.clusterManager) return null;
  if (typeof kernel.clusterManager.getMembership !== 'function') return null;
  const membership = kernel.clusterManager.getMembership();
  if (!membership || typeof membership.values !== 'function') return null;
  const out = [];
  for (const m of membership.values()) {
    if (!m || !m.id) continue;
    out.push({
      nodeId: m.id,
      status: String(m.status || 'ALIVE').toUpperCase(),
    });
  }
  return out;
}

async function readRedisMembers(redisMesh) {
  if (!redisMesh || typeof redisMesh.getActiveNodes !== 'function') return null;
  const nodes = await redisMesh.getActiveNodes();
  return (nodes || [])
    .map((n) => ({ nodeId: n.id || n.nodeId, status: 'ALIVE' }))
    .filter((m) => m.nodeId);
}

/**
 * Read a metric value from cluster-metrics, defaulting to 0 when the metric
 * isn't accessible (test contexts, prom-client not loadable, etc.).
 */
async function readMetricValue(deps, name, labelMatch) {
  try {
    const cm = deps.clusterMetrics || require('../../observability/cluster-metrics');
    if (!cm || !cm.register) return 0;
    const json = await cm.register.getMetricsAsJSON();
    const m = json.find((x) => x.name === name);
    if (!m || !Array.isArray(m.values)) return 0;
    if (!labelMatch) {
      // Sum across all label series (matches prom-client's "current value"
      // semantics for an unlabeled gauge with no labels parameter).
      let total = 0;
      for (const v of m.values) total += Number(v.value) || 0;
      return total;
    }
    const hit = m.values.find((v) => {
      for (const [k, want] of Object.entries(labelMatch)) {
        if (v.labels[k] !== want) return false;
      }
      return true;
    });
    return hit ? Number(hit.value) || 0 : 0;
  } catch (_) {
    return 0;
  }
}

/**
 * Load the app-metrics registry (separate from clusterMetrics — the WHIP /
 * fanout / recording / pod-transport gauges live in src/observability/metrics.js,
 * not cluster-metrics). Falls back to clusterMetrics when only one registry
 * is available (test contexts that pass a single combined mock).
 */
function _resolveAppMetrics(deps) {
  if (deps.appMetrics && deps.appMetrics.register) return deps.appMetrics;
  try {
    const mod = require('../../observability/metrics');
    if (mod && mod.register) return mod;
  } catch (_) { /* not installed in test */ }
  // Fall through to cluster-metrics as a single combined source — tests can
  // pass a mock that covers both metric families on the same register.
  if (deps.clusterMetrics && deps.clusterMetrics.register) return deps.clusterMetrics;
  return null;
}

async function _allMetricsAsJSON(appMetrics) {
  if (!appMetrics || !appMetrics.register) return [];
  try {
    const arr = await appMetrics.register.getMetricsAsJSON();
    return Array.isArray(arr) ? arr : [];
  } catch (_) { return []; }
}

/**
 * WHIP success ratio from the histogram's cumulative `_count` by outcome,
 * with the same definition as the SfuWhipSuccessRateLow alert
 * (k8s/base/prometheus-rules.yaml):
 *
 *   success / (success + server_error + rejected_capacity)
 *
 * observeWhip records one outcome per request: success, client_error,
 * rejected_capacity, unavailable, redirected, proxied, server_error. Routing
 * outcomes (proxied, redirected), client errors and transient `unavailable`
 * are in neither term. prom-client renders a Histogram's count rows with
 * `metricName === <name> + '_count'`. With no counted requests the ratio is
 * 1.0 ("no traffic means no problem", as the alert does not fire).
 */
const WHIP_FAILURE_OUTCOMES = new Set(['server_error', 'rejected_capacity']);

function _computeWhipSuccessRate(allMetrics) {
  const hist = allMetrics.find((m) => m.name === 'sfu_whip_duration_seconds');
  if (!hist || !Array.isArray(hist.values)) return 1.0;
  let success = 0;
  let failed = 0;
  for (const v of hist.values) {
    if (!v.metricName) continue;
    if (!v.metricName.endsWith('_count')) continue;
    const labels = v.labels || {};
    const n = Number(v.value) || 0;
    if (labels.outcome === 'success') success += n;
    else if (WHIP_FAILURE_OUTCOMES.has(labels.outcome)) failed += n;
  }
  const total = success + failed;
  if (total <= 0) return 1.0;
  return Math.max(0, Math.min(1, success / total));
}

/**
 * Max observed per-pod consumer-wiring deviation across active channels.
 * Returns max(1 - skew) where skew = actual/expected and the gauge is
 * `sfu_session_consumer_wiring_skew`. A healthy channel reports skew=1.0
 * (or the room is single-participant and the producer side defaults to 1.0
 * in `setFanoutCounts`). 0 = all channels healthy; 1 = at least one channel
 * has zero actual consumers.
 */
function _computeConsumerWiringSkewMax(allMetrics) {
  const gauge = allMetrics.find((m) => m.name === 'sfu_session_consumer_wiring_skew');
  if (!gauge || !Array.isArray(gauge.values) || gauge.values.length === 0) return 0;
  let worst = 0; // max deviation from healthy
  for (const v of gauge.values) {
    const skew = Number(v.value);
    if (!Number.isFinite(skew)) continue;
    const dev = Math.max(0, 1 - skew);
    if (dev > worst) worst = dev;
  }
  return Math.min(1, worst);
}

/**
 * p95 of the recording-finalize histogram by linear interpolation across the
 * cumulative bucket counts (prom-client emits histogram buckets as
 * `{metricName, value, labels: {le: '5'}}` rows plus a `_sum` / `_count`
 * pair). Sums across all destination/outcome labels for a single
 * cluster-wide tail metric. Returns 0 when no observations have been recorded.
 */
function _computeRecordingFinalizeP95(allMetrics) {
  const hist = allMetrics.find((m) => m.name === 'sfu_recording_finalize_seconds');
  if (!hist || !Array.isArray(hist.values)) return 0;
  // Bucket-aggregate: sum the cumulative `le` counts across all label-tuples.
  // Two tuples observing 3 obs each at le=10 contribute le=10 → 6.
  const byBucket = new Map(); // le-as-number → cumulative count
  let totalCount = 0;
  for (const v of hist.values) {
    if (!v.metricName) continue;
    if (v.metricName.endsWith('_sum')) continue;
    if (v.metricName.endsWith('_count')) {
      totalCount += Number(v.value) || 0;
      continue;
    }
    // bucket row: metricName === histogram_name + '_bucket'
    const leRaw = v.labels && v.labels.le;
    if (leRaw === undefined) continue;
    const le = leRaw === '+Inf' ? Infinity : Number(leRaw);
    if (!Number.isFinite(le) && le !== Infinity) continue;
    byBucket.set(le, (byBucket.get(le) || 0) + (Number(v.value) || 0));
  }
  if (totalCount <= 0 || byBucket.size === 0) return 0;
  // Sort buckets ascending. Find the smallest bucket whose cumulative count
  // crosses the 0.95 mark.
  const buckets = [...byBucket.entries()].sort((a, b) => a[0] - b[0]);
  const target = totalCount * 0.95;
  let prevLe = 0;
  let prevCount = 0;
  for (const [le, count] of buckets) {
    if (count >= target) {
      if (le === Infinity) return prevLe; // saturated upper bucket — pin at prev boundary
      // Linear interpolation within the bucket (matches Prometheus histogram_quantile).
      const fraction = (target - prevCount) / Math.max(1e-9, count - prevCount);
      return prevLe + Math.max(0, Math.min(1, fraction)) * (le - prevLe);
    }
    prevLe = le === Infinity ? prevLe : le;
    prevCount = count;
  }
  return prevLe;
}

/**
 * Per-pod admission gate utilization: current pod transport count divided by
 * the configured cap (MAX_TRANSPORTS_PER_POD, default 1000 — matches
 * src/managers/TransportManager.js:_maxTransportsPerPod). Reads
 * `sfu_pod_transport_count` gauge. Bounded at the bottom by 0; can exceed 1
 * briefly if the gauge is over the cap (admission gate refuses new transports
 * at 100% — existing ones can still drain).
 */
function _computeAdmissionGateUtilization(allMetrics) {
  const gauge = allMetrics.find((m) => m.name === 'sfu_pod_transport_count');
  if (!gauge || !Array.isArray(gauge.values) || gauge.values.length === 0) return 0;
  let podCount = 0;
  for (const v of gauge.values) podCount += Number(v.value) || 0;
  // Same parsing as TransportManager: unset → 1000, 0/unlimited → no cap
  // (utilization reads 0 rather than dividing by a fallback 1000).
  const cap = require('../../config/caps').parseCapEnv('MAX_TRANSPORTS_PER_POD', 1000);
  return Math.max(0, podCount / cap);
}

/**
 * Currently-active screen-share publishers on this pod. Reads the
 * `sfu_screen_share_publishers_active` gauge that the WHIP path
 * updates via incScreenSharePublishers / decScreenSharePublishers on
 * `:screen` sub-pid open/close. 0 = no screen-share activity on this
 * pod; higher = concurrent screen-shares. Sum across pod values for
 * a cluster-wide read.
 */
function _computeScreenSharePublishersActive(allMetrics) {
  const gauge = allMetrics.find((m) => m.name === 'sfu_screen_share_publishers_active');
  if (!gauge || !Array.isArray(gauge.values) || gauge.values.length === 0) return 0;
  let total = 0;
  for (const v of gauge.values) total += Number(v.value) || 0;
  return Math.max(0, total);
}

/**
 * Current compose-job queue depth on this pod. Reads the
 * `lvs_compose_queue_depth` gauge that RecordingManager updates via
 * `setComposeQueueDepth` on every queue push/pop. 0 = pipeline idle;
 * 5+ = compose pipeline saturated (recordings will sit waiting before
 * the final composed.mp4 lands).
 *
 * Cardinality: 1 series per pod (node_id only). Sum across pod values
 * for a cluster-wide queue depth read.
 */
function _computeComposeQueueDepth(allMetrics) {
  const gauge = allMetrics.find((m) => m.name === 'lvs_compose_queue_depth');
  if (!gauge || !Array.isArray(gauge.values) || gauge.values.length === 0) return 0;
  let total = 0;
  for (const v of gauge.values) total += Number(v.value) || 0;
  return Math.max(0, total);
}

async function readIntegrationHealth(deps) {
  const appMetrics = _resolveAppMetrics(deps);
  const all = await _allMetricsAsJSON(appMetrics);
  const consumerWiringSkewMax = _computeConsumerWiringSkewMax(all);
  return {
    whipSuccessRate: _computeWhipSuccessRate(all),
    consumerWiringSkewMax,
    // DEPRECATED JSON field — mirrors consumerWiringSkewMax. The underlying
    // Prometheus gauge alias was removed in Wave 7 Stream 2.3. This field
    // is retained for API consumers that read fanoutSkewMax directly; remove
    // once all callers have migrated to consumerWiringSkewMax.
    fanoutSkewMax: consumerWiringSkewMax,
    recordingFinalizeP95Sec: _computeRecordingFinalizeP95(all),
    admissionGateUtilization: _computeAdmissionGateUtilization(all),
    composeQueueDepth: _computeComposeQueueDepth(all),
    screenSharePublishersActive: _computeScreenSharePublishersActive(all),
  };
}

const handler = (deps) => async (req, res) => {
  corsHeaders(res);
  try {
    let members = readKernelMembers(deps.kernel);
    let source = 'kernel';
    if (!members) {
      members = await readRedisMembers(deps.redisMesh);
      source = members ? 'redis' : 'none';
    }
    if (!members) members = [];

    const [
      ownedLocally,
      orphanedTotal,
      duplicateClaimTotal,
      lockHeldLocally,
      integrationHealth,
    ] = await Promise.all([
      readMetricValue(deps, 'dcore_router_owned_locally'),
      readMetricValue(deps, 'dcore_router_orphaned_total'),
      readMetricValue(deps, 'dcore_router_duplicate_claim_total'),
      readMetricValue(deps, 'dcore_lock_held_locally'),
      readIntegrationHealth(deps),
    ]);

    res.setHeader('Cache-Control', 'no-cache');
    res.json({
      members,
      ownedLocally,
      orphanedTotal,
      duplicateClaimTotal,
      lockHeldLocally,
      integrationHealth,
      source,
      ts: new Date().toISOString(),
    });
  } catch (err) {
    log.error({ err: err.message }, 'cluster/snapshot failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = handler;
module.exports.handler = handler;
module.exports.STATUS_NUM_TO_STR = STATUS_NUM_TO_STR;
