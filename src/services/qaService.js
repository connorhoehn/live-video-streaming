'use strict';

// Q&A state for session live Q&A.
// Redis key layout:
//   qa:<sessionId>:<qid>    HASH   — question metadata
//   qa:<sessionId>          SET    — all qids for session
//   qa:rl:<sessionId>:<uid> STRING — rate limit sentinel (EX 30s)

const crypto = require('crypto');

const STATUSES = new Set(['PENDING', 'ANSWERING', 'ANSWERED']);

function newQid() {
  return `q_${crypto.randomBytes(10).toString('base64url')}`;
}

class QAService {
  constructor({ redisMesh }) {
    this.redis = redisMesh;
  }

  get connected() { return !!(this.redis && this.redis.connected); }
  get client() { return this.redis.client; }

  async submit({ sessionId, userId, text }) {
    if (!this.connected) throw new Error('Redis not connected');
    if (!text || typeof text !== 'string') throw new Error('text required');
    if (text.length > 500) throw new Error('text exceeds 500 chars');

    // Rate limit: 1 question / 30s / user per session
    const rlKey = `qa:rl:${sessionId}:${userId}`;
    const existing = await this.client.get(rlKey);
    if (existing !== null && existing !== undefined) {
      throw new Error('rate limit exceeded (1 question per 30s)');
    }
    await this.client.set(rlKey, '1', { EX: 30 });

    const id = newQid();
    const createdAt = new Date().toISOString();
    const record = {
      id, sessionId, userId: String(userId),
      text,
      status: 'PENDING',
      createdAt,
      updatedAt: createdAt,
    };

    await this.client.hSet(`qa:${sessionId}:${id}`, record);
    await this.client.sAdd(`qa:${sessionId}`, id);
    return record;
  }

  async get(sessionId, qid) {
    if (!this.connected) return null;
    const raw = await this.client.hGetAll(`qa:${sessionId}:${qid}`);
    if (!raw || !raw.id) return null;
    return raw;
  }

  async updateStatus(sessionId, qid, status) {
    if (!this.connected) throw new Error('Redis not connected');
    if (!STATUSES.has(status)) throw new Error(`invalid status: ${status}`);
    const q = await this.get(sessionId, qid);
    if (!q) throw new Error('question not found');
    const updatedAt = new Date().toISOString();
    await this.client.hSet(`qa:${sessionId}:${qid}`, { status, updatedAt });
    return { ...q, status, updatedAt };
  }

  async list(sessionId, statusFilter) {
    if (!this.connected) return [];
    const ids = await this.client.sMembers(`qa:${sessionId}`);
    const questions = await Promise.all(ids.map(id => this.get(sessionId, id)));
    const valid = questions.filter(Boolean);
    if (statusFilter && STATUSES.has(statusFilter)) {
      return valid.filter(q => q.status === statusFilter);
    }
    return valid.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }
}

module.exports = QAService;
