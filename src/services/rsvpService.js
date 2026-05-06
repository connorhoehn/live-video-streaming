'use strict';

// RSVP state for scheduled sessions.
// Redis key layout:
//   rsvp:<sessionId>:<userId>   STRING  — JSON record
//   rsvp:<sessionId>            SET     — all userId who RSVPd

const STATUSES = new Set(['going', 'interested']);

class RsvpService {
  constructor({ redisMesh }) {
    this.redis = redisMesh;
  }

  get connected() { return !!(this.redis && this.redis.connected); }
  get client() { return this.redis.client; }

  _key(sessionId, userId) { return `rsvp:${sessionId}:${userId}`; }
  _indexKey(sessionId) { return `rsvp:${sessionId}`; }

  async upsert({ sessionId, userId, status }) {
    if (!this.connected) throw new Error('Redis not connected');
    if (!STATUSES.has(status)) throw new Error(`invalid status: ${status}; must be going|interested`);
    const now = new Date().toISOString();
    const existing = await this._get(sessionId, userId);
    const record = { userId: String(userId), status, createdAt: existing ? existing.createdAt : now, updatedAt: now };
    await this.client.set(this._key(sessionId, userId), JSON.stringify(record));
    await this.client.sAdd(this._indexKey(sessionId), String(userId));
    return record;
  }

  async remove(sessionId, userId) {
    if (!this.connected) return;
    await this.client.del(this._key(sessionId, userId));
    await this.client.sRem(this._indexKey(sessionId), String(userId));
  }

  async list(sessionId, limit = 50) {
    if (!this.connected) return [];
    const userIds = await this.client.sMembers(this._indexKey(sessionId));
    const records = await Promise.all(userIds.map(uid => this._get(sessionId, uid)));
    return records.filter(Boolean).slice(0, limit);
  }

  async _get(sessionId, userId) {
    const raw = await this.client.get(this._key(sessionId, userId));
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_) { return null; }
  }
}

module.exports = RsvpService;
