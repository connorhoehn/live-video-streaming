'use strict';

// Poll state for session polls.
// Redis key layout:
//   poll:<pollId>          HASH   — poll metadata + tally after close
//   polls:<sessionId>      SET    — all pollIds for session
//   poll:<pollId>:votes    HASH   — userId -> optionId (immutable per user)

const crypto = require('crypto');

function newPollId() {
  return `poll_${crypto.randomBytes(10).toString('base64url')}`;
}

class PollService {
  constructor({ redisMesh }) {
    this.redis = redisMesh;
    // pollId -> timeoutHandle for auto-close
    this._timers = new Map();
  }

  get connected() { return !!(this.redis && this.redis.connected); }
  get client() { return this.redis.client; }

  async create({ sessionId, question, options, durationSec }) {
    if (!this.connected) throw new Error('Redis not connected');
    if (!question || typeof question !== 'string') throw new Error('question required');
    if (!Array.isArray(options) || options.length < 2 || options.length > 6) {
      throw new Error('options must be an array of 2–6 items');
    }

    const id = newPollId();
    const createdAt = new Date().toISOString();
    const record = {
      id, sessionId,
      question,
      options: JSON.stringify(options.map((text, idx) => ({ id: String(idx), text }))),
      status: 'active',
      durationSec: durationSec ? String(durationSec) : '',
      createdAt,
      closedAt: '',
      tally: '',
    };

    await this.client.hSet(`poll:${id}`, record);
    await this.client.sAdd(`polls:${sessionId}`, id);

    if (durationSec && Number(durationSec) > 0) {
      const handle = setTimeout(() => this._autoClose(id), Number(durationSec) * 1000);
      if (handle.unref) handle.unref();
      this._timers.set(id, handle);
    }

    return this._normalize(record);
  }

  async vote({ pollId, userId, optionId }) {
    if (!this.connected) throw new Error('Redis not connected');
    const poll = await this.get(pollId);
    if (!poll) throw new Error('poll not found');
    if (poll.status !== 'active') throw new Error('poll is not active');

    const validIds = new Set(poll.options.map(o => o.id));
    if (!validIds.has(optionId)) throw new Error(`invalid optionId: ${optionId}`);

    const votesKey = `poll:${pollId}:votes`;
    const existing = await this.client.hGet(votesKey, userId);
    if (existing !== null && existing !== undefined) throw new Error('already voted');

    await this.client.hSet(votesKey, { [userId]: optionId });
    return { ok: true, pollId, userId, optionId };
  }

  async close(pollId) {
    if (!this.connected) throw new Error('Redis not connected');
    const poll = await this.get(pollId);
    if (!poll) throw new Error('poll not found');
    if (poll.status !== 'active') throw new Error('poll already closed');

    const tally = await this._tally(pollId, poll.options);
    const closedAt = new Date().toISOString();

    await this.client.hSet(`poll:${pollId}`, {
      status: 'closed',
      closedAt,
      tally: JSON.stringify(tally),
    });

    if (this._timers.has(pollId)) {
      clearTimeout(this._timers.get(pollId));
      this._timers.delete(pollId);
    }

    return { ...poll, status: 'closed', closedAt, tally };
  }

  async get(pollId) {
    if (!this.connected) return null;
    const raw = await this.client.hGetAll(`poll:${pollId}`);
    if (!raw || !raw.id) return null;
    return this._normalize(raw);
  }

  async listBySession(sessionId) {
    if (!this.connected) return [];
    const ids = await this.client.sMembers(`polls:${sessionId}`);
    const polls = await Promise.all(ids.map(id => this.get(id)));
    return polls.filter(Boolean).sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
  }

  async _tally(pollId, options) {
    const votes = await this.client.hGetAll(`poll:${pollId}:votes`);
    const counts = {};
    options.forEach(o => { counts[o.id] = 0; });
    Object.values(votes || {}).forEach(optId => {
      if (optId in counts) counts[optId]++;
    });
    return options.map(o => ({ ...o, votes: counts[o.id] || 0 }));
  }

  async _autoClose(pollId) {
    this._timers.delete(pollId);
    try { await this.close(pollId); } catch (_) { /* already closed */ }
  }

  _normalize(raw) {
    return {
      id: raw.id,
      sessionId: raw.sessionId,
      question: raw.question,
      options: raw.options ? JSON.parse(raw.options) : [],
      status: raw.status || 'active',
      durationSec: raw.durationSec ? Number(raw.durationSec) : null,
      createdAt: raw.createdAt || null,
      closedAt: raw.closedAt || null,
      tally: raw.tally ? JSON.parse(raw.tally) : null,
    };
  }
}

module.exports = PollService;
