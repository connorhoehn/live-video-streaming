'use strict';

// Per-user notification store backed by Redis sorted set.
// Key: `notifs:<userId>`  Score: timestamp ms  Member: JSON string
// Unread set: `notifs:<userId>:unread`  Members: notifId strings
//
// Types: invite | creator_live | raid | lobby_approved | recording_ready | transcript_ready

const crypto = require('crypto');

const KEY = (userId) => `notifs:${userId}`;
const UNREAD_KEY = (userId) => `notifs:${userId}:unread`;
const CAP = 200;

async function createNotification(redis, userId, { type, payload }, publishFn) {
  const id = crypto.randomBytes(8).toString('hex');
  const ts = Date.now();
  const notif = { id, type, payload: payload || {}, createdAt: new Date(ts).toISOString() };
  const raw = JSON.stringify(notif);
  const key = KEY(userId);
  const unreadKey = UNREAD_KEY(userId);
  await redis.zAdd(key, { score: ts, value: raw });
  await redis.zRemRangeByRank(key, 0, -(CAP + 1));
  await redis.sAdd(unreadKey, id);
  // Push real-time update to connected WS clients via pub/sub
  if (publishFn) {
    publishFn(`user:${userId}:notifications`, raw).catch(() => {});
  }
  return notif;
}

async function listNotifications(redis, userId, { cursor, limit = 20, unreadOnly = false } = {}) {
  const key = KEY(userId);
  const n = Math.max(1, Math.min(100, limit));
  const maxScore = cursor ? parseInt(cursor, 10) - 1 : '+inf';
  const items = await redis.zRangeByScoreWithScores(key, '-inf', maxScore, {
    REV: true,
    LIMIT: { offset: 0, count: n + 1 },
  }).catch(() => []);

  const hasMore = items.length > n;
  const page = hasMore ? items.slice(0, n) : items;

  let unreadIds = null;
  if (unreadOnly) {
    unreadIds = await redis.sMembers(UNREAD_KEY(userId)).catch(() => []);
    const unreadSet = new Set(unreadIds);
    const filtered = page.filter(({ value }) => {
      try { return unreadSet.has(JSON.parse(value).id); } catch { return false; }
    });
    const nextCursor = hasMore ? String(page[page.length - 1].score) : null;
    return { notifications: filtered.map(({ value }) => parse(value)), nextCursor };
  }

  const nextCursor = hasMore ? String(page[page.length - 1].score) : null;
  const unreadSet = new Set(
    (unreadIds ?? await redis.sMembers(UNREAD_KEY(userId)).catch(() => []))
  );
  const notifications = page.map(({ value }) => {
    const n = parse(value);
    if (n) n.unread = unreadSet.has(n.id);
    return n;
  }).filter(Boolean);
  return { notifications, nextCursor };
}

async function markRead(redis, userId, ids) {
  if (!ids || !ids.length) return;
  await redis.sRem(UNREAD_KEY(userId), ids);
}

async function markAllRead(redis, userId) {
  await redis.del(UNREAD_KEY(userId));
}

async function unreadCount(redis, userId) {
  return redis.sCard(UNREAD_KEY(userId)).catch(() => 0);
}

function parse(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

module.exports = { createNotification, listNotifications, markRead, markAllRead, unreadCount };
