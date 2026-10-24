/**
 * Redis-based Mesh State Manager
 *
 * Backs the cluster's shared-state surface in Redis:
 *   - node:<id>            — heartbeat / membership (HASH)
 *   - stream:<room>:<pid>  — stream routing metadata (HASH)
 *   - peer-load:<id>       — PeerLoadGossip (TD-20)
 *
 * Per-source / per-arn indexes (E1 punch list, hub#1368) replace the
 * O(N) `KEYS` scans that previously fanned out every read:
 *   - streams-by-room:<roomId>  — SET of `stream:<roomId>:<pid>` keys
 *   - streams-index             — SET of every stream key (used when no room filter is supplied)
 *   - active-nodes              — SET of every node:<id> key currently registered
 *
 * Write paths *always* populate the indexes alongside the existing key writes
 * so the data is in place during the rolling restart. Read paths gate on
 * `RMS_USE_INDEXES=true` and fall back to the legacy KEYS scan when the flag
 * is off OR the index is unexpectedly empty (so an old-code pod that wrote a
 * key without populating the new index is still visible).
 *
 * The legacy mesh-pipe half (pipe:* keys + storePipeTransport / setPipeProducer
 * / getPipeProducersBySource / cleanupStaleNodePipes / …) was removed alongside
 * hub#1007. Cross-pod pipe state now lives entirely in MeshPipeManager and
 * dcore's EntityRegistry; nothing in the live data plane touches Redis pipe:*
 * keys anymore.
 */

const { createClient } = require('redis');
const log = require('../log').child({ subsystem: 'redis-mesh' });

// Index key namespaces. Exported on the class for tests / callers.
const STREAMS_BY_ROOM_PREFIX = 'streams-by-room:';
const STREAMS_INDEX_KEY = 'streams-index';
const ACTIVE_NODES_KEY = 'active-nodes';

function indexReadsEnabled() {
  const v = process.env.RMS_USE_INDEXES;
  return typeof v === 'string' && /^(1|true|yes|on)$/i.test(v);
}

class RedisMeshState {
  constructor(options = {}) {
    this.nodeId = options.nodeId;
    this.redisUrl = options.redisUrl || 'redis://localhost:6377';
    this.client = null;
    this.connected = false;
  }

  async connect() {
    try {
      this.client = this._createClient();
      await this.client.connect();
      this.connected = true;
      log.info({ nodeId: this.nodeId }, 'mesh state manager connected');
    } catch (error) {
      log.warn({ err: error?.message || String(error) }, 'initial connect failed, will retry');
      this.connected = false;
      this._retryConnect();
    }
  }

  /**
   * One client shape for the initial connect and the retry loop.
   *
   * The socket reconnects on its own after a mid-life drop (a Redis restart,
   * a dev port-forward that came back) with a capped backoff. It used to be
   * `reconnectStrategy: false`, which closes the client for good on the first
   * socket error: every later call then failed with "The client is closed"
   * until the whole SFU process was restarted, and `_retryConnect` never ran
   * because it only covers a failed INITIAL connect.
   *
   * node-redis also applies the strategy to the first connect, so a backoff
   * there made `connect()` retry forever and never reject when Redis was down:
   * `_retryConnect` never ran and startup (and the pub/sub test) hung. Until
   * the client has been ready once, the strategy gives up, `connect()`
   * rejects, and `_retryConnect` owns the initial retries.
   */
  _createClient() {
    let everReady = false;
    const c = createClient({
      url: this.redisUrl,
      socket: {
        connectTimeout: 3000,
        reconnectStrategy: (retries, cause) => everReady
          ? Math.min(250 * 2 ** Math.min(retries, 5), 5000)
          : (cause instanceof Error ? cause : new Error('Redis initial connect failed'))
      }
    });
    c.on('ready', () => { everReady = true; });
    c.on('error', (err) => {
      if (this.connected) log.warn({ err: err?.message || String(err) }, 'redis socket error — reconnecting');
      this.connected = false;
    });
    c.on('ready', () => {
      if (!this.connected && this.client === c) log.info({ nodeId: this.nodeId }, 'mesh state manager reconnected');
      this.connected = true;
    });
    return c;
  }

  _retryConnect() {
    let attempts = 0;
    const timer = setInterval(async () => {
      attempts++;
      if (attempts > 30) { clearInterval(timer); log.error('gave up reconnecting to Redis'); return; }
      try {
        const c = this._createClient();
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

      // Populate the per-room + global stream indexes so future reads can
      // skip the KEYS scan. Writes happen unconditionally — read paths gate
      // on RMS_USE_INDEXES — so rolling restarts are safe.
      try {
        await this.client.sAdd(`${STREAMS_BY_ROOM_PREFIX}${streamData.roomId}`, key);
        await this.client.sAdd(STREAMS_INDEX_KEY, key);
      } catch (idxErr) {
        log.warn({ err: idxErr.message, key }, 'failed to update stream indexes');
      }

      log.info({ streamId: streamData.streamId, sourceNode: streamData.sourceNode }, 'registered stream');
      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to register stream');
      return false;
    }
  }

  /**
   * Remove a stream entry and prune the matching index entries. Callers that
   * unregister streams should prefer this over a raw `client.del` so the
   * indexes don't accumulate dangling members.
   */
  async unregisterStream(roomId, participantId) {
    if (!this.connected) return false;
    try {
      const key = `stream:${roomId}:${participantId}`;
      await this.client.del(key);
      try {
        await this.client.sRem(`${STREAMS_BY_ROOM_PREFIX}${roomId}`, key);
        await this.client.sRem(STREAMS_INDEX_KEY, key);
      } catch (idxErr) {
        log.warn({ err: idxErr.message, key }, 'failed to prune stream indexes');
      }
      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to unregister stream');
      return false;
    }
  }

  async getActiveStreams(roomId = null) {
    if (!this.connected) return [];

    try {
      let keys = null;

      // Index-driven read path. Only consulted when the flag is on AND the
      // index returns a non-empty result — otherwise fall through to the
      // legacy KEYS scan so we survive mixed-version pod fleets where an old
      // pod may have written a `stream:*` key without touching the index.
      if (indexReadsEnabled()) {
        try {
          const indexKey = roomId ? `${STREAMS_BY_ROOM_PREFIX}${roomId}` : STREAMS_INDEX_KEY;
          const members = await this.client.sMembers(indexKey);
          if (members && members.length > 0) {
            keys = members;
          }
        } catch (idxErr) {
          log.warn({ err: idxErr.message, roomId }, 'index read failed, falling back to KEYS scan');
        }
      }

      if (!keys) {
        const pattern = roomId ? `stream:${roomId}:*` : 'stream:*';
        keys = await this.client.keys(pattern);
      }

      const streams = [];
      const staleIndexEntries = [];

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
        } else if (indexReadsEnabled()) {
          // Index pointed at a key that has no payload — prune it so we don't
          // keep paying the HGETALL miss every tick.
          staleIndexEntries.push(key);
        }
      }

      if (staleIndexEntries.length > 0) {
        try {
          await this.client.sRem(STREAMS_INDEX_KEY, staleIndexEntries);
          if (roomId) {
            await this.client.sRem(`${STREAMS_BY_ROOM_PREFIX}${roomId}`, staleIndexEntries);
          }
        } catch (idxErr) {
          log.warn({ err: idxErr.message }, 'failed to prune stale stream-index entries');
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
      const key = `node:${this.nodeId}`;
      await this.client.hSet(key, {
        id: nodeData.id,
        host: nodeData.host,
        port: nodeData.port.toString(),
        status: 'active',
        lastSeen: new Date().toISOString(),
        rooms: nodeData.rooms?.toString() || '0',
        participants: nodeData.participants?.toString() || '0'
      });

      // Populate the active-nodes index alongside the per-node HASH so
      // getActiveNodes() / cleanupExpiredData() can skip the KEYS scan.
      try {
        await this.client.sAdd(ACTIVE_NODES_KEY, key);
      } catch (idxErr) {
        log.warn({ err: idxErr.message, key }, 'failed to update active-nodes index');
      }

      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to update node status');
      return false;
    }
  }

  /**
   * Remove this node from the membership set and clear its HASH. Use on
   * graceful shutdown. Cleanup of expired peers is handled by
   * `cleanupExpiredData`.
   */
  async removeNodeStatus(nodeId = this.nodeId) {
    if (!this.connected) return false;
    try {
      const key = `node:${nodeId}`;
      await this.client.del(key);
      try {
        await this.client.sRem(ACTIVE_NODES_KEY, key);
      } catch (idxErr) {
        log.warn({ err: idxErr.message, key }, 'failed to prune active-nodes index');
      }
      return true;
    } catch (error) {
      log.error({ err: error.message }, 'failed to remove node status');
      return false;
    }
  }

  async getActiveNodes() {
    if (!this.connected) return [];

    try {
      let keys = null;

      if (indexReadsEnabled()) {
        try {
          const members = await this.client.sMembers(ACTIVE_NODES_KEY);
          if (members && members.length > 0) keys = members;
        } catch (idxErr) {
          log.warn({ err: idxErr.message }, 'active-nodes index read failed, falling back to KEYS scan');
        }
      }

      if (!keys) {
        keys = await this.client.keys('node:*');
      }

      const nodes = [];
      const staleIndexEntries = [];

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
        } else if (indexReadsEnabled() && (!data || !data.id)) {
          // Index referenced a key that no longer exists — prune it inline.
          staleIndexEntries.push(key);
        }
      }

      if (staleIndexEntries.length > 0) {
        try {
          await this.client.sRem(ACTIVE_NODES_KEY, staleIndexEntries);
        } catch (idxErr) {
          log.warn({ err: idxErr.message }, 'failed to prune stale active-nodes index entries');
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
      let nodeKeys = null;

      // Prefer the index — this is the hot path that ran every tick.
      if (indexReadsEnabled()) {
        try {
          const members = await this.client.sMembers(ACTIVE_NODES_KEY);
          if (members && members.length > 0) nodeKeys = members;
        } catch (idxErr) {
          log.warn({ err: idxErr.message }, 'cleanup index read failed, falling back to KEYS scan');
        }
      }

      if (!nodeKeys) {
        nodeKeys = await this.client.keys('node:*');
      }

      const cutoff = new Date(Date.now() - 60000);

      for (const key of nodeKeys) {
        const data = await this.client.hGetAll(key);
        if (!data || !data.lastSeen) {
          // Key vanished between sMembers/keys and HGETALL — drop the stale
          // index pointer so we don't pay the lookup next tick.
          try { await this.client.sRem(ACTIVE_NODES_KEY, key); } catch { /* best effort */ }
          continue;
        }
        const lastSeen = new Date(data.lastSeen);
        if (lastSeen < cutoff) {
          await this.client.del(key);
          try { await this.client.sRem(ACTIVE_NODES_KEY, key); } catch { /* best effort */ }
          log.info({ key }, 'cleaned up expired node');
        }
      }
    } catch (error) {
      log.error({ err: error.message }, 'failed to cleanup expired data');
    }
  }
}

RedisMeshState.STREAMS_BY_ROOM_PREFIX = STREAMS_BY_ROOM_PREFIX;
RedisMeshState.STREAMS_INDEX_KEY = STREAMS_INDEX_KEY;
RedisMeshState.ACTIVE_NODES_KEY = ACTIVE_NODES_KEY;

module.exports = RedisMeshState;
