'use strict';

/**
 * Verified caller identity for rate-limit keying.
 *
 * The limiter runs before each route's own auth (several handlers authorize
 * inside the handler, so there is no "after auth" mount point), so it
 * verifies the presented credential itself, with the same verifiers the
 * routes use. A bucket is keyed on an identity only once its credential has
 * verified; anything else (no credential, a forged or expired token, an
 * unknown stream key) is keyed on the client address, so a client cannot
 * mint itself fresh buckets by varying unverified claims, and a request that
 * will fail auth is charged to its address.
 *
 * Credentials recognised, cheapest first:
 *   server   ADMIN_TOKEN, OPS_TOKEN, LVS_SERVICE_TOKEN (constant-time compare).
 *            Trusted backends (platform-api mints every user's tokens with
 *            these), so profiles exempt them from per-route limits.
 *   stage    RS256 participant token (or HS256 when bearerAuth allows it)
 *            → stage:<arn>:<mid | sub | participantId>
 *   chat     RS256 chat token → chat:<arn>:<sub>
 *   playback RS256 playback token (Bearer, or ?token= which playbackAuth
 *            still accepts) → playback:<arn>:<viewerSession | token digest>
 *   streamKey  a channel stream key (channelStore.resolveByKey, one Redis
 *            read) → key:<arn>
 *
 * Cost: one RS256 verify (tens of microseconds) or one Redis read per
 * request whose credential is not cached. Verified identities are cached by
 * token digest for at most VERIFIED_CACHE_TTL_MS and never past the token's
 * own expiry, so a client reusing its token costs one SHA-256. Failures are
 * not cached (a spray of unique forged tokens would never hit a cache); they
 * cost one verify each and are charged to the address bucket. The route's
 * auth still verifies independently; the limiter never grants access.
 */

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { safeEqual } = require('../../auth/safeEqual');

const VERIFIED_CACHE_TTL_MS = 60_000;
const VERIFIED_CACHE_MAX = 10_000;

const IDENTITY = Symbol('rateLimitIdentity');

// Lazy so a test (or a process) that never presents a credential never loads
// the key material.
function participantTokens() { return require('../../auth/participantTokens'); }
function bearerAuth() { return require('../../auth/bearerAuth'); }
function playbackAuth() { return require('../../auth/playbackAuth'); }
function cognitoAuth() { return require('../cognito-auth'); }

const _verified = new Map(); // digest -> { identity, expiresAt }

function digest(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function cacheGet(key, now) {
  const hit = _verified.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= now) { _verified.delete(key); return null; }
  // Refresh recency so the Map's insertion order approximates LRU.
  _verified.delete(key);
  _verified.set(key, hit);
  return hit.identity;
}

function cachePut(key, identity, expSeconds, now) {
  const tokenExpiry = Number.isFinite(expSeconds) ? expSeconds * 1000 : Infinity;
  const expiresAt = Math.min(now + VERIFIED_CACHE_TTL_MS, tokenExpiry);
  if (expiresAt <= now) return;
  if (_verified.size >= VERIFIED_CACHE_MAX) {
    const oldest = _verified.keys().next().value;
    _verified.delete(oldest);
  }
  _verified.set(key, { identity, expiresAt });
}

function bearerToken(req) {
  const h = req.headers && req.headers.authorization;
  if (typeof h !== 'string') return null;
  const m = h.match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() || null : null;
}

function queryToken(req) {
  const t = req.query && req.query.token;
  return typeof t === 'string' && t.trim() ? t.trim() : null;
}

function isServerCredential(tok) {
  if (process.env.ADMIN_TOKEN && safeEqual(tok, process.env.ADMIN_TOKEN)) return true;
  if (process.env.OPS_TOKEN && safeEqual(tok, process.env.OPS_TOKEN)) return true;
  if (process.env.LVS_SERVICE_TOKEN && cognitoAuth().isServiceToken(tok)) return true;
  return false;
}

/** True when the request's Bearer is a server credential (no crypto, no I/O). */
function isServerRequest(req) {
  const tok = bearerToken(req);
  return Boolean(tok && isServerCredential(tok));
}

function looksLikeJwt(tok) {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/.test(tok);
}

function playbackIdentity(tok) {
  const decoded = playbackAuth().verifyPlaybackToken(tok);
  if (!decoded || typeof decoded.channelArn !== 'string') return null;
  const who = typeof decoded.viewerSession === 'string' && decoded.viewerSession
    ? decoded.viewerSession
    : digest(tok).slice(0, 16);
  return { kind: 'playback', id: `playback:${decoded.channelArn}:${who}`, exp: decoded.exp };
}

function participantIdentity(tok) {
  let claims;
  try {
    claims = participantTokens().verify(tok);
  } catch (e) {
    // Only a non-RS256 token can still be a stage token (HS256 behind
    // bearerAuth's flag); a type failure on a genuine RS256 token is final.
    if (!process.env.JWT_SECRET || (e && /^TOKEN_TYPE_/.test(e.code || ''))) return null;
    try { claims = bearerAuth().verifyAny(tok); } catch (_) { return null; }
    if (!claims || claims.arn === '*') return null;
    claims = { ...claims, tokenType: 'stage' };
  }
  if (!claims || typeof claims.arn !== 'string') return null;
  if (claims.tokenType === 'chat') {
    if (!claims.sub) return null;
    return { kind: 'chat', id: `chat:${claims.arn}:${claims.sub}`, exp: claims.exp };
  }
  const who = claims.mid || claims.sub || claims.participantId || digest(tok).slice(0, 16);
  return { kind: 'stage', id: `stage:${claims.arn}:${who}`, exp: claims.exp };
}

function decodedAudience(tok) {
  // Unverified decode, used only to choose which verifier to run first.
  try {
    const d = jwt.decode(tok);
    return d && typeof d === 'object' ? d.aud : undefined;
  } catch (_) { return undefined; }
}

async function verifyCredential(tok, { channelStore, allowPlayback }) {
  if (looksLikeJwt(tok)) {
    if (allowPlayback && decodedAudience(tok) === 'playback') return playbackIdentity(tok);
    return participantIdentity(tok);
  }
  if (channelStore && typeof channelStore.resolveByKey === 'function') {
    const ch = await channelStore.resolveByKey(tok);
    if (ch && typeof ch.arn === 'string') return { kind: 'streamKey', id: `key:${ch.arn}` };
  }
  return null;
}

/**
 * Resolve (once per request) who is calling.
 * @returns {Promise<{kind: 'server'|'stage'|'chat'|'playback'|'streamKey'|'none'|'invalid', id?: string}>}
 *   `id` is set only for a verified non-server credential.
 */
function resolveIdentity(req, { channelStore, now = Date.now } = {}) {
  if (req[IDENTITY]) return req[IDENTITY];
  const pending = (async () => {
    const bearer = bearerToken(req);
    const tok = bearer || queryToken(req);
    if (!tok) return { kind: 'none' };
    if (bearer && isServerCredential(bearer)) return { kind: 'server' };
    const key = digest(tok);
    const t = now();
    const cached = cacheGet(key, t);
    if (cached) return cached;
    let verified = null;
    try {
      // A query-string token is only ever a playback token (channelAuth).
      verified = bearer
        ? await verifyCredential(tok, { channelStore, allowPlayback: true })
        : playbackIdentity(tok);
    } catch (_) {
      verified = null; // store error or verifier bug: charge the address
    }
    if (!verified) return { kind: 'invalid' };
    const identity = { kind: verified.kind, id: verified.id };
    cachePut(key, identity, verified.exp, t);
    return identity;
  })();
  req[IDENTITY] = pending;
  return pending;
}

function _clearIdentityCache() {
  _verified.clear();
}

module.exports = {
  resolveIdentity,
  isServerRequest,
  VERIFIED_CACHE_TTL_MS,
  VERIFIED_CACHE_MAX,
  _clearIdentityCache,
};
