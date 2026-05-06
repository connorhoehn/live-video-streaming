'use strict';

// API key issuance and validation (hub#1265).
// Keys are prefixed `lvs_pk_` + 32 random hex bytes.
// The secret is returned once on creation; only the sha256 hash is stored.

const crypto = require('crypto');

const KEY_PREFIX = 'lvs_pk_';
const KEYS_SET = 'apikeys';

function generateKey() {
  return KEY_PREFIX + crypto.randomBytes(32).toString('hex');
}

function hashKey(rawKey) {
  return crypto.createHash('sha256').update(rawKey).digest('hex');
}

async function createApiKey(redis, { name, scopes = [] }) {
  const rawKey = generateKey();
  const keyId = 'ak_' + crypto.randomBytes(8).toString('hex');
  const hash = hashKey(rawKey);
  const createdAt = new Date().toISOString();

  await redis.hSet(`apikey:${keyId}`, {
    keyId,
    name: name || '',
    hash,
    scopes: JSON.stringify(scopes),
    createdAt,
    active: '1',
  });
  await redis.sAdd(KEYS_SET, keyId);

  return { keyId, key: rawKey, name, scopes, createdAt };
}

async function revokeApiKey(redis, keyId) {
  const existing = await redis.hGetAll(`apikey:${keyId}`);
  if (!existing || !existing.keyId) return false;
  await redis.del(`apikey:${keyId}`);
  await redis.sRem(KEYS_SET, keyId);
  return true;
}

async function listApiKeys(redis) {
  const ids = await redis.sMembers(KEYS_SET);
  const keys = [];
  for (const id of ids) {
    const data = await redis.hGetAll(`apikey:${id}`);
    if (data && data.keyId && data.active === '1') {
      keys.push({
        keyId: data.keyId,
        name: data.name,
        scopes: JSON.parse(data.scopes || '[]'),
        createdAt: data.createdAt,
      });
    }
  }
  return keys;
}

// Resolve a raw bearer token to its key record if it's a valid API key.
// Returns { keyId, scopes } or null.
async function resolveApiKey(redis, rawToken) {
  if (!rawToken || !rawToken.startsWith(KEY_PREFIX)) return null;
  const hash = hashKey(rawToken);

  // Must scan all keys — acceptable for the small number of API keys in practice.
  const ids = await redis.sMembers(KEYS_SET);
  for (const id of ids) {
    const data = await redis.hGetAll(`apikey:${id}`);
    if (data && data.hash === hash && data.active === '1') {
      return { keyId: data.keyId, scopes: JSON.parse(data.scopes || '[]') };
    }
  }
  return null;
}

module.exports = { createApiKey, revokeApiKey, listApiKeys, resolveApiKey, hashKey };
