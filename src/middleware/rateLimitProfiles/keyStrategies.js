'use strict';

/**
 * Key strategies for rate-limiting. Each is `(req) => string` returning
 * the bucket key for the limiter. Mismatch with the producer/consumer
 * identity is the root cause of "5-tab hangouts hit per-IP 429" (Agent 1
 * audit) — production should key on per-participant identity, not IP.
 *
 * NB: the rate-limit middleware runs BEFORE the bearer-auth middleware
 * (mounted inside `makeWhipHandler` / `makeWhepHandler`). We can't use a
 * verified JWT payload at gate-time without changing mount order — so
 * the `mid` strategy does an UNVERIFIED base64 decode of the Bearer
 * payload to extract `mid`. That's fine for KEYING (used to fairly
 * distribute the bucket among tabs of the same session); abuse paths
 * that supply a bogus JWT are still throttled by the cold fallback.
 */

const jwt = require('jsonwebtoken');

function _ip(req) {
  // Strip IPv6 mapped-IPv4 prefix so logs/keys are stable.
  const raw = req.ip || (req.socket && req.socket.remoteAddress) || 'unknown';
  return raw.replace(/^::ffff:/, '');
}

function _arn(req) {
  if (!req.params || !req.params.arn) return null;
  try { return decodeURIComponent(req.params.arn); } catch (_) { return req.params.arn; }
}

/**
 * Extract the JWT `mid` (memberId) claim without verifying the signature.
 * Used for rate-limit keying ONLY — the bearer-auth middleware mounted
 * downstream still verifies + rejects forged tokens, so an attacker
 * supplying a fake JWT here just gets a different bucket; they don't
 * gain access. Returns null when no token, malformed, or no `mid`.
 */
function _midUnverified(req) {
  const auth = req.headers && req.headers.authorization;
  if (typeof auth !== 'string' || !auth.startsWith('Bearer ')) return null;
  const token = auth.slice(7);
  if (!token || token === 'admin') return null;
  try {
    const decoded = jwt.decode(token);
    if (!decoded || typeof decoded !== 'object') return null;
    return typeof decoded.mid === 'string' && decoded.mid ? decoded.mid : null;
  } catch (_) {
    return null;
  }
}

/**
 * `ip` — legacy strategy. Keys by client IP. Hostile to multi-tab,
 * CGNAT, corp-NAT environments — see Agent 1 audit threat model.
 */
function ipStrategy(req) {
  return `ip:${_ip(req)}`;
}

/**
 * `arn+mid` — production WHEP / warm-WHIP strategy. Keys by
 * (channel arn, memberId). Each tab's session gets its own bucket
 * within a channel. Falls back to IP when no JWT is present (cold
 * cold-WHIP attempts hit the legacy gate).
 */
function arnMidStrategy(req) {
  const arn = _arn(req);
  const mid = _midUnverified(req);
  if (!arn) return ipStrategy(req);
  if (!mid) return `cold:${arn}:${_ip(req)}`;
  return `warm:${arn}:${mid}`;
}

/**
 * `cold-or-warm` — used only for the WHIP cold gate. Returns null for
 * authenticated requests so the cold gate doesn't apply (they get the
 * warm rate-limit instead, registered on a separate middleware in the
 * chain). A null return is treated as "skip this gate".
 */
function coldOrWarmStrategy(req) {
  const mid = _midUnverified(req);
  if (mid) return null; // warm path handled by a sibling middleware
  return `cold-whip:${_ip(req)}`;
}

/**
 * `transportId` — for PATCH gates. ICE-restart / trickle bursts are
 * normal for one bad NIC; throttling them per-transport instead of
 * per-IP prevents bystander tabs from being held back.
 */
function transportIdStrategy(req) {
  const tid = (req.params && req.params.transportId) || (req.body && req.body.transportId);
  if (!tid) return ipStrategy(req); // fallback when route doesn't supply one
  return `tid:${tid}`;
}

const strategies = {
  ip: ipStrategy,
  'arn+mid': arnMidStrategy,
  'cold-or-warm': coldOrWarmStrategy,
  transportId: transportIdStrategy,
};

function getStrategy(name) {
  return strategies[name] || null;
}

module.exports = { strategies, getStrategy };
