'use strict';

// Session analytics collector. Records viewer join/leave events into a Redis
// Stream and computes aggregated metrics on-demand or at session end.
//
// Stream key:   `analytics:<sessionId>`          XADD events
// Cache key:    `analytics:<sessionId>:summary`  STRING JSON (set after session ends)
// Supporting:   `analytics:<sessionId>:uniques`  HyperLogLog for unique viewer count

const KEY = (id) => `analytics:${id}`;
const SUMMARY_KEY = (id) => `analytics:${id}:summary`;
const UNIQ_KEY = (id) => `analytics:${id}:uniques`;
const GEO_KEY = (id) => `analytics:${id}:geo`;

async function recordJoin(redis, sessionId, { userId, country }) {
  const ts = Date.now();
  await redis.xAdd(KEY(sessionId), '*', {
    event: 'join', userId: userId || 'anon', ts: String(ts),
  }).catch(() => {});
  if (userId) await redis.pfAdd(UNIQ_KEY(sessionId), userId).catch(() => {});
  if (country) await redis.hIncrBy(GEO_KEY(sessionId), country, 1).catch(() => {});
}

async function recordLeave(redis, sessionId, { userId, watchMs }) {
  await redis.xAdd(KEY(sessionId), '*', {
    event: 'leave', userId: userId || 'anon', ts: String(Date.now()),
    watchMs: String(watchMs || 0),
  }).catch(() => {});
}

async function recordChatMessage(redis, sessionId) {
  await redis.xAdd(KEY(sessionId), '*', { event: 'chat', ts: String(Date.now()) }).catch(() => {});
}

async function recordReaction(redis, sessionId) {
  await redis.xAdd(KEY(sessionId), '*', { event: 'reaction', ts: String(Date.now()) }).catch(() => {});
}

async function recordPollVote(redis, sessionId) {
  await redis.xAdd(KEY(sessionId), '*', { event: 'poll_vote', ts: String(Date.now()) }).catch(() => {});
}

async function computeSummary(redis, sessionId) {
  // Return cached summary if available
  const cached = await redis.get(SUMMARY_KEY(sessionId)).catch(() => null);
  if (cached) { try { return JSON.parse(cached); } catch { /* fall through */ } }

  const streamKey = KEY(sessionId);
  const entries = await redis.xRange(streamKey, '-', '+').catch(() => []);

  let peak = 0, concurrent = 0, totalWatchMs = 0, watchCount = 0;
  let chatVolume = 0, reactionCount = 0, pollVotes = 0;
  const joinSeries = [];

  for (const { message } of entries) {
    const { event, ts, watchMs } = message;
    if (event === 'join') {
      concurrent++;
      if (concurrent > peak) peak = concurrent;
      joinSeries.push({ ts: parseInt(ts, 10) });
    } else if (event === 'leave') {
      concurrent = Math.max(0, concurrent - 1);
      if (watchMs) { totalWatchMs += parseInt(watchMs, 10); watchCount++; }
    } else if (event === 'chat') {
      chatVolume++;
    } else if (event === 'reaction') {
      reactionCount++;
    } else if (event === 'poll_vote') {
      pollVotes++;
    }
  }

  const totalUnique = await redis.pfCount(UNIQ_KEY(sessionId)).catch(() => 0);
  const geoRaw = await redis.hGetAll(GEO_KEY(sessionId)).catch(() => ({}));
  const geoByCountry = Object.fromEntries(
    Object.entries(geoRaw).map(([k, v]) => [k, parseInt(v, 10)])
  );

  const summary = {
    sessionId,
    peak,
    totalUnique,
    avgWatchTimeSec: watchCount ? Math.round(totalWatchMs / watchCount / 1000) : 0,
    joinSeries,
    chatVolume,
    reactionCount,
    pollVotes,
    geoByCountry,
    computedAt: new Date().toISOString(),
  };

  return summary;
}

async function cacheSummary(redis, sessionId) {
  const summary = await computeSummary(redis, sessionId);
  await redis.set(SUMMARY_KEY(sessionId), JSON.stringify(summary), { EX: 30 * 86400 }).catch(() => {});
  return summary;
}

module.exports = { recordJoin, recordLeave, recordChatMessage, recordReaction, recordPollVote, computeSummary, cacheSummary };
