'use strict';

// Pre-warmed resource pool for sessions.
// Redis key layout:
//   pool:available:<TYPE>   SET  — available resource IDs
//   pool:claimed:<id>       STRING — sessionId that claimed this resource (informational)

const RESOURCE_TYPES = ['CHANNEL', 'STAGE', 'ROOM'];

class PoolService {
  constructor({ redisMesh, creators = {} }) {
    this.redis = redisMesh;
    // creators: { CHANNEL: async () => string, STAGE: async () => string, ROOM: async () => string }
    this.creators = creators;
  }

  get connected() { return !!(this.redis && this.redis.connected); }
  get client() { return this.redis.client; }

  _poolKey(type) { return `pool:available:${type}`; }
  _claimKey(id) { return `pool:claimed:${id}`; }

  async claim(type, sessionId) {
    if (!RESOURCE_TYPES.includes(type)) throw new Error(`unknown resource type: ${type}`);
    if (!this.connected) throw new Error('Redis not connected');

    const id = await this.client.sPop(this._poolKey(type));
    if (id) {
      if (sessionId) await this.client.set(this._claimKey(id), String(sessionId));
      return id;
    }

    // Pool empty — create on demand
    if (this.creators[type]) {
      const newId = await this.creators[type]();
      if (sessionId) await this.client.set(this._claimKey(newId), String(sessionId));
      return newId;
    }

    throw new Error(`pool empty and no creator registered for ${type}`);
  }

  async release(type, id) {
    if (!this.connected) return;
    await this.client.del(this._claimKey(id));
    if (RESOURCE_TYPES.includes(type)) {
      await this.client.sAdd(this._poolKey(type), id);
    }
  }

  async depth(type) {
    if (!this.connected) return 0;
    return await this.client.sCard(this._poolKey(type));
  }

  // Bring pool depth up to `target` by calling `creator()` for each missing slot.
  // Returns the number of resources actually added.
  async replenish(type, target, creator) {
    if (!this.connected) return 0;
    const current = await this.depth(type);
    const needed = Math.max(0, target - current);
    let added = 0;
    for (let i = 0; i < needed; i++) {
      try {
        const id = await creator();
        await this.client.sAdd(this._poolKey(type), id);
        added++;
      } catch (err) {
        // Stop on first failure; partial replenishment is acceptable
        break;
      }
    }
    return added;
  }

  async allDepths() {
    const out = {};
    for (const type of RESOURCE_TYPES) {
      out[type] = await this.depth(type).catch(() => 0);
    }
    return out;
  }
}

module.exports = PoolService;
