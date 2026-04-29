/**
 * EntityRegistryMeshAdapter — drop-in replacement for RedisMeshState that backs
 * pipe transport, pipe producer, stream, and node status data with
 * distributed-core's EntityRegistry via ClusterAdapter scopes.
 *
 * The adapter exposes the same method signatures as RedisMeshState so that
 * consuming code (webrtcEvents, produce.js, websocket/index.js) can switch
 * without internal rewrites. Cleanup / reconciliation methods
 * (clearNodeState, validatePipeTransports, cleanupStaleNodePipes,
 * cleanupExpiredData) become no-ops because the CRDT EntityRegistry +
 * AutoReclaimPolicy + FailureDetectorBridge handle state cleanup automatically.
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
    return this.clusterAdapter._started;
  }

  // ─── Pipe Transport Management ───────────────────────────────────────

  /**
   * Store pipe transport metadata.
   * Entity ID: `{sourceNodeId}:{targetNodeId}` in pipeScope.
   */
  async storePipeTransport(sourceNodeId, targetNodeId, transportData) {
    try {
      const scope = this.clusterAdapter.pipeScope;
      const entityId = `${sourceNodeId}:${targetNodeId}`;
      const metadata = {
        transportId: transportData.id,
        ip: transportData.ip,
        port: transportData.port,
        srtpParameters: transportData.srtpParameters || {},
        createdAt: new Date().toISOString(),
        sourceNode: sourceNodeId,
        targetNode: targetNodeId,
      };

      // If the entity already exists locally, update it; otherwise claim it.
      const existing = scope.getEntity(entityId);
      if (existing && existing.ownerNodeId === this.nodeId) {
        await this.clusterAdapter.registry.updateEntity(
          `pipes:${entityId}`,
          metadata
        );
      } else if (!existing) {
        await scope.claim(entityId, { metadata });
      }

      console.log(`[EntityMesh] Stored pipe transport: ${sourceNodeId} -> ${targetNodeId} (${transportData.id})`);
      return true;
    } catch (error) {
      console.error('[EntityMesh] Failed to store pipe transport:', error.message);
      return false;
    }
  }

  /**
   * Retrieve pipe transport metadata.
   * Returns the same shape as RedisMeshState.getPipeTransport().
   */
  async getPipeTransport(sourceNodeId, targetNodeId) {
    try {
      const entity = this.clusterAdapter.pipeScope.getEntity(
        `${sourceNodeId}:${targetNodeId}`
      );
      if (!entity || !entity.metadata || !entity.metadata.transportId) {
        return null;
      }
      const m = entity.metadata;
      return {
        id: m.transportId,
        ip: m.ip,
        port: typeof m.port === 'string' ? parseInt(m.port) : m.port,
        srtpParameters: m.srtpParameters || {},
        createdAt: m.createdAt,
        sourceNode: m.sourceNode,
        targetNode: m.targetNode,
      };
    } catch (error) {
      console.error('[EntityMesh] Failed to get pipe transport:', error.message);
      return null;
    }
  }

  /**
   * Get all pipe transports, optionally filtered to a source node.
   */
  async getAllPipeTransports(nodeId = null) {
    try {
      const registry = this.clusterAdapter.registry;
      const prefix = nodeId ? `pipes:${nodeId}:` : 'pipes:';
      const entities = registry.getEntitiesByPrefix(prefix);
      return entities
        .filter(e => e.metadata && e.metadata.transportId)
        .map(e => {
          const m = e.metadata;
          return {
            id: m.transportId,
            ip: m.ip,
            port: typeof m.port === 'string' ? parseInt(m.port) : m.port,
            srtpParameters: m.srtpParameters || {},
            createdAt: m.createdAt,
            sourceNode: m.sourceNode,
            targetNode: m.targetNode,
          };
        });
    } catch (error) {
      console.error('[EntityMesh] Failed to get all pipe transports:', error.message);
      return [];
    }
  }

  // ─── Pipe Producer Management ────────────────────────────────────────

  /**
   * Store pipe producer (keyed by originalProducerId:targetNode).
   * Matches RedisMeshState.storePipeProducer() shape.
   */
  async storePipeProducer(pipeProducerData) {
    try {
      const scope = this.clusterAdapter.producerScope;
      const entityId = `${pipeProducerData.originalProducerId}:${pipeProducerData.targetNode}`;
      const metadata = {
        pipeProducerId: pipeProducerData.pipeProducerId,
        originalProducerId: pipeProducerData.originalProducerId,
        sourceNode: pipeProducerData.sourceNode,
        targetNode: pipeProducerData.targetNode,
        transportId: pipeProducerData.transportId,
        kind: pipeProducerData.kind,
        roomId: pipeProducerData.roomId,
        participantId: pipeProducerData.participantId,
        createdAt: new Date().toISOString(),
      };

      await scope.claim(entityId, { metadata });
      console.log(`[EntityMesh] Stored pipe producer: ${pipeProducerData.originalProducerId} -> ${pipeProducerData.pipeProducerId} on ${pipeProducerData.targetNode}`);
      return true;
    } catch (error) {
      console.error('[EntityMesh] Failed to store pipe producer:', error.message);
      return false;
    }
  }

  /**
   * Get a pipe producer by originalProducerId and targetNode.
   */
  async getPipeProducer(originalProducerId, targetNode) {
    try {
      const entity = this.clusterAdapter.producerScope.getEntity(
        `${originalProducerId}:${targetNode}`
      );
      if (!entity || !entity.metadata || !entity.metadata.pipeProducerId) {
        return null;
      }
      return { ...entity.metadata };
    } catch (error) {
      console.error('[EntityMesh] Failed to get pipe producer:', error.message);
      return null;
    }
  }

  /**
   * Store pipe producer by arbitrary key (used by produce.js fan-out).
   * The key is used as the entity ID directly (after stripping the `producer:` prefix
   * that the caller uses for Redis keys, since producerScope already prefixes with
   * `pipeproducers:`).
   */
  async setPipeProducer(key, pipeProducerData) {
    try {
      const scope = this.clusterAdapter.producerScope;
      // The caller passes keys like "producer:sfu1:sfu2:abc123" — strip the leading
      // "producer:" so we don't double-prefix within the scope.
      const entityId = key.startsWith('producer:') ? key.slice('producer:'.length) : key;
      const metadata = {
        pipeProducerId: pipeProducerData.pipeProducerId,
        originalProducerId: pipeProducerData.originalProducerId,
        sourceNodeId: pipeProducerData.sourceNodeId,
        targetNodeId: pipeProducerData.targetNodeId,
        roomId: pipeProducerData.roomId,
        participantId: pipeProducerData.participantId,
        kind: pipeProducerData.kind,
        rtpParameters: pipeProducerData.rtpParameters,
        streamId: pipeProducerData.streamId,
        streamName: pipeProducerData.streamName,
        localTransportId: pipeProducerData.localTransportId,
        remoteTransportId: pipeProducerData.remoteTransportId,
        createdAt: new Date().toISOString(),
      };

      await scope.claim(entityId, { metadata });
      console.log(`[EntityMesh] Stored pipe producer: ${entityId}`);
      return true;
    } catch (error) {
      console.error('[EntityMesh] Failed to store pipe producer:', error.message);
      return false;
    }
  }

  /**
   * Remove a pipe producer entity.
   */
  async removePipeProducer(originalProducerId, targetNode) {
    try {
      await this.clusterAdapter.producerScope.release(
        `${originalProducerId}:${targetNode}`
      );
      console.log(`[EntityMesh] Removed pipe producer: ${originalProducerId}:${targetNode}`);
      return true;
    } catch (error) {
      console.error('[EntityMesh] Failed to remove pipe producer:', error.message);
      return false;
    }
  }

  /**
   * Get all pipe producers where the given node is the source.
   */
  async getPipeProducersBySource(sourceNodeId) {
    try {
      const registry = this.clusterAdapter.registry;
      const allProducers = registry.getEntitiesByPrefix('pipeproducers:');
      return allProducers
        .filter(e => e.metadata && (e.metadata.sourceNode === sourceNodeId || e.metadata.sourceNodeId === sourceNodeId))
        .map(e => ({
          ...e.metadata,
          // Strip scope prefix from entityId to give callers the raw key
          redisKey: e.entityId,
        }));
    } catch (error) {
      console.error('[EntityMesh] Failed to get pipe producers by source:', error.message);
      return [];
    }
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
  async clearNodeState() { /* no-op: auto-reclaim handles orphans */ }
  async validatePipeTransports(_nodeId, _validTransportIds) { return 0; }
  async cleanupStaleNodePipes(_nodeId) { return 0; }
  async cleanupExpiredData() { /* no-op: CRDT tombstones expire automatically */ }
}

module.exports = EntityRegistryMeshAdapter;
