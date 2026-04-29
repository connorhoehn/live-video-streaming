/**
 * Custom PlacementStrategy for distributed-core's ResourceRouter.
 *
 * Preserves the SFU-specific load formula where producers are weighted 5x,
 * transports 2x, consumers 1x, and participants 2x. Each node publishes its
 * load via PubSub; this strategy reads the cached values and picks the
 * least-loaded candidate.
 */
class MediaSoupLoadPlacement {
  constructor() {
    // nodeId -> { load: number, updatedAt: number }
    this._nodeLoads = new Map();
  }

  /**
   * Called by each node's stats loop to publish its current load.
   */
  updateNodeLoad(nodeId, load) {
    this._nodeLoads.set(nodeId, { load, updatedAt: Date.now() });
  }

  /**
   * Get a node's last-known load. Returns 0 for unknown nodes (optimistic —
   * newly joined nodes with no published load will be selected first, which
   * is desirable since they're genuinely unloaded).
   */
  getNodeLoad(nodeId) {
    const entry = this._nodeLoads.get(nodeId);
    if (!entry) return 0;
    // Expire stale entries (>30s) — treat as unknown
    if (Date.now() - entry.updatedAt > 30000) return 0;
    return entry.load;
  }

  /**
   * PlacementStrategy interface required by distributed-core's ResourceRouter.
   * @param {string} resourceId - The resource being placed
   * @param {string} localNodeId - This node's ID
   * @param {string[]} candidates - ALIVE node IDs from cluster membership
   * @returns {string} The selected node ID
   */
  selectNode(resourceId, localNodeId, candidates) {
    if (candidates.length === 0) return localNodeId;

    let minLoad = Infinity;
    let selected = localNodeId;

    for (const nodeId of candidates) {
      const load = this.getNodeLoad(nodeId);
      if (load < minLoad || (load === minLoad && nodeId === localNodeId)) {
        minLoad = load;
        selected = nodeId;
      }
    }

    return selected;
  }
}

module.exports = MediaSoupLoadPlacement;
