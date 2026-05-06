'use strict';

// Append-only audit log backed by Redis Stream `audit-log`.
// Each entry: { actorId, actionType, sessionId, targetId, details }
// Provides append() and query() (cursor-paginated, newest-first).

const STREAM_KEY = 'audit-log';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

async function append(redis, { actorId, actionType, sessionId, targetId, details } = {}) {
  if (!redis) return null;
  try {
    const fields = {
      actorId: actorId || '',
      actionType: actionType || 'unknown',
      sessionId: sessionId || '',
      targetId: targetId || '',
      details: details ? JSON.stringify(details) : '{}',
      ts: Date.now().toString(),
    };
    const id = await redis.xAdd(STREAM_KEY, '*', fields);
    return id;
  } catch { return null; }
}

async function query(redis, { cursor, actorId, sessionId, actionType, since, until, limit } = {}) {
  if (!redis) return { entries: [], nextCursor: null };
  const n = Math.min(MAX_LIMIT, Math.max(1, parseInt(limit, 10) || DEFAULT_LIMIT));
  // XREVRANGE gives newest-first; cursor is the last stream ID we saw
  // Use exclusive range start when paginating so the boundary entry isn't re-returned
  const start = cursor ? `(${cursor}` : '+';
  const end = since ? `${since}-0` : '-';
  try {
    // Fetch more than needed to allow client-side filtering, then trim
    const raw = await redis.xRevRange(STREAM_KEY, start, end, { COUNT: n * 4 });
    const entries = raw
      .map(({ id, message }) => ({
        id,
        actorId: message.actorId || '',
        actionType: message.actionType || '',
        sessionId: message.sessionId || '',
        targetId: message.targetId || '',
        details: (() => { try { return JSON.parse(message.details || '{}'); } catch { return {}; } })(),
        ts: message.ts ? parseInt(message.ts, 10) : 0,
        createdAt: message.ts ? new Date(parseInt(message.ts, 10)).toISOString() : null,
      }))
      .filter(e => {
        if (actorId && e.actorId !== actorId) return false;
        if (sessionId && e.sessionId !== sessionId) return false;
        if (actionType && e.actionType !== actionType) return false;
        if (until && e.ts > parseInt(until, 10)) return false;
        return true;
      })
      .slice(0, n);

    const nextCursor = entries.length === n ? entries[entries.length - 1].id : null;
    return { entries, nextCursor };
  } catch (e) {
    return { entries: [], nextCursor: null, error: e.message };
  }
}

module.exports = { append, query, STREAM_KEY };
