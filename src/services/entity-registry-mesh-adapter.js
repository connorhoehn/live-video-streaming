/**
 * EntityRegistryMeshAdapter — drop-in replacement for RedisMeshState that backs
 * stream and node status data with distributed-core's EntityRegistry via
 * ClusterAdapter scopes.
 *
 * The mesh-pipe surface (storePipeTransport / setPipeProducer /
 * getPipeProducersBySource / clearNodeState / validatePipeTransports /
 * cleanupStaleNodePipes / …) was removed alongside hub#1007. Pipe-state
 * coordination now lives entirely in MeshPipeManager + dcore PeerMessaging;
 * no caller in the live data plane goes through this adapter for pipe data.
 *
 * `cleanupExpiredData` stays a no-op — the CRDT EntityRegistry +
 * AutoReclaimPolicy + FailureDetectorBridge handle stream-state cleanup
 * automatically.
 *
 * The Redis adapter's per-source / per-arn SET indexes (E1 punch list,
 * hub#1368) don't have an analogue here — `getEntitiesByPrefix` already
 * does a hashed prefix lookup against the in-memory registry, so no extra
 * index is needed. We do mirror the `unregisterStream` / `removeNodeStatus`
 * surface so callers can target either backend uniformly.
 */

class EntityRegistryMeshAdapter {
  /**
   * @param {import('./cluster-adapter')} clusterAdapter
   */
  constructor(clusterAdapter) {
    this.clusterAdapter = clusterAdapter;
    this.nodeId = clusterAdapter.nodeId;
  }

  /** Always true when the cluster is started. */
  get connected() {
    return this.clusterAdapter.started;
  }

  // ─── Stream Routing ──────────────────────────────────────────────────

  /**
   * Register a stream entity.
   */
  async registerStream(streamData) {
    try {
      const scope = this.clusterAdapter.streamScope;
      const entityId = `${streamData.roomId}:${streamData.participantId}`;
      const metadata = {
        streamId: streamData.streamId,
        participantId: streamData.participantId,
        roomId: streamData.roomId,
        sourceNode: streamData.sourceNode,
        hasAudio: !!streamData.hasAudio,
        hasVideo: !!streamData.hasVideo,
        audioProducerId: streamData.audioProducerId || null,
        videoProducerId: streamData.videoProducerId || null,
        createdAt: new Date().toISOString(),
      };

      await scope.claim(entityId, { metadata });
      console.log(`[EntityMesh] Registered stream: ${streamData.streamId} on ${streamData.sourceNode}`);
      return true;
    } catch (error) {
      console.error('[EntityMesh] Failed to register stream:', error.message);
      return false;
    }
  }

  /**
   * Mirror of `RedisMeshState.unregisterStream` — releases the claim on the
   * stream entity so the registry can reclaim the slot eagerly instead of
   * waiting for AutoReclaimPolicy / FailureDetectorBridge to TTL it out.
   */
  async unregisterStream(roomId, participantId) {
    try {
      const scope = this.clusterAdapter.streamScope;
      const entityId = `${roomId}:${participantId}`;
      if (typeof scope.release === 'function') {
        await scope.release(entityId);
      } else if (typeof scope.unclaim === 'function') {
        await scope.unclaim(entityId);
      }
      return true;
    } catch (error) {
      console.error('[EntityMesh] Failed to unregister stream:', error.message);
      return false;
    }
  }

  /**
   * Get active streams, optionally filtered to a room.
   */
  async getActiveStreams(roomId = null) {
    try {
      const registry = this.clusterAdapter.registry;
      const prefix = roomId ? `streams:${roomId}:` : 'streams:';
      const entities = registry.getEntitiesByPrefix(prefix);
      return entities
        .filter(e => e.metadata && e.metadata.streamId)
        .map(e => ({
          streamId: e.metadata.streamId,
          participantId: e.metadata.participantId,
          roomId: e.metadata.roomId,
          sourceNode: e.metadata.sourceNode,
          hasAudio: !!e.metadata.hasAudio,
          hasVideo: !!e.metadata.hasVideo,
          audioProducerId: e.metadata.audioProducerId || null,
          videoProducerId: e.metadata.videoProducerId || null,
          createdAt: e.metadata.createdAt,
        }));
    } catch (error) {
      console.error('[EntityMesh] Failed to get active streams:', error.message);
      return [];
    }
  }

  // ─── Node Status ─────────────────────────────────────────────────────

  /**
   * Node status is managed by distributed-core's ClusterManager gossip.
   * This is a no-op — the adapter reads live membership instead.
   */
  async updateNodeStatus(_nodeData) {
    return true;
  }

  /**
   * Mirror of `RedisMeshState.removeNodeStatus`. Membership is gossip-driven
   * here so there is no shared SET to prune; this stays a no-op for
   * surface-parity with the Redis adapter.
   */
  async removeNodeStatus(_nodeId) {
    return true;
  }

  /**
   * Get active nodes from distributed-core membership (replaces Redis node:* keys).
   */
  async getActiveNodes() {
    try {
      return this.clusterAdapter.getAliveNodes();
    } catch (error) {
      console.error('[EntityMesh] Failed to get active nodes:', error.message);
      return [];
    }
  }

  // ─── Cleanup (no-ops — handled by CRDT + AutoReclaimPolicy) ─────────

  async connect() { /* no-op: cluster already started */ }
  async disconnect() { /* no-op: cluster shutdown is separate */ }
  async cleanupExpiredData() { /* no-op: CRDT tombstones expire automatically */ }
}

module.exports = EntityRegistryMeshAdapter;
