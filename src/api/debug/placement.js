// GET /api/debug/placement — placement decision metric snapshot.
//
// On-call runbook companion: shows current counters from the ADR-003
// placement strategy pipeline in one curl so operators can diagnose
// claim-redirect anomalies (stampede suppression, strategy errors,
// room-affinity misses) without parsing Prometheus scrape output.
//
// Response shape (stable; consumers may pin):
//   {
//     "decisions": {
//       "room_affine":     <number>,
//       "load_only":       <number>,
//       "overflow_buddy":  <number>,
//       "default":         <number>,
//       "strategy_error":  <number>
//     },
//     "antiStampedeFires": <number>,   // times stampede suppression fired
//     "redirectsTo":  { "<peerNodeId>": <number>, ... },  // 307 hop destinations
//     "lastDecisionAt": null,          // not tracked on counters; null always
//     "currentStrategyOrder": ["room-affine", "load-aware"],
//     "self": {
//       "nodeId": "...",
//       "claimWindowCount": <number>,  // room-affinity leases held (proxy for window state)
//       "claimsHeld":       <number>   // channel-owner leases held
//     }
//   }
//
// Admin auth required. Read-only. Cheap (reads from in-process prom-client
// registry + in-memory ChannelRouter maps — no Redis round-trips).
//
// Empty or absent deps produce safe zero-filled responses so local dev and
// partially-bootstrapped pods always get a coherent body.

'use strict';

const log = require('../../log').child({ subsystem: 'api-debug-placement' });

// Outcome labels pre-seeded by cluster-metrics.js at startup.
const OUTCOME_LABELS = ['room_affine', 'load_only', 'overflow_buddy', 'default', 'strategy_error'];

/**
 * Read labelled counter values from the prom-client registry.
 *
 * @param {string} metricName  - exact metric name as registered
 * @returns {Promise<Record<string, Record<string, number>>>}
 *   Outer key: metric name; inner key: label combo string → value.
 *   Returns {} on any error (metric missing, prom-client unavailable).
 */
async function readCounterValues(register, metricName) {
  if (!register || typeof register.getMetricsAsJSON !== 'function') return {};
  try {
    const all = await register.getMetricsAsJSON();
    const entry = all.find((m) => m.name === metricName);
    if (!entry) return {};
    const result = {};
    for (const { labels, value } of (entry.values || [])) {
      result[labels] = value;
    }
    return result;
  } catch (_) {
    return {};
  }
}

const handler = (deps) => async (req, res) => {
  try {
    // ── placement decision counters ───────────────────────────────────────
    let clusterMetrics = null;
    try { clusterMetrics = require('../../observability/cluster-metrics'); }
    catch (_) { /* metrics module optional */ }

    const register = clusterMetrics && clusterMetrics.register;

    // sfu_placement_decision_total{outcome=...}
    const decisionRaw = await readCounterValues(register, 'sfu_placement_decision_total');

    // Normalise: the raw keys are prom-client label objects serialised as
    // "{outcome=\"room_affine\"}" strings when getMetricsAsJSON is called;
    // the actual values array already has { labels: { outcome: 'room_affine' }, value: N }.
    // We indexed by the labels object above — rebuild correctly.
    let decisionJson = {};
    if (register && typeof register.getMetricsAsJSON === 'function') {
      try {
        const all = await register.getMetricsAsJSON();
        const entry = all.find((m) => m.name === 'sfu_placement_decision_total');
        if (entry) {
          for (const { labels, value } of (entry.values || [])) {
            const outcome = labels && labels.outcome;
            if (outcome) decisionJson[outcome] = value;
          }
        }
      } catch (_) { /* best-effort */ }
    }

    const decisions = {};
    for (const outcome of OUTCOME_LABELS) {
      decisions[outcome] = decisionJson[outcome] != null ? decisionJson[outcome] : 0;
    }

    // ── anti-stampede fires ───────────────────────────────────────────────
    // channel_claim_redirect_loop_avoided_total increments when the
    // stampede gate suppresses a redirect.
    let antiStampedeFires = 0;
    if (register && typeof register.getMetricsAsJSON === 'function') {
      try {
        const all = await register.getMetricsAsJSON();
        const entry = all.find((m) => m.name === 'channel_claim_redirect_loop_avoided_total');
        if (entry && entry.values && entry.values.length > 0) {
          antiStampedeFires = entry.values[0].value || 0;
        }
      } catch (_) { /* best-effort */ }
    }

    // ── redirectsTo: per-target-node 307 hop counts ───────────────────────
    // sfu_admission_gate_307_total{target_node, scope} — sum across scopes
    // per target node.
    const redirectsTo = {};
    if (register && typeof register.getMetricsAsJSON === 'function') {
      try {
        const all = await register.getMetricsAsJSON();
        const entry = all.find((m) => m.name === 'sfu_admission_gate_307_total');
        if (entry) {
          for (const { labels, value } of (entry.values || [])) {
            const node = labels && labels.target_node;
            if (node && node !== 'unknown') {
              redirectsTo[node] = (redirectsTo[node] || 0) + value;
            }
          }
        }
      } catch (_) { /* best-effort */ }
    }

    // ── channelRouter self-state ──────────────────────────────────────────
    const channelRouter = deps && deps.channelRouter;
    const nodeId = (deps && deps.nodeId) || process.env.NODE_ID || 'unknown';

    let claimWindowCount = 0;
    let claimsHeld = 0;
    let currentStrategyOrder = [];

    if (channelRouter) {
      // Room-affinity leases held on this pod (proxy for claim-window state).
      if (channelRouter._roomClaims && typeof channelRouter._roomClaims.size === 'number') {
        claimWindowCount = channelRouter._roomClaims.size;
      }
      // Channel-owner leases held on this pod.
      if (channelRouter._claims && typeof channelRouter._claims.size === 'number') {
        claimsHeld = channelRouter._claims.size;
      }
      // Baked-in pipeline order from the strategy registry.
      if (
        channelRouter._placementRegistry &&
        Array.isArray(channelRouter._placementRegistry.strategies)
      ) {
        currentStrategyOrder = channelRouter._placementRegistry.strategies
          .map((s) => s.id)
          .filter(Boolean);
      }
    }

    res.json({
      decisions,
      antiStampedeFires,
      redirectsTo,
      lastDecisionAt: null, // counters carry no timestamps; null is correct
      currentStrategyOrder,
      self: {
        nodeId,
        claimWindowCount,
        claimsHeld,
      },
    });
  } catch (err) {
    log.error({ err: err && err.message }, 'debug/placement failed');
    res.status(500).json({ error: err && err.message });
  }
};

module.exports = handler;
module.exports.handler = handler;
