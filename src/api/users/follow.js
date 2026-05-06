'use strict';

// Follow/unfollow + followers/following endpoints (hub#1218).
// POST   /api/users/:id/follow
// DELETE /api/users/:id/follow
// GET    /api/users/:id/followers?cursor=&limit=50
// GET    /api/users/:id/following?cursor=&limit=50

const { resolveOwnerId } = require('../sessions/auth');
const MAX_LIMIT = 200;
const DEFAULT_LIMIT = 50;

function paginate(members, cursor, limit) {
  const sorted = [...members].sort();
  let start = 0;
  if (cursor) {
    const idx = sorted.indexOf(cursor);
    if (idx !== -1) start = idx + 1;
  }
  const page = sorted.slice(start, start + limit);
  return { items: page, nextCursor: page.length === limit ? page[page.length - 1] : null };
}

function followRoutes(deps) {
  const express = require('express');
  const r = express.Router({ mergeParams: true });
  r.use(express.json({ limit: '4kb' }));

  const svc = () => deps.followService;

  r.post('/follow', async (req, res) => {
    try {
      const followerId = await resolveOwnerId(req);
      if (!followerId) return res.status(401).json({ error: 'auth required' });
      const targetId = req.params.id;
      let created;
      try {
        created = await svc().follow(followerId, targetId);
      } catch (err) {
        if (err.code === 'SELF_FOLLOW') return res.status(400).json({ error: err.message });
        throw err;
      }
      res.status(created ? 201 : 200).json({ following: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.delete('/follow', async (req, res) => {
    try {
      const followerId = await resolveOwnerId(req);
      if (!followerId) return res.status(401).json({ error: 'auth required' });
      await svc().unfollow(followerId, req.params.id);
      res.json({ following: false });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.get('/followers', async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit, 10) || DEFAULT_LIMIT, MAX_LIMIT);
      const cursor = req.query.cursor || null;
      const members = await svc().getFollowers(req.params.id);
      const count = members.length;
      const { items, nextCursor } = paginate(members, cursor, limit);
      res.json({ followers: items, nextCursor, total: count });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  r.get('/following', async (req, res) => {
    try {
      const limit = Math.min(parseInt(req.query.limit, 10) || DEFAULT_LIMIT, MAX_LIMIT);
      const cursor = req.query.cursor || null;
      const members = await svc().getFollowing(req.params.id);
      const count = members.length;
      const { items, nextCursor } = paginate(members, cursor, limit);
      res.json({ following: items, nextCursor, total: count });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  return r;
}

module.exports = { followRoutes };
