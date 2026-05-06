'use strict';

// Breakout room service. A parent hangout session can spawn N child sessions.
// Data layout (Redis):
//   breakout:<parentId>:rooms     HASH  roomId -> JSON { sessionId, roomName, assignedUserIds[] }
//   breakout:<parentId>:config    HASH  count, assignmentMode, timeLimitMs, startedAt, endedAt
//   session:<childId>:breakout    STRING parentId (lets child know its parent)

const crypto = require('crypto');

function parentConfigKey(parentId) { return `breakout:${parentId}:config`; }
function parentRoomsKey(parentId) { return `breakout:${parentId}:rooms`; }
function childParentKey(childId) { return `session:${childId}:breakout`; }

async function startBreakouts(redis, { parentId, count, assignmentMode, timeLimitMs, participantIds }) {
  const roomIds = [];
  const rooms = {};
  for (let i = 0; i < count; i++) {
    const roomId = crypto.randomBytes(6).toString('hex');
    rooms[roomId] = JSON.stringify({ roomId, roomName: `Room ${i + 1}`, sessionId: null, assignedUserIds: [] });
    roomIds.push(roomId);
  }

  // Assign participants
  if (participantIds && participantIds.length) {
    if (assignmentMode === 'random') {
      const shuffled = [...participantIds].sort(() => Math.random() - 0.5);
      shuffled.forEach((uid, idx) => {
        const rid = roomIds[idx % count];
        const r = JSON.parse(rooms[rid]);
        r.assignedUserIds.push(uid);
        rooms[rid] = JSON.stringify(r);
      });
    }
    // host-pick: assignments come in later via PATCH (not implemented here)
  }

  const now = Date.now();
  const config = {
    count: String(count),
    assignmentMode: assignmentMode || 'random',
    timeLimitMs: timeLimitMs ? String(timeLimitMs) : '',
    startedAt: String(now),
    endedAt: '',
  };

  const pipeline = redis.multi();
  pipeline.hSet(parentConfigKey(parentId), config);
  pipeline.hSet(parentRoomsKey(parentId), rooms);
  if (timeLimitMs) {
    // TTL on config key so it auto-cleans if end is never called
    pipeline.expire(parentConfigKey(parentId), Math.ceil(timeLimitMs / 1000) + 3600);
    pipeline.expire(parentRoomsKey(parentId), Math.ceil(timeLimitMs / 1000) + 3600);
  }
  await pipeline.exec();

  return { rooms: Object.values(rooms).map(r => JSON.parse(r)), config };
}

async function endBreakouts(redis, parentId) {
  const now = Date.now();
  await redis.hSet(parentConfigKey(parentId), { endedAt: String(now) });
  return { endedAt: new Date(now).toISOString() };
}

async function getBreakoutState(redis, parentId) {
  const [config, rooms] = await Promise.all([
    redis.hGetAll(parentConfigKey(parentId)),
    redis.hGetAll(parentRoomsKey(parentId)),
  ]);
  if (!config || !config.count) return null;
  return {
    parentId,
    count: parseInt(config.count, 10),
    assignmentMode: config.assignmentMode,
    timeLimitMs: config.timeLimitMs ? parseInt(config.timeLimitMs, 10) : null,
    startedAt: config.startedAt ? new Date(parseInt(config.startedAt, 10)).toISOString() : null,
    endedAt: config.endedAt ? new Date(parseInt(config.endedAt, 10)).toISOString() : null,
    rooms: Object.values(rooms).map(r => { try { return JSON.parse(r); } catch { return null; } }).filter(Boolean),
  };
}

module.exports = { startBreakouts, endBreakouts, getBreakoutState };
