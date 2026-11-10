'use strict';

// Per-channel audit trail of chat moderation actions: message deletes,
// user disconnects, bans and unbans, slow-mode changes, review-handler
// changes and pins.
//
// Stored in Redis as a capped list `chat:{<arn>}:modlog` (oldest first,
// trimmed to the newest CHAT_MODERATION_LOG_MAX entries) plus a counter
// `chat:{<arn>}:modlog:seq` that numbers the entries. The sequence number is
// the pagination cursor, so a page boundary does not shift when new entries
// arrive while a client is paging. Both keys are deleted with the channel
// (ChatHub.purgeChannel).
//
// Without any Redis mesh (single pod, tests) the log is kept in process
// memory with the same cap. A mesh that exists but is disconnected cannot be
// written: the entry is dropped with a warning (the action it describes has
// already happened and must not be failed by its audit record) and reads
// answer 503.

const log = require('../log').child({ subsystem: 'chat-moderation-log' });
const { ChatLimitError, MAX_IDENTIFIER_LENGTH } = require('./chatLimits');

const MODERATION_ACTIONS = Object.freeze([
  'DELETE_MESSAGE',
  'DISCONNECT_USER',
  'BAN_USER',
  'UNBAN_USER',
  'SET_SLOW_MODE',
  'CLEAR_SLOW_MODE',
  'SET_REVIEW_HANDLER',
  'CLEAR_REVIEW_HANDLER',
  'PIN_MESSAGE',
  'UNPIN_MESSAGE',
]);
const ACTION_SET = new Set(MODERATION_ACTIONS);

// How the actor authenticated. 'chatToken' is a moderator's chat token (WS
// action or HTTP pin); the rest are HTTP credentials. 'participantToken' is a
// stage token admitted by publisherAuth (the ban routes).
const CREDENTIALS = Object.freeze(['chatToken', 'admin', 'service', 'streamKey', 'participantToken', 'unknown']);
const CREDENTIAL_SET = new Set(CREDENTIALS);

const DEFAULT_MAX_ENTRIES = 1000;
const MAX_MAX_ENTRIES = 10000;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const MAX_DETAIL_BYTES = 1024;

function moderationLogKey(arn) {
  return `chat:{${arn}}:modlog`;
}
function moderationLogSeqKey(arn) {
  return `chat:{${arn}}:modlog:seq`;
}

/** CHAT_MODERATION_LOG_MAX: entries kept per channel, 1..10000 (default 1000). */
function readModerationLogMax(env = process.env) {
  const raw = env.CHAT_MODERATION_LOG_MAX;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_MAX_ENTRIES;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 1) {
    log.warn({ value: raw, defaultValue: DEFAULT_MAX_ENTRIES }, 'invalid CHAT_MODERATION_LOG_MAX; using default');
    return DEFAULT_MAX_ENTRIES;
  }
  return Math.min(n, MAX_MAX_ENTRIES);
}

function shortString(v, max = MAX_IDENTIFIER_LENGTH) {
  if (typeof v !== 'string' || v.length === 0) return undefined;
  return v.length > max ? v.slice(0, max) : v;
}

/**
 * Normalise an actor to { userId, credential }. A missing actor is recorded
 * as the server with an unknown credential rather than dropped.
 */
function normalizeActor(actor) {
  const a = actor && typeof actor === 'object' ? actor : {};
  return {
    userId: shortString(a.userId) || 'server',
    credential: CREDENTIAL_SET.has(a.credential) ? a.credential : 'unknown',
  };
}

/**
 * The actor for an HTTP request. Reads `req.chatActor` (set by the chat
 * moderation middleware) or else the `req.authMode` / `req.token` that
 * publisherAuth sets (used by the ban routes).
 */
function actorFromRequest(req) {
  if (!req) return normalizeActor(null);
  if (req.chatActor) return normalizeActor(req.chatActor);
  switch (req.authMode) {
    case 'admin': return { userId: 'server', credential: 'admin' };
    case 'service': return { userId: 'server', credential: 'service' };
    case 'streamKey': return { userId: 'server', credential: 'streamKey' };
    case 'jwt': {
      const t = req.token || {};
      return normalizeActor({ userId: t.sub || t.participantId || t.mid, credential: 'participantToken' });
    }
    default: return normalizeActor(null);
  }
}

function normalizeTarget(target) {
  if (!target || typeof target !== 'object') return {};
  const out = {};
  const messageId = shortString(target.messageId);
  const userId = shortString(target.userId);
  if (messageId) out.messageId = messageId;
  if (userId) out.userId = userId;
  return out;
}

function normalizeDetails(details) {
  if (!details || typeof details !== 'object' || Array.isArray(details)) return undefined;
  let json;
  try { json = JSON.stringify(details); } catch (_) { return undefined; }
  if (!json || json === '{}') return undefined;
  if (Buffer.byteLength(json) > MAX_DETAIL_BYTES) return { truncated: true };
  return JSON.parse(json);
}

function encodeToken(seq) {
  return Buffer.from(String(seq), 'utf8').toString('base64url');
}

function decodeToken(token) {
  if (token === undefined || token === null || token === '') return null;
  if (typeof token !== 'string' || token.length > 64) {
    throw new ChatLimitError('nextToken is not valid', { violation: 'invalid_field' });
  }
  const s = Buffer.from(token, 'base64url').toString('utf8');
  if (!/^\d{1,15}$/.test(s)) throw new ChatLimitError('nextToken is not valid', { violation: 'invalid_field' });
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n < 1) throw new ChatLimitError('nextToken is not valid', { violation: 'invalid_field' });
  return n;
}

function parseMaxResults(v) {
  if (v === undefined || v === null || v === '') return DEFAULT_PAGE_SIZE;
  const n = typeof v === 'number' ? v : (/^\d{1,4}$/.test(String(v)) ? Number(v) : NaN);
  if (!Number.isInteger(n) || n < 1 || n > MAX_PAGE_SIZE) {
    throw new ChatLimitError(`maxResults must be an integer from 1 to ${MAX_PAGE_SIZE}`, { violation: 'invalid_field' });
  }
  return n;
}

class ModerationLog {
  constructor({ getRedis, maxEntries, now = Date.now } = {}) {
    this._getRedis = typeof getRedis === 'function' ? getRedis : () => null;
    this.maxEntries = Number.isInteger(maxEntries) && maxEntries > 0 ? Math.min(maxEntries, MAX_MAX_ENTRIES) : readModerationLogMax();
    this._now = now;
    this._local = new Map(); // arn -> { seq, entries: [] } (no-Redis mode only)
  }

  /**
   * Append one entry. Never rejects: resolves the stored entry, or null when
   * it could not be stored.
   *   { action, actor, target: { messageId?, userId? }, reason?, details? }
   */
  async record(arn, { action, actor, target, reason, details } = {}) {
    if (!arn || typeof arn !== 'string' || !ACTION_SET.has(action)) {
      log.warn({ arn, action }, 'moderation log: refused malformed entry');
      return null;
    }
    const entry = {
      seq: 0,
      time: new Date(this._now()).toISOString(),
      action,
      actor: normalizeActor(actor),
      target: normalizeTarget(target),
    };
    if (typeof reason === 'string' && reason.length > 0) entry.reason = reason.slice(0, 1024);
    const d = normalizeDetails(details);
    if (d) entry.details = d;

    const mesh = this._getRedis();
    if (!mesh) {
      let l = this._local.get(arn);
      if (!l) { l = { seq: 0, entries: [] }; this._local.set(arn, l); }
      l.seq += 1;
      entry.seq = l.seq;
      l.entries.push(entry);
      if (l.entries.length > this.maxEntries) l.entries.splice(0, l.entries.length - this.maxEntries);
      return entry;
    }
    if (!mesh.connected || !mesh.client) {
      log.warn({ arn, action }, 'moderation log: chat store unavailable; entry not recorded');
      return null;
    }
    try {
      entry.seq = Number(await mesh.client.incr(moderationLogSeqKey(arn)));
      const key = moderationLogKey(arn);
      await mesh.client.rPush(key, JSON.stringify(entry));
      await mesh.client.lTrim(key, -this.maxEntries, -1);
      return entry;
    } catch (e) {
      log.warn({ arn, action, err: e && e.message }, 'moderation log: write failed; entry not recorded');
      return null;
    }
  }

  /**
   * One page, newest first. Resolves { entries, nextToken? }. Throws
   * ChatLimitError (400 bad paging input, 503 store unavailable).
   */
  async list(arn, { maxResults, nextToken } = {}) {
    const limit = parseMaxResults(maxResults);
    const before = decodeToken(nextToken);
    let entries;
    const mesh = this._getRedis();
    if (!mesh) {
      entries = ((this._local.get(arn) || {}).entries || []).slice();
    } else {
      if (!mesh.connected || !mesh.client) {
        throw new ChatLimitError('chat store unavailable', { errorCode: 503, violation: 'invalid_field' });
      }
      let raw;
      try {
        raw = await mesh.client.lRange(moderationLogKey(arn), 0, -1);
      } catch (e) {
        log.warn({ arn, err: e && e.message }, 'moderation log read failed');
        throw new ChatLimitError('chat store unavailable', { errorCode: 503, violation: 'invalid_field' });
      }
      entries = [];
      for (const s of raw || []) {
        try { const e = JSON.parse(s); if (e && Number.isFinite(e.seq)) entries.push(e); } catch (_) { /* skip */ }
      }
    }
    entries.sort((a, b) => b.seq - a.seq);
    if (before !== null) entries = entries.filter((e) => e.seq < before);
    const page = entries.slice(0, limit);
    const out = { entries: page };
    if (entries.length > limit) out.nextToken = encodeToken(page[page.length - 1].seq);
    return out;
  }

  /** Drop this pod's in-memory copy for `arn` (no-Redis mode). */
  clearLocal(arn) {
    this._local.delete(arn);
  }

  keys(arn) {
    return [moderationLogKey(arn), moderationLogSeqKey(arn)];
  }
}

module.exports = {
  ModerationLog,
  MODERATION_ACTIONS,
  CREDENTIALS,
  DEFAULT_MAX_ENTRIES,
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  moderationLogKey,
  moderationLogSeqKey,
  readModerationLogMax,
  normalizeActor,
  actorFromRequest,
};
