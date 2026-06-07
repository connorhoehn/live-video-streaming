/**
 * Redis-based Mesh State Manager
 *
 * Backs the cluster's shared-state surface in Redis:
 *   - node:<id>            — heartbeat / membership
 *   - stream:<room>:<pid>  — stream routing metadata
 *   - peer-load:<id>       — PeerLoadGossip (TD-20)
 *
 * The legacy mesh-pipe half (pipe:* keys + storePipeTransport / setPipeProducer
 * / getPipeProducersBySource / cleanupStaleNodePipes / …) was removed alongside
 * hub#1007. Cross-pod pipe state now lives entirely in MeshPipeManager and
 * dcore's EntityRegistry; nothing in the live data plane touches Redis pipe:*
 * keys anymore.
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
