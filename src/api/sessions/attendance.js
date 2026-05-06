'use strict';

// GET /api/sessions/:id/attendance (owner-only)
// Returns per-userId: { displayName, role, joinedAt, leftAt, durationSec }
// Supports ?format=csv for CSV export.
// Attendance entries persisted on stage join/leave events via:
//   attendance:<sessionId>:<userId>   HASH
//   attendance:<sessionId>            SET

const { requireOwner } = require('./auth');

function getAttendance(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const redis = deps.redisMesh && deps.redisMesh.client;
      if (!redis) return res.json({ attendance: [] });

      const userIds = await redis.sMembers(`attendance:${session.id}`);
      const records = await Promise.all(userIds.map(async uid => {
        const raw = await redis.hGetAll(`attendance:${session.id}:${uid}`);
        if (!raw || !raw.userId) return null;
        const joinedAt = raw.joinedAt || null;
        const leftAt = raw.leftAt || null;
        const durationSec = joinedAt && leftAt
          ? Math.max(0, Math.round((new Date(leftAt) - new Date(joinedAt)) / 1000))
          : null;
        return {
          userId: raw.userId,
          displayName: raw.displayName || raw.userId,
          role: raw.role || 'subscriber',
          joinedAt,
          leftAt,
          durationSec,
        };
      }));

      const attendance = records.filter(Boolean).sort((a, b) =>
        (a.joinedAt || '').localeCompare(b.joinedAt || '')
      );

      if (req.query.format === 'csv') {
        const header = 'userId,displayName,role,joinedAt,leftAt,durationSec';
        const rows = attendance.map(r =>
          [r.userId, r.displayName, r.role, r.joinedAt || '', r.leftAt || '', r.durationSec ?? ''].join(',')
        );
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="attendance-${session.id}.csv"`);
        return res.send([header, ...rows].join('\n'));
      }

      res.json({ attendance, count: attendance.length });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

// Called by join/leave handlers to persist attendance records
async function recordJoin({ redis, sessionId, userId, displayName, role }) {
  if (!redis) return;
  const joinedAt = new Date().toISOString();
  await redis.hSet(`attendance:${sessionId}:${userId}`, {
    userId: String(userId),
    displayName: displayName || String(userId),
    role: role || 'subscriber',
    joinedAt,
    leftAt: '',
  });
  await redis.sAdd(`attendance:${sessionId}`, String(userId));
}

async function recordLeave({ redis, sessionId, userId }) {
  if (!redis) return;
  const leftAt = new Date().toISOString();
  await redis.hSet(`attendance:${sessionId}:${userId}`, { leftAt }).catch(() => {});
}

module.exports = { getAttendance, recordJoin, recordLeave };
