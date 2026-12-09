const log = require('../../log').child({ subsystem: 'api-chat-bans' });
const pagination = require('./pagination');
const { actorFromRequest } = require('../../chat/moderationLog');
const { chatUserIdError } = require('../../chat/chatLimits');

/**
 * Append a ban/unban to the channel's moderation log. The log is a record
 * of what happened, never a precondition: ChatHub.recordModerationAction
 * already swallows store errors, and anything else (a hub without the
 * method, a synchronous throw) is caught here so the ban itself never fails
 * because of logging.
 */
async function logModeration(deps, arn, entry) {
  const hub = deps.chatHub;
  if (!hub || typeof hub.recordModerationAction !== 'function') return;
  try {
    await hub.recordModerationAction(arn, entry);
  } catch (err) {
    log.warn({ arn, action: entry.action, err: err && err.message }, 'moderation log write failed');
  }
}

/**
 * POST /api/channels/:arn/chat/ban
 * Ban a user from channel chat
 */
const banUser = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);
    const { userId, reason, durationSeconds } = req.body || {};

    const userIdError = chatUserIdError(userId);
    if (userIdError) {
      return res.status(400).json({ error: userIdError });
    }

    const redis = deps.redisMesh?.client;
    if (!redis) {
      return res.status(503).json({ error: 'Redis not available' });
    }

    const now = Date.now();
    const timed = durationSeconds > 0;
    const expiryTimestamp = timed ? now + durationSeconds * 1000 : null;

    // Add to permanent ban set
    await redis.sAdd(`chatbans:${arn}`, userId);

    // If duration specified, also add to timed ban sorted set
    if (timed) {
      await redis.zAdd(`chatbans:${arn}:timed`, {
        score: expiryTimestamp,
        value: userId
      });
    }

    // Store ban metadata. node-redis v5 rejects null hash values, so a
    // permanent ban stores no `expiresAt` field; the API reports it as null.
    const banData = {
      userId,
      reason: reason || '',
      bannedAt: new Date(now).toISOString(),
      expiresAt: timed ? new Date(expiryTimestamp).toISOString() : null
    };
    const stored = { userId: banData.userId, reason: banData.reason, bannedAt: banData.bannedAt };
    if (banData.expiresAt) stored.expiresAt = banData.expiresAt;
    await redis.hSet(`chatban:${arn}:${userId}`, stored);

    // Disconnect the user's sockets on this pod, then tell the other pods.
    // ChatHub consumes the bus frame itself and never forwards it to
    // clients, so the reason stays moderator-only.
    if (deps.chatHub) {
      if (typeof deps.chatHub.kickBannedUser === 'function') {
        deps.chatHub.kickBannedUser(arn, userId);
      }
      await redis.publish(`chat-bus:${arn}`, JSON.stringify({
        type: 'user.banned',
        userId,
        reason: reason || '',
        durationSeconds: timed ? durationSeconds : null
      }));
    }

    log.info({ arn, userId, durationSeconds }, 'user banned');
    await logModeration(deps, arn, {
      action: 'BAN_USER',
      actor: actorFromRequest(req),
      target: { userId },
      reason: reason || '',
      details: { durationSeconds: timed ? durationSeconds : null },
    });

    res.status(200).json(banData);
  } catch (err) {
    log.error({ err: err.message }, 'ban user failed');
    res.status(500).json({ error: err.message });
  }
};

/**
 * DELETE /api/channels/:arn/chat/ban/:userId
 * Unban a user
 */
const unbanUser = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);
    const { userId } = req.params;
    const userIdError = chatUserIdError(userId);
    if (userIdError) return res.status(400).json({ error: userIdError });

    const redis = deps.redisMesh?.client;
    if (!redis) {
      return res.status(503).json({ error: 'Redis not available' });
    }

    // Remove from permanent ban set
    const removed = await redis.sRem(`chatbans:${arn}`, userId);

    // Remove from timed ban sorted set
    await redis.zRem(`chatbans:${arn}:timed`, userId);

    // Remove ban metadata
    await redis.del(`chatban:${arn}:${userId}`);

    if (removed === 0) {
      return res.status(404).json({ error: 'User not banned' });
    }

    // Publish unban event
    if (deps.chatHub) {
      await redis.publish(`chat-bus:${arn}`, JSON.stringify({
        type: 'user.unbanned',
        userId
      }));
    }

    log.info({ arn, userId }, 'user unbanned');
    await logModeration(deps, arn, { action: 'UNBAN_USER', actor: actorFromRequest(req), target: { userId } });

    res.status(204).end();
  } catch (err) {
    log.error({ err: err.message }, 'unban user failed');
    res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/channels/:arn/chat/bans
 * List banned users.
 *
 * Paginated with maxResults / nextToken (./pagination.js); without either,
 * the bare array as before, capped at pagination.UNPAGINATED_LIMIT.
 *
 * Walk order is by userId; the cursor is the last userId returned. A ban
 * present for the whole walk is returned once; a ban added during the walk
 * is returned only if its userId sorts after the cursor; a lifted or expired
 * ban is not returned. Only the page's ban records are read, in one MULTI.
 */
const listBans = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);

    const page = pagination.parsePageRequest(req.query, 'bans', {
      validatePosition: (p) => typeof p.u === 'string',
    });
    if (!page.ok) return res.status(400).json({ error: page.error });

    const redis = deps.redisMesh?.client;
    if (!redis) {
      return res.status(503).json({ error: 'Redis not available' });
    }

    // Clean up expired bans first
    const now = Date.now();
    await redis.zRemRangeByScore(`chatbans:${arn}:timed`, '-inf', now);

    const userIds = (await redis.sMembers(`chatbans:${arn}`)).slice().sort(pagination.compareStrings);
    const after = page.position ? page.position.u : null;
    let start = after === null ? 0 : userIds.findIndex((u) => u > after);
    if (start < 0) start = userIds.length;

    // Read ban records a page at a time; an expired one is dropped (and
    // removed) and the next id takes its place, so a page is short only at
    // the end of the list.
    const bans = [];
    const expired = [];
    let lastUserId = null;
    let i = start;
    while (i < userIds.length && bans.length < page.maxResults) {
      const chunk = userIds.slice(i, i + (page.maxResults - bans.length));
      i += chunk.length;
      const multi = redis.multi();
      for (const userId of chunk) multi.hGetAll(`chatban:${arn}:${userId}`);
      const rows = await multi.exec();
      chunk.forEach((userId, j) => {
        const banData = rows[j];
        if (!banData || !banData.userId) return;
        if (banData.expiresAt && new Date(banData.expiresAt).getTime() < now) {
          expired.push(userId);
          return;
        }
        bans.push({ ...banData, expiresAt: banData.expiresAt || null });
        lastUserId = userId;
      });
    }
    if (expired.length) {
      const cleanup = redis.multi();
      for (const userId of expired) {
        cleanup.sRem(`chatbans:${arn}`, userId);
        cleanup.del(`chatban:${arn}:${userId}`);
      }
      await cleanup.exec();
    }

    const next = i < userIds.length && lastUserId !== null ? { u: lastUserId } : null;
    pagination.sendPage(res, 'bans', page, bans, next);
  } catch (err) {
    log.error({ err: err.message }, 'list bans failed');
    res.status(500).json({ error: err.message });
  }
};

/**
 * Check if a user is banned
 * @param {object} redis - Redis client
 * @param {string} arn - Channel ARN
 * @param {string} userId - User ID
 * @returns {Promise<boolean>} True if banned
 */
async function isUserBanned(redis, arn, userId) {
  try {
    // Check permanent ban set
    const isBanned = await redis.sIsMember(`chatbans:${arn}`, userId);
    if (!isBanned) return false;

    // Check if it's a timed ban that has expired
    const score = await redis.zScore(`chatbans:${arn}:timed`, userId);
    if (score !== null) {
      const expiryTimestamp = parseFloat(score);
      if (Date.now() > expiryTimestamp) {
        // Expired - remove and return not banned
        await redis.sRem(`chatbans:${arn}`, userId);
        await redis.zRem(`chatbans:${arn}:timed`, userId);
        await redis.del(`chatban:${arn}:${userId}`);
        return false;
      }
    }

    return true;
  } catch (err) {
    log.error({ err: err.message, arn, userId }, 'ban check failed');
    return false;
  }
}

module.exports = {
  banUser,
  unbanUser,
  listBans,
  isUserBanned
};
