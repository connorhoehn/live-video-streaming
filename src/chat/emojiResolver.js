'use strict';

// Resolves custom emoji tokens (:name:) in chat message content.
// Manifest loaded from `channel:<arn>:emojis` HASH (name -> url).
// Replaces :name: with <img class="chat-emoji" src="..." alt=":name:" />.
// Cache per-arn for 30s to avoid Redis round-trips on every message.

const CACHE_TTL_MS = 30_000;
const _cache = new Map(); // arn -> { manifest, expiresAt }

async function getManifest(redis, arn) {
  const now = Date.now();
  const cached = _cache.get(arn);
  if (cached && cached.expiresAt > now) return cached.manifest;

  const manifest = await redis.hGetAll(`channel:${arn}:emojis`).catch(() => ({}));
  _cache.set(arn, { manifest: manifest || {}, expiresAt: now + CACHE_TTL_MS });
  return manifest || {};
}

/**
 * Replace :name: tokens in text with <img> tags.
 * Returns the (potentially modified) string.
 * No-ops if manifest is empty or text has no tokens.
 */
async function resolveEmojis(redis, arn, text) {
  if (!redis || !arn || !text || !text.includes(':')) return text;
  const tokens = text.match(/:[\w-]{1,32}:/g);
  if (!tokens) return text;

  const manifest = await getManifest(redis, arn);
  if (!Object.keys(manifest).length) return text;

  let result = text;
  for (const token of tokens) {
    const name = token.slice(1, -1);
    if (manifest[name]) {
      result = result.replaceAll(
        token,
        `<img class="chat-emoji" src="${manifest[name]}" alt="${token}" loading="lazy" />`
      );
    }
  }
  return result;
}

module.exports = { resolveEmojis, getManifest };
