'use strict';

/**
 * Placement helpers — D1 / D2 (hub#1365).
 *
 * Pure functions over a `peerLoadGossip.getPeerLoadMap()` snapshot. Lives in
 * its own module (not on peerLoad.js, which is owned by 5B for the read-path
 * refactor) so D1 (ChannelRouter.claim) and the future D2 WHIP/WHEP route
 * handlers can both consume the same scoring shape without import cycles.
 *
 * Public API:
 *   - composeLoadScore(entry)                — composite-score function used
 *                                              by both claim() and
 *                                              pickLeastLoadedPeer.
 *   - pickLeastLoadedPeer({ peerLoadMap,
 *                          exclude,
 *                          minHeadroomPct,
 *                          freshnessMs })   — returns
 *                                              `{ nodeId, score, entry }` or
 *                                              null.
 *
 * The composite weights are kept ALIGNED with
 * `peerLoadGossip.peerLoadProvider()` (egress + sessions*1000 +
 * channels*5000, multiplied by cpu dampener) so a peer that looks "least
 * loaded" via the placement helper also looks least loaded via the
 * RebalancePolicy provider. Two callers, one cost model.
 */

// Weights mirrored from peerLoadGossip.peerLoadProvider() so the placement
// surface and the rebalance surface stay in lock-step. Bumping these in one
// place WITHOUT the other re-creates the bug the unified score was trying
// to prevent (placement says pod-B is hot, rebalancer says it isn't,
// channels stack on pod-A).
const SESSION_WEIGHT = 1000;
const CHANNEL_WEIGHT = 5000;
const CPU_CAP_PCT = 95;
const CPU_DAMPENER_SCALE = 5;

/**
 * Build the composite load score for one peer-load entry. Lower = less
 * loaded. Returns 0 for missing/empty entries so a peer with no published
 * sample sorts to the front (a brand-new pod that hasn't gossiped yet is
 * the safest candidate to give a fresh channel to).
 *
 * @param {object|null} entry - { egressBps, sessionCount, channelCount, cpuPct }
 * @returns {number}
 */
function composeLoadScore(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  const egress = Number(entry.egressBps) || 0;
  const sessions = Number(entry.sessionCount) || 0;
  const channels = Number(entry.channelCount) || 0;
  const cpuPct = Math.min(CPU_CAP_PCT, Math.max(0, Number(entry.cpuPct) || 0));
  const cpuMultiplier = 1 + (cpuPct / 100) * CPU_DAMPENER_SCALE;
  return (egress + sessions * SESSION_WEIGHT + channels * CHANNEL_WEIGHT) * cpuMultiplier;
}

/**
 * Pick the least-loaded peer from a peer-load map, applying freshness and
 * headroom filters.
 *
 * @param {object}  opts
 * @param {Map<string, object>} opts.peerLoadMap - shape from
 *   `peerLoadGossip.getPeerLoadMap()` — Map<nodeId, { egressBps,
 *    sessionCount, channelCount, cpuPct, ts, ... }>.
 * @param {Set<string>|string[]|null} [opts.exclude] - nodeIds to skip
 *   (e.g. self, dead nodes, denylisted pods).
 * @param {number} [opts.minHeadroomPct=5] - skip peers with cpuPct
 *   greater than (100 - minHeadroomPct). Default 5% headroom — we never
 *   pick a peer pinned above 95% CPU.
 * @param {number} [opts.freshnessMs=15000] - drop entries whose `ts`
 *   is older than this. Default 15s = 3× gossip interval, so a peer with
 *   one missed publish still counts but a partitioned peer doesn't.
 *
 * @returns {{ nodeId: string, score: number, entry: object } | null}
 *   null when the map is empty after filtering.
 */
function pickLeastLoadedPeer({
  peerLoadMap,
  exclude = null,
  minHeadroomPct = 5,
  freshnessMs = 15000,
} = {}) {
  if (!peerLoadMap || typeof peerLoadMap.entries !== 'function') return null;

  // Normalize exclude into a Set for O(1) membership tests.
  let excludeSet;
  if (exclude == null) excludeSet = null;
  else if (exclude instanceof Set) excludeSet = exclude;
  else if (Array.isArray(exclude)) excludeSet = new Set(exclude);
  else excludeSet = null;

  const cpuCeiling = 100 - Math.max(0, Math.min(100, Number(minHeadroomPct) || 0));
  const now = Date.now();
  const cutoff = Number.isFinite(freshnessMs) && freshnessMs > 0
    ? now - freshnessMs
    : -Infinity;

  let bestId = null;
  let bestScore = Infinity;
  let bestEntry = null;

  for (const [nodeId, entry] of peerLoadMap.entries()) {
    if (!nodeId || !entry) continue;
    if (excludeSet && excludeSet.has(nodeId)) continue;
    const ts = Number(entry.ts);
    if (Number.isFinite(ts) && ts < cutoff) continue;
    const cpu = Number(entry.cpuPct) || 0;
    if (cpu > cpuCeiling) continue;
    const score = composeLoadScore(entry);
    // Tie-break on nodeId so the choice is deterministic across pods —
    // two pods running this with the same map must pick the same winner,
    // otherwise the redirect ping-pongs.
    if (score < bestScore || (score === bestScore && (bestId == null || nodeId < bestId))) {
      bestScore = score;
      bestId = nodeId;
      bestEntry = entry;
    }
  }

  if (bestId == null) return null;
  return { nodeId: bestId, score: bestScore, entry: bestEntry };
}

module.exports = {
  composeLoadScore,
  pickLeastLoadedPeer,
  // Weights are exported for tests that want to validate scoring math
  // without re-importing peerLoadGossip.
  _weights: {
    SESSION_WEIGHT,
    CHANNEL_WEIGHT,
    CPU_CAP_PCT,
    CPU_DAMPENER_SCALE,
  },
};
