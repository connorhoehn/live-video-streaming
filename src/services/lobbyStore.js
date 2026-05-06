'use strict';

// Lobby state for pending join requests on sessions with requireApproval=true.
// Redis key layout:
//   lobby:<sessionId>:<userId>   STRING — JSON request record, 15min TTL
//   lobby:index:<sessionId>      SET    — user IDs with active requests

class LobbyStore {
  constructor({ redisMesh }) {
    this.redis = redisMesh;
  }

  get connected() { return !!(this.redis && this.redis.connected); }
  get client() { return this.redis.client; }

  _key(sessionId, userId) { return `lobby:${sessionId}:${userId}`; }
  _indexKey(sessionId) { return `lobby:index:${sessionId}`; }

  async addRequest({ sessionId, userId, displayName, participantId }) {
    if (!this.connected) throw new Error('Redis not connected');
    const requestedAt = new Date().toISOString();
    const record = { userId: String(userId), displayName: displayName || String(userId), requestedAt, status: 'pending', participantId: participantId || '' };
    await this.client.set(this._key(sessionId, userId), JSON.stringify(record), { EX: 900 });
    await this.client.sAdd(this._indexKey(sessionId), String(userId));
    return record;
  }

  async getRequest(sessionId, userId) {
    if (!this.connected) return null;
    const raw = await this.client.get(this._key(sessionId, userId));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_) { return null; }
  }

  async updateStatus(sessionId, userId, status) {
    if (!this.connected) throw new Error('Redis not connected');
    const req = await this.getRequest(sessionId, userId);
    if (!req) throw new Error('lobby request not found');
    const updated = { ...req, status };
    await this.client.set(this._key(sessionId, userId), JSON.stringify(updated), { EX: 900 });
    return updated;
  }

  async listRequests(sessionId) {
    if (!this.connected) return [];
    const userIds = await this.client.sMembers(this._indexKey(sessionId));
    const reqs = await Promise.all(userIds.map(uid => this.getRequest(sessionId, uid)));
    return reqs.filter(Boolean);
  }

  async removeRequest(sessionId, userId) {
    if (!this.connected) return;
    await this.client.del(this._key(sessionId, userId));
    await this.client.sRem(this._indexKey(sessionId), String(userId));
  }
}

module.exports = LobbyStore;
