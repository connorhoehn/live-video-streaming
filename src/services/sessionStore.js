'use strict';

// Redis-backed Sessions store.
// Key layout:
//   session:<id>              HASH — all session metadata
//   sessions:status:<S>       SET  — session IDs with that status
//   sessions:owner:<ownerId>  SET  — session IDs for a given owner
//   sessions:all              ZSET — all session IDs scored by createdAt (unix ms)
//   sessionkey:<key>          STRING -> sessionId (reverse lookup, 24h TTL)

const crypto = require('crypto');

const SESSION_TYPES = new Set(['BROADCAST', 'HANGOUT', 'SCHEDULED']);
const VISIBILITIES = new Set(['public', 'private', 'unlisted']);

// Allowed status transitions
const TRANSITIONS = {
  SCHEDULED: ['CREATING', 'CANCELLED'],
  CREATING: ['LIVE', 'CANCELLED'],
  LIVE: ['ENDING', 'ENDED'],
  ENDING: ['ENDED'],
  ENDED: [],
  CANCELLED: [],
};

function newId() {
  return `ses_${crypto.randomBytes(12).toString('base64url')}`;
}

function newStreamKey() {
  return `ssk_${crypto.randomBytes(18).toString('base64url')}`;
}

function normalize(data) {
  if (!data || !data.id) return null;
  return {
    id: data.id,
    sessionType: data.sessionType || 'BROADCAST',
    status: data.status || 'CREATING',
    ownerId: data.ownerId || '',
    title: data.title || '',
    description: data.description || '',
    coverImageUrl: data.coverImageUrl || '',
    tags: data.tags ? JSON.parse(data.tags) : [],
    category: data.category || null,
    visibility: data.visibility || 'private',
    scheduledFor: data.scheduledFor || null,
    scheduledEndsAt: data.scheduledEndsAt || null,
    requireApproval: data.requireApproval === 'true',
    captionsEnabled: data.captionsEnabled === 'true',
    moderationEnabled: data.moderationEnabled === 'true',
    claimedResources: data.claimedResources ? JSON.parse(data.claimedResources) : {},
    streamKey: data.streamKey || null,
    createdAt: data.createdAt || null,
    startedAt: data.startedAt || null,
    endedAt: data.endedAt || null,
  };
}

class SessionStore {
  constructor({ redisMesh }) {
    this.redis = redisMesh;
  }

  get connected() { return !!(this.redis && this.redis.connected); }
  get client() { return this.redis.client; }

  async create({ sessionType = 'BROADCAST', ownerId, title, description, coverImageUrl, tags, category, visibility, scheduledFor, scheduledEndsAt, requireApproval, captionsEnabled, moderationEnabled } = {}) {
    if (!this.connected) throw new Error('Redis not connected');
    if (!SESSION_TYPES.has(sessionType)) throw new Error(`invalid sessionType: ${sessionType}`);
    if (!ownerId) throw new Error('ownerId required');

    if (scheduledFor) {
      const t = new Date(scheduledFor);
      if (isNaN(t.getTime())) throw new Error('invalid scheduledFor date');
      const minLead = new Date(Date.now() + 15 * 60 * 1000);
      if (t < minLead) throw new Error('scheduledFor must be at least 15 minutes in the future');
    }

    const id = newId();
    const initialStatus = sessionType === 'SCHEDULED' ? 'SCHEDULED' : 'CREATING';
    const now = new Date().toISOString();

    const record = {
      id,
      sessionType,
      status: initialStatus,
      ownerId: String(ownerId),
      title: title || '',
      description: description || '',
      coverImageUrl: coverImageUrl || '',
      tags: JSON.stringify(Array.isArray(tags) ? tags : []),
      category: category || '',
      visibility: VISIBILITIES.has(visibility) ? visibility : 'private',
      scheduledFor: scheduledFor || '',
      scheduledEndsAt: scheduledEndsAt || '',
      requireApproval: requireApproval ? 'true' : 'false',
      captionsEnabled: captionsEnabled ? 'true' : 'false',
      moderationEnabled: moderationEnabled ? 'true' : 'false',
      claimedResources: JSON.stringify({}),
      streamKey: '',
      createdAt: now,
      startedAt: '',
      endedAt: '',
    };

    await this.client.hSet(`session:${id}`, record);
    await this.client.sAdd(`sessions:status:${initialStatus}`, id);
    await this.client.sAdd(`sessions:owner:${ownerId}`, id);
    await this.client.zAdd('sessions:all', { score: Date.now(), value: id });

    return normalize(record);
  }

  async get(id) {
    if (!this.connected) return null;
    const data = await this.client.hGetAll(`session:${id}`);
    return normalize(data);
  }

  async setStatus(id, newStatus) {
    if (!this.connected) throw new Error('Redis not connected');
    const session = await this.get(id);
    if (!session) throw new Error('session not found');
    const allowed = TRANSITIONS[session.status] || [];
    if (!allowed.includes(newStatus)) {
      throw new Error(`invalid transition ${session.status} -> ${newStatus}`);
    }
    await this.client.sRem(`sessions:status:${session.status}`, id);
    await this.client.sAdd(`sessions:status:${newStatus}`, id);
    const patch = { status: newStatus };
    if (newStatus === 'LIVE') patch.startedAt = new Date().toISOString();
    if (newStatus === 'ENDED' || newStatus === 'CANCELLED') patch.endedAt = new Date().toISOString();
    await this.client.hSet(`session:${id}`, patch);
    return this.get(id);
  }

  async setClaimedResources(id, resources) {
    if (!this.connected) throw new Error('Redis not connected');
    await this.client.hSet(`session:${id}`, { claimedResources: JSON.stringify(resources) });
  }

  // Issue a fresh short-lived stream key for this session (24h TTL). Replaces any previous key.
  async rotateStreamKey(id) {
    if (!this.connected) throw new Error('Redis not connected');
    const session = await this.get(id);
    if (!session) throw new Error('session not found');
    if (session.streamKey) {
      await this.client.del(`sessionkey:${session.streamKey}`);
    }
    const streamKey = newStreamKey();
    await this.client.hSet(`session:${id}`, { streamKey });
    await this.client.set(`sessionkey:${streamKey}`, id, { EX: 86400 });
    return streamKey;
  }

  async listByStatus(status) {
    if (!this.connected) return [];
    const ids = await this.client.sMembers(`sessions:status:${status}`);
    const sessions = await Promise.all(ids.map(id => this.get(id)));
    return sessions.filter(Boolean);
  }

  async listByOwner(ownerId) {
    if (!this.connected) return [];
    const ids = await this.client.sMembers(`sessions:owner:${ownerId}`);
    const sessions = await Promise.all(ids.map(id => this.get(id)));
    return sessions.filter(Boolean);
  }

  async delete(id) {
    if (!this.connected) return false;
    const session = await this.get(id);
    if (!session) return false;
    await this.client.del(`session:${id}`);
    await this.client.sRem(`sessions:status:${session.status}`, id);
    if (session.ownerId) await this.client.sRem(`sessions:owner:${session.ownerId}`, id);
    await this.client.zRem('sessions:all', id);
    if (session.streamKey) await this.client.del(`sessionkey:${session.streamKey}`);
    return true;
  }
}

module.exports = SessionStore;
