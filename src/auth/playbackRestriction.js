'use strict';

/**
 * Per-channel playback restriction policy (AWS IVS PlaybackRestrictionPolicy),
 * enforced on WHEP and HLS playback requests by playbackAuth.
 *
 * Stored on the channel as `playbackRestrictionPolicy`:
 *   {
 *     allowedOrigins: string[],             // [] = any origin
 *     allowedCountries: string[],           // ISO 3166-1 alpha-2; [] = any country
 *     enableStrictOriginEnforcement: bool,  // default false
 *   }
 *
 * Origin. With a non-empty `allowedOrigins`, a request that carries an
 * `Origin` header must name one of them (scheme://host[:port], compared
 * case-insensitively; "*" allows any). A request without `Origin` is allowed
 * unless `enableStrictOriginEnforcement` is set. Browsers send `Origin` on
 * cross-origin fetches (WHEP POST, hls.js segment loads) but not on
 * same-origin GETs or native <video> HLS (Safari), so strict enforcement
 * refuses those players; it is meant for deployments where every player is
 * a cross-origin web page. Non-browser clients can send any Origin they
 * like: this is a browser-embedding control, not authentication.
 *
 * Country. LVS ships no GeoIP data. With a non-empty `allowedCountries`, the
 * viewer's country is read from a header an edge in front of LVS sets
 * (LVS_PLAYBACK_COUNTRY_HEADER, default `CloudFront-Viewer-Country`), and
 * only when the request arrived through a trusted proxy as
 * RATE_LIMIT_TRUSTED_HOPS / RATE_LIMIT_TRUSTED_PROXIES define it (the TCP
 * peer is trusted hop 0), or from a peer pod with a valid inter-pod hop
 * signature. Otherwise the header is ignored, because a client could set it
 * itself. When the country is unknown (no trusted proxy, header absent or
 * malformed) LVS_PLAYBACK_COUNTRY_MISSING decides: `deny` (default, fail
 * closed) or `allow` (fail open).
 */

const net = require('net');
const { trustFromEnv, normalizeAddress } = require('../middleware/rateLimitProfiles/clientAddress');
const interPodHop = require('../cluster/interPodHop');

const MAX_ORIGINS = 100;
const MAX_COUNTRIES = 250;
const MAX_ORIGIN_LENGTH = 256;
const DEFAULT_COUNTRY_HEADER = 'CloudFront-Viewer-Country';
const POLICY_FIELDS = ['allowedOrigins', 'allowedCountries', 'enableStrictOriginEnforcement'];

/** Canonical origin text, or null when `v` is not an http(s) origin. */
function normalizeOrigin(v) {
  if (typeof v !== 'string') return null;
  const text = v.trim();
  if (text === '*') return '*';
  let u;
  try { u = new URL(text); } catch (_) { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password || (u.pathname && u.pathname !== '/') || u.search || u.hash) return null;
  return u.origin.toLowerCase();
}

/**
 * Validate a policy as given to PATCH /api/channels/:arn. null clears it.
 * @returns {string|null} error message, or null when acceptable
 */
function validatePlaybackRestrictionPolicy(v) {
  if (v === null) return null;
  if (!v || typeof v !== 'object' || Array.isArray(v)) return 'must be an object or null';
  const unknown = Object.keys(v).filter((k) => !POLICY_FIELDS.includes(k));
  if (unknown.length) return `unknown field(s): ${unknown.join(', ')}`;
  if (v.allowedOrigins !== undefined) {
    if (!Array.isArray(v.allowedOrigins)) return 'allowedOrigins must be an array of origins';
    if (v.allowedOrigins.length > MAX_ORIGINS) return `allowedOrigins holds at most ${MAX_ORIGINS} entries`;
    for (const o of v.allowedOrigins) {
      if (typeof o !== 'string' || o.length > MAX_ORIGIN_LENGTH || !normalizeOrigin(o)) {
        return `allowedOrigins: ${JSON.stringify(o)} is not an http(s) origin (scheme://host[:port]) or "*"`;
      }
    }
  }
  if (v.allowedCountries !== undefined) {
    if (!Array.isArray(v.allowedCountries)) return 'allowedCountries must be an array of country codes';
    if (v.allowedCountries.length > MAX_COUNTRIES) return `allowedCountries holds at most ${MAX_COUNTRIES} entries`;
    for (const c of v.allowedCountries) {
      if (typeof c !== 'string' || !(/^[A-Za-z]{2}$/.test(c) || c === '*')) {
        return `allowedCountries: ${JSON.stringify(c)} is not an ISO 3166-1 alpha-2 code or "*"`;
      }
    }
  }
  if (v.enableStrictOriginEnforcement !== undefined && typeof v.enableStrictOriginEnforcement !== 'boolean') {
    return 'enableStrictOriginEnforcement must be a boolean';
  }
  return null;
}

/** The stored shape of a valid policy (deduplicated, canonical case). null stays null. */
function normalizePlaybackRestrictionPolicy(v) {
  if (v === null || v === undefined) return null;
  const origins = [...new Set((v.allowedOrigins || []).map(normalizeOrigin).filter(Boolean))];
  const countries = [...new Set((v.allowedCountries || []).map((c) => (c === '*' ? '*' : c.toUpperCase())))];
  return {
    allowedOrigins: origins,
    allowedCountries: countries,
    enableStrictOriginEnforcement: v.enableStrictOriginEnforcement === true,
  };
}

/** Policy settings from the environment. */
function restrictionConfig(env = process.env) {
  const header = (env.LVS_PLAYBACK_COUNTRY_HEADER || DEFAULT_COUNTRY_HEADER).trim().toLowerCase();
  const missing = String(env.LVS_PLAYBACK_COUNTRY_MISSING || 'deny').trim().toLowerCase() === 'allow' ? 'allow' : 'deny';
  return { countryHeader: header || DEFAULT_COUNTRY_HEADER.toLowerCase(), countryMissing: missing, trust: trustFromEnv(env) };
}

/** True when the TCP peer is a proxy the deployment trusts (hop 0). */
function fromTrustedProxy(req, trust) {
  if (interPodHop.verify(req).verified) return true;
  if (!trust || !(trust.hops > 0)) return false;
  const peer = normalizeAddress((req.socket && req.socket.remoteAddress) || (req.connection && req.connection.remoteAddress) || '');
  if (!peer) return false;
  if (!trust.blockList) return true;
  return trust.blockList.check(peer, net.isIP(peer) === 6 ? 'ipv6' : 'ipv4');
}

/** The viewer's country from the edge header, or null when it cannot be trusted. */
function viewerCountry(req, config) {
  if (!fromTrustedProxy(req, config.trust)) return null;
  const raw = req.headers && req.headers[config.countryHeader];
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (typeof text !== 'string' || !/^[A-Za-z]{2}$/.test(text.trim())) return null;
  return text.trim().toUpperCase();
}

/**
 * Check a playback request against the channel's policy.
 * @returns {null | { status: number, code: string, error: string }} null when allowed
 */
function checkPlaybackRestriction(req, channel, config) {
  const policy = channel && channel.playbackRestrictionPolicy;
  if (!policy || typeof policy !== 'object') return null;
  const origins = Array.isArray(policy.allowedOrigins) ? policy.allowedOrigins : [];
  if (origins.length > 0 && !origins.includes('*')) {
    const header = req.headers && req.headers.origin;
    const origin = typeof header === 'string' && header ? normalizeOrigin(header) : null;
    // "null" is an opaque origin (sandboxed frame, file://): present, never allowed.
    if (header) {
      if (!origin || !origins.includes(origin)) {
        return { status: 403, code: 'ORIGIN_NOT_ALLOWED', error: 'Playback is not allowed from this origin' };
      }
    } else if (policy.enableStrictOriginEnforcement) {
      return { status: 403, code: 'ORIGIN_REQUIRED', error: 'Playback requires an allowed Origin' };
    }
  }
  const countries = Array.isArray(policy.allowedCountries) ? policy.allowedCountries : [];
  if (countries.length > 0 && !countries.includes('*')) {
    const cfg = config || restrictionConfig();
    const country = viewerCountry(req, cfg);
    if (!country) {
      if (cfg.countryMissing !== 'allow') {
        return { status: 403, code: 'COUNTRY_UNKNOWN', error: 'Playback is restricted by country and the viewer country is unknown' };
      }
    } else if (!countries.includes(country)) {
      return { status: 403, code: 'COUNTRY_NOT_ALLOWED', error: 'Playback is not allowed from this country' };
    }
  }
  return null;
}

module.exports = {
  validatePlaybackRestrictionPolicy,
  normalizePlaybackRestrictionPolicy,
  checkPlaybackRestriction,
  restrictionConfig,
  normalizeOrigin,
  viewerCountry,
  DEFAULT_COUNTRY_HEADER,
  POLICY_FIELDS,
};
