'use strict';

/**
 * Cluster placement helpers (admission-gate 307 pickoff, hub#1366).
 *
 * TODO (agent 6A / ChannelRouter): when 6A's placement work lands, the
 * `pickLeastLoadedPeer` helper here should move into that module and this
 * file should re-export it from there. This is the inline copy filed as
 * part of agent 5A's D2 v1 implementation so the WHIP/WHEP saturation
 * path has the helper today without blocking on 6A's broader refactor.
 *
 * Public surface:
 *
 *   pickLeastLoadedPeer({ peerLoadMap, selfNodeId, trailNodeIds,
 *                         minHeadroomPct, freshnessMs, aliveNodeIds })
 *     → string | null
 *
 *     Selects the nodeId of the peer with the most headroom (lowest
 *     cpuPct), subject to all filters:
 *       - peer is NOT the local pod (selfNodeId)
 *       - peer is NOT already in the pickoff trail (loop guard)
 *       - peer's gossip ts is fresh (now - ts < freshnessMs)
 *       - peer's cpuPct ≤ (100 - minHeadroomPct)
 *       - peer is in aliveNodeIds when that filter is provided (Set)
 *
 *     Returns null when no peer satisfies every filter — the caller
 *     falls through to 503 (degraded path).
 */

/**
 * Score a peer for the "least loaded with headroom" sort.
 *
 * cpuPct is the dominant signal (per the D2 design — gate saturation
 * correlates more strongly with CPU than with bandwidth). egressBps is
 * a tie-breaker so a quiet pod beats a busy-but-cool pod when both
 * have identical CPU. We do NOT use the composite score from
 * peerLoad.peerLoadProvider() here — that score weights channel
 * ownership, which is irrelevant for "which pod has spare admission-
 * gate capacity right now."
 */
function _scorePeer(info) {
  const cpu = Number(info && info.cpuPct) || 0;
  const egress = Number(info && info.egressBps) || 0;
  // Lower is better. Multiply cpu by a large constant so cpu dominates;
  // egress is a tie-breaker in the [0, 1e6] range.
  return cpu * 1e9 + egress;
}

function pickLeastLoadedPeer(opts) {
  const {
    peerLoadMap,
    selfNodeId,
    trailNodeIds = [],
    minHeadroomPct = 25,
    freshnessMs = 15000,
    aliveNodeIds = null,
    now = Date.now(),
  } = opts || {};

  if (!peerLoadMap || typeof peerLoadMap.entries !== 'function') return null;

  const trail = new Set(Array.isArray(trailNodeIds) ? trailNodeIds : []);
  // Eligibility threshold: a peer's cpuPct must be at or below this for
  // it to count as "headroom available." With the default 25% headroom
  // requirement, peers above 75% CPU are skipped.
  const maxCpuPct = Math.max(0, Math.min(100, 100 - Number(minHeadroomPct || 0)));

  let bestId = null;
  let bestScore = Infinity;
  for (const [id, info] of peerLoadMap.entries()) {
    if (!id || !info) continue;
    if (id === selfNodeId) continue;
    if (trail.has(id)) continue;
    if (aliveNodeIds && !aliveNodeIds.has(id)) continue;
    const ts = Number(info.ts) || 0;
    if (!ts || (now - ts) >= freshnessMs) continue;
    const cpu = Number(info.cpuPct) || 0;
    if (cpu > maxCpuPct) continue;
    const score = _scorePeer(info);
    if (score < bestScore) {
      bestScore = score;
      bestId = id;
    }
  }
  return bestId;
}

module.exports = {
  pickLeastLoadedPeer,
};
