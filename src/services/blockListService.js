'use strict';

// Personal block list — prevents a specific user from joining or chatting in
// sessions owned by the blocker. Backed by a Redis Set per owner:
//   Key: `blocks:<ownerId>`   Members: blocked userId strings

const KEY = (ownerId) => `blocks:${ownerId}`;

async function blockUser(redis, ownerId, userId) {
  await redis.sAdd(KEY(ownerId), userId);
}

async function unblockUser(redis, ownerId, userId) {
  await redis.sRem(KEY(ownerId), userId);
}

async function isBlocked(redis, ownerId, userId) {
  if (!redis || !ownerId || !userId) return false;
  return redis.sIsMember(KEY(ownerId), userId);
}

async function listBlocked(redis, ownerId) {
  if (!redis || !ownerId) return [];
  return redis.sMembers(KEY(ownerId));
}

module.exports = { blockUser, unblockUser, isBlocked, listBlocked };
