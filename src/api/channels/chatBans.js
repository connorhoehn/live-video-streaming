const log = require('../../log').child({ subsystem: 'api-chat-bans' });

/**
 * POST /api/channels/:arn/chat/ban
 * Ban a user from channel chat
 */
const banUser = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);
    const { userId, reason, durationSeconds } = req.body || {};

    if (!userId) {
      return res.status(400).json({ error: 'userId required' });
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

    res.status(204).end();
  } catch (err) {
    log.error({ err: err.message }, 'unban user failed');
    res.status(500).json({ error: err.message });
  }
};

/**
 * GET /api/channels/:arn/chat/bans
 * List banned users
 */
const listBans = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);

    const redis = deps.redisMesh?.client;
    if (!redis) {
      return res.status(503).json({ error: 'Redis not available' });
    }

    // Clean up expired bans first
    const now = Date.now();
    await redis.zRemRangeByScore(`chatbans:${arn}:timed`, '-inf', now);

    // Get all banned users
    const bannedUsers = await redis.sMembers(`chatbans:${arn}`);
    const bans = [];

    for (const userId of bannedUsers) {
      const banData = await redis.hGetAll(`chatban:${arn}:${userId}`);
      if (banData && banData.userId) {
        // Check if ban has expired
        if (banData.expiresAt) {
          const expiresAt = new Date(banData.expiresAt);
          if (expiresAt < new Date()) {
            // Expired - remove it
            await redis.sRem(`chatbans:${arn}`, userId);
            await redis.del(`chatban:${arn}:${userId}`);
            continue;
          }
        }
        bans.push({ ...banData, expiresAt: banData.expiresAt || null });
      }
    }

    res.json(bans);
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
