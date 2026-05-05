/**
 * Redis-based Mesh State Manager
 * Coordinates pipe transport connections and stream routing across SFU nodes
 */

const { createClient } = require('redis');
const log = require('../log').child({ subsystem: 'redis-mesh' });

class RedisMeshState {
  constructor(options = {}) {
    this.nodeId = options.nodeId;
    this.redisUrl = options.redisUrl || 'redis://localhost:6377';
    this.client = null;
    this.connected = false;
  }

  async connect() {
    try {
      this.client = createClient({
        url: this.redisUrl,
        socket: {
          connectTimeout: 3000,
          reconnectStrategy: false
        }
      });

      this.client.on('error', () => {});

      await this.client.connect();
      this.connected = true;
      log.info({ nodeId: this.nodeId }, 'mesh state manager connected');
    } catch (error) {
      log.warn({ err: error?.message || String(error) }, 'initial connect failed, will retry');
      this.connected = false;
      this._retryConnect();
    }
  }

  _retryConnect() {
    let attempts = 0;
    const timer = setInterval(async () => {
      attempts++;
      if (attempts > 30) { clearInterval(timer); log.error('gave up reconnecting to Redis'); return; }
      try {
        const c = createClient({
          url: this.redisUrl,
          socket: { connectTimeout: 3000, reconnectStrategy: false }
        });
        c.on('error', () => {});
        await c.connect();
        this.client = c;
        this.connected = true;
        log.info({ nodeId: this.nodeId, attempts }, 'mesh state manager connected (retry)');
        clearInterval(timer);
      } catch (e) {
        const msg = e?.message || (e?.errors ? e.errors.map(x => x.message).join('; ') : String(e));
        log.warn({ attempt: attempts, err: msg, code: e?.code }, 'Redis retry failed');
      }
    }, 2000);
  }

  async disconnect() {
    if (this.client) {
      await this.client.disconnect();
      this.connected = false;
      log.info('disconnected from Redis');
    }
  }

  /**
   * Return a fresh subscriber connection cloned from the main client.
   * The Redis protocol forbids issuing commands on a connection that is in
   * SUBSCRIBE mode, so PubSub work needs its own connection.
   *
   * The duplicate inherits this client's options but is its own connection;
   * the caller is responsible for calling .connect() on it before use and
   * .quit()/.disconnect() when done.
   *
   * Throws if this manager has not yet been connected.
   */
  duplicateForPubSub() {
    if (!this.client || !this.connected) {
      throw new Error('redis-mesh-state: not connected; cannot duplicate for pubsub');
    }
    return this.client.duplicate();
  }

  // Pipe Transport Management
  async storePipeTransport(sourceNodeId, targetNodeId, transportData) {
    if (!this.connected) return false;
    
    try {
      const key = `pipe:${sourceNodeId}:${targetNodeId}`;
      await this.client.hSet(key, {
        transportId: transportData.id,
        ip: transportData.ip,
        port: transportData.port.toString(),
        srtpParameters: JSON.stringify(transportData.srtpParameters || {}),
        createdAt: new Date().toISOString(),
        sourceNode: sourceNodeId,
        targetNode: targetNodeId
      });
      
      log.info({ sourceNodeId, targetNodeId, transportId: transportData.id }, 'stored pipe transport');
      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to store pipe transport');
      return false;
    }
  }

  async getPipeTransport(sourceNodeId, targetNodeId) {
    if (!this.connected) return null;
    
    try {
      const key = `pipe:${sourceNodeId}:${targetNodeId}`;
      const data = await this.client.hGetAll(key);
      
      if (!data || !data.transportId) {
        return null;
      }

      return {
        id: data.transportId,
        ip: data.ip,
        port: parseInt(data.port),
        srtpParameters: JSON.parse(data.srtpParameters || '{}'),
        createdAt: data.createdAt,
        sourceNode: data.sourceNode,
        targetNode: data.targetNode
      };
    } catch (error) {
      log.error({ err: error.message }, 'failed to get pipe transport');
      return null;
    }
  }

  async getAllPipeTransports(nodeId = null) {
    if (!this.connected) return [];
    
    try {
      const pattern = nodeId ? `pipe:${nodeId}:*` : 'pipe:*';
      const keys = await this.client.keys(pattern);
      const transports = [];
      
      for (const key of keys) {
        const data = await this.client.hGetAll(key);
        if (data && data.transportId) {
          transports.push({
            id: data.transportId,
            ip: data.ip,
            port: parseInt(data.port),
            srtpParameters: JSON.parse(data.srtpParameters || '{}'),
            createdAt: data.createdAt,
            sourceNode: data.sourceNode,
            targetNode: data.targetNode
          });
        }
      }
      
      return transports;
    } catch (error) {
      log.error({ err: error.message }, 'failed to get all pipe transports');
      return [];
    }
  }

  // Pipe Producer Management
  async storePipeProducer(pipeProducerData) {
    if (!this.connected) return false;
    
    try {
      const key = `producer:${pipeProducerData.originalProducerId}:${pipeProducerData.targetNode}`;
      await this.client.hSet(key, {
        pipeProducerId: pipeProducerData.pipeProducerId,
        originalProducerId: pipeProducerData.originalProducerId,
        sourceNode: pipeProducerData.sourceNode,
        targetNode: pipeProducerData.targetNode,
        transportId: pipeProducerData.transportId,
        kind: pipeProducerData.kind,
        roomId: pipeProducerData.roomId,
        participantId: pipeProducerData.participantId,
        createdAt: new Date().toISOString()
      });
      
      log.info({ originalProducerId: pipeProducerData.originalProducerId, pipeProducerId: pipeProducerData.pipeProducerId, targetNode: pipeProducerData.targetNode }, 'stored pipe producer');
      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to store pipe producer');
      return false;
    }
  }

  async getPipeProducer(originalProducerId, targetNode) {
    if (!this.connected) return null;
    
    try {
      const key = `producer:${originalProducerId}:${targetNode}`;
      const data = await this.client.hGetAll(key);
      
      if (!data || !data.pipeProducerId) {
        return null;
      }

      return {
        pipeProducerId: data.pipeProducerId,
        originalProducerId: data.originalProducerId,
        sourceNode: data.sourceNode,
        targetNode: data.targetNode,
        transportId: data.transportId,
        kind: data.kind,
        roomId: data.roomId,
        participantId: data.participantId,
        createdAt: data.createdAt
      };
    } catch (error) {
      log.error({ err: error.message }, 'failed to get pipe producer');
      return null;
    }
  }

  async setPipeProducer(key, pipeProducerData) {
    if (!this.connected) return false;
    
    try {
      await this.client.hSet(key, {
        pipeProducerId: pipeProducerData.pipeProducerId,
        originalProducerId: pipeProducerData.originalProducerId,
        sourceNodeId: pipeProducerData.sourceNodeId,
        targetNodeId: pipeProducerData.targetNodeId,
        roomId: pipeProducerData.roomId,
        participantId: pipeProducerData.participantId,
        kind: pipeProducerData.kind,
        rtpParameters: JSON.stringify(pipeProducerData.rtpParameters),
        streamId: pipeProducerData.streamId,
        streamName: pipeProducerData.streamName,
        localTransportId: pipeProducerData.localTransportId,
        remoteTransportId: pipeProducerData.remoteTransportId,
        createdAt: new Date().toISOString()
      });
      
      log.info({ key }, 'stored pipe producer');
      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to store pipe producer');
      return false;
    }
  }

  // Stream Routing
  async registerStream(streamData) {
    if (!this.connected) return false;
    
    try {
      const key = `stream:${streamData.roomId}:${streamData.participantId}`;
      await this.client.hSet(key, {
        streamId: streamData.streamId,
        participantId: streamData.participantId,
        roomId: streamData.roomId,
        sourceNode: streamData.sourceNode,
        hasAudio: streamData.hasAudio.toString(),
        hasVideo: streamData.hasVideo.toString(),
        audioProducerId: streamData.audioProducerId || '',
        videoProducerId: streamData.videoProducerId || '',
        createdAt: new Date().toISOString()
      });
      
      log.info({ streamId: streamData.streamId, sourceNode: streamData.sourceNode }, 'registered stream');
      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to register stream');
      return false;
    }
  }

  async getActiveStreams(roomId = null) {
    if (!this.connected) return [];
    
    try {
      const pattern = roomId ? `stream:${roomId}:*` : 'stream:*';
      const keys = await this.client.keys(pattern);
      const streams = [];
      
      for (const key of keys) {
        const data = await this.client.hGetAll(key);
        if (data && data.streamId) {
          streams.push({
            streamId: data.streamId,
            participantId: data.participantId,
            roomId: data.roomId,
            sourceNode: data.sourceNode,
            hasAudio: data.hasAudio === 'true',
            hasVideo: data.hasVideo === 'true',
            audioProducerId: data.audioProducerId || null,
            videoProducerId: data.videoProducerId || null,
            createdAt: data.createdAt
          });
        }
      }
      
      return streams;
    } catch (error) {
      log.error({ err: error.message }, 'failed to get active streams');
      return [];
    }
  }

  // Node Status Management
  async updateNodeStatus(nodeData) {
    if (!this.connected) return false;
    
    try {
      await this.client.hSet(`node:${this.nodeId}`, {
        id: nodeData.id,
        host: nodeData.host,
        port: nodeData.port.toString(),
        status: 'active',
        lastSeen: new Date().toISOString(),
        rooms: nodeData.rooms?.toString() || '0',
        participants: nodeData.participants?.toString() || '0'
      });
      
      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to update node status');
      return false;
    }
  }

  async getActiveNodes() {
    if (!this.connected) return [];
    
    try {
      const keys = await this.client.keys('node:*');
      const nodes = [];
      
      for (const key of keys) {
        const data = await this.client.hGetAll(key);
        if (data && data.id && data.status === 'active') {
          // Consider node active if seen within last 30 seconds
          const lastSeen = new Date(data.lastSeen);
          const now = new Date();
          if (now - lastSeen < 30000) {
            nodes.push({
              id: data.id,
              host: data.host,
              port: parseInt(data.port),
              status: data.status,
              lastSeen: data.lastSeen,
              rooms: parseInt(data.rooms || '0'),
              participants: parseInt(data.participants || '0')
            });
          }
        }
      }
      
      return nodes;
    } catch (error) {
      log.error({ err: error.message }, 'failed to get active nodes');
      return [];
    }
  }

  /**
   * Clear old pipe transport state for this node on startup
   */
  async clearNodeState() {
    if (!this.connected) {
      throw new Error('Redis client not connected');
    }

    try {
      // Clear outbound pipe transport keys for this node only.
      // Do NOT delete reverse keys (pipe:*:nodeId) — those belong to other nodes
      // and deleting them would break their pipe references.
      const keys = await this.client.keys(`pipe:${this.nodeId}:*`);

      if (keys.length > 0) {
        await this.client.del(keys);
        log.info({ count: keys.length, nodeId: this.nodeId }, 'cleared old outbound pipe transport keys');
      }

      // Clear old producer state where this node is the source
      const producerKeys = await this.client.keys(`producer:*:${this.nodeId}`);
      if (producerKeys.length > 0) {
        await this.client.del(producerKeys);
        log.info({ count: producerKeys.length, nodeId: this.nodeId }, 'cleared old producer keys targeting node');
      }

    } catch (error) {
      log.error({ err: error.message }, 'failed to clear node state');
      throw error;
    }
  }

  /**
   * Validate pipe transports for a node against its actual in-memory transport IDs.
   * Removes any Redis pipe entries where this node is the source but the transportId
   * no longer exists in the node's live transport map (e.g. after a restart).
   *
   * @param {string} nodeId - The node whose outbound pipes to validate
   * @param {string[]} validTransportIds - Array of transport IDs that actually exist in memory
   * @returns {number} Count of stale entries removed
   */
  async validatePipeTransports(nodeId, validTransportIds) {
    if (!this.connected) return 0;

    try {
      const keys = await this.client.keys(`pipe:${nodeId}:*`);
      if (keys.length === 0) return 0;

      const validSet = new Set(validTransportIds);
      let removedCount = 0;

      for (const key of keys) {
        const data = await this.client.hGetAll(key);
        if (data && data.transportId && !validSet.has(data.transportId)) {
          await this.client.del(key);
          removedCount++;
          log.info({ key, transportId: data.transportId, nodeId }, 'removed stale pipe transport key');
        }
      }

      if (removedCount > 0) {
        log.info({ removedCount, nodeId }, 'validatePipeTransports cleaned stale entries');
      }

      return removedCount;
    } catch (error) {
      log.error({ err: error.message }, 'failed to validate pipe transports');
      return 0;
    }
  }

  /**
   * Clean up all pipe keys involving a remote node that has restarted.
   * Deletes keys where the stale node appears as source or target AND the
   * other side of the pair is this node (the local node calling this method).
   *
   * @param {string} nodeId - The remote node that restarted
   * @returns {number} Count of cleaned entries
   */
  async cleanupStaleNodePipes(nodeId) {
    if (!this.connected) return 0;

    try {
      let removedCount = 0;

      // Keys where the restarted node is the source and this node is the target
      const outboundKeys = await this.client.keys(`pipe:${nodeId}:${this.nodeId}`);
      // Keys where this node is the source and the restarted node is the target
      const inboundKeys = await this.client.keys(`pipe:${this.nodeId}:${nodeId}`);

      const keysToDelete = [...outboundKeys, ...inboundKeys];

      if (keysToDelete.length > 0) {
        await this.client.del(keysToDelete);
        removedCount = keysToDelete.length;
        log.info({ removedCount, nodeId }, 'cleanupStaleNodePipes removed pipe keys');
      }

      return removedCount;
    } catch (error) {
      log.error({ err: error.message }, 'failed to cleanup stale node pipes');
      return 0;
    }
  }

  /**
   * Remove a pipe producer entry from Redis.
   * Key format mirrors storePipeProducer: producer:{originalProducerId}:{targetNode}
   */
  async removePipeProducer(originalProducerId, targetNode) {
    if (!this.connected) return false;

    try {
      const key = `producer:${originalProducerId}:${targetNode}`;
      const deleted = await this.client.del(key);
      if (deleted) {
        log.info({ key }, 'removed pipe producer key');
      }
      return deleted > 0;
    } catch (error) {
      log.error({ err: error.message }, 'failed to remove pipe producer');
      return false;
    }
  }

  /**
   * Get all pipe producers where the given node is the source.
   * Scans all producer:* keys and filters by the sourceNode field.
   */
  async getPipeProducersBySource(sourceNodeId) {
    if (!this.connected) return [];

    try {
      const keys = await this.client.keys('producer:*');
      const results = [];

      for (const key of keys) {
        const data = await this.client.hGetAll(key);
        if (data && data.sourceNode === sourceNodeId) {
          results.push({
            pipeProducerId: data.pipeProducerId,
            originalProducerId: data.originalProducerId,
            sourceNode: data.sourceNode,
            targetNode: data.targetNode,
            transportId: data.transportId,
            kind: data.kind,
            roomId: data.roomId,
            participantId: data.participantId,
            createdAt: data.createdAt,
            redisKey: key
          });
        }
      }

      return results;
    } catch (error) {
      log.error({ err: error.message }, 'failed to get pipe producers by source');
      return [];
    }
  }

  // Cleanup methods
  async cleanupExpiredData() {
    if (!this.connected) return;
    
    try {
      // Remove nodes not seen in last 60 seconds
      const nodeKeys = await this.client.keys('node:*');
      const cutoff = new Date(Date.now() - 60000);
      
      for (const key of nodeKeys) {
        const data = await this.client.hGetAll(key);
        if (data && data.lastSeen) {
          const lastSeen = new Date(data.lastSeen);
          if (lastSeen < cutoff) {
            await this.client.del(key);
            log.info({ key }, 'cleaned up expired node');
          }
        }
      }
    } catch (error) {
      log.error({ err: error.message }, 'failed to cleanup expired data');
    }
  }
}

module.exports = RedisMeshState;
