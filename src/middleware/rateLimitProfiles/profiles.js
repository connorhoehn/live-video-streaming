'use strict';

/**
 * Named rate-limit profiles per Agent 1 audit.
 *
 * A profile is a bundle of per-route limits. Routes:
 *   whip.cold    — WHIP create without a JWT (real DoS vector)
 *   whip.warm    — WHIP create with a JWT (authenticated session)
 *   whip.patch   — WHIP PATCH (ICE restart) — keyed per-transport
 *   whep.create  — WHEP POST (subscribe)
 *   whep.patch   — WHEP PATCH (trickle)
 *
 * Resolution at request time:
 *   1) per-channel `channel.rateLimitProfile` field (parallel to
 *      `recordingConfiguration`)
 *   2) per-tenant override from JWT `accountId` claim (future)
 *   3) env `RATE_LIMIT_PROFILE`
 *   4) `production` default
 *
 * Anti-pattern reminder: do NOT pick `off` in production. Use
 * `hangout-dev` for local multi-tab testing — same code path runs in
 * dev and prod, so the gate is exercised both places.
 */

// Convention for `key` values: matches the strategy names in
// keyStrategies.js. `null` max means unlimited (no gate); a
// missing route entry means inherit the production default.

const production = {
  name: 'production',
  routes: {
    'whip.cold':  { windowMs: 60_000, max: 10,  key: 'cold-or-warm',
                    message: 'Too many WHIP publish attempts. Please wait before trying again.' },
    'whip.warm':  { windowMs: 60_000, max: 30,  key: 'arn+mid',
                    message: 'Too many WHIP publish attempts for this session.' },
    'whip.patch': { windowMs: 10_000, max: 5,   key: 'transportId',
                    message: 'Too many ICE restart attempts. Please wait.' },
    // WHIP DELETE: deliberately ungated. Throttling teardown leaks
    // transports + producers; the cluster-wide gauges hard-stop
    // resource use elsewhere.
    'whep.create': { windowMs: 60_000, max: 60,  key: 'arn+mid',
                     message: 'Too many WHEP subscribe attempts for this session.' },
    'whep.patch':  { windowMs: 10_000, max: 20,  key: 'transportId',
                     message: 'Too many trickle attempts.' },
  },
  exempt: { adminToken: true, internalProxy: true },
};

// Hangout-dev: same key strategies as production but with the maxes
// bumped 10x so a local 10-tab stress test on `localhost` doesn't
// 429 itself. Keep the gates wired so the code path still runs.
const hangoutDev = {
  name: 'hangout-dev',
  routes: {
    'whip.cold':   { windowMs: 60_000, max: 100, key: 'cold-or-warm', message: production.routes['whip.cold'].message },
    'whip.warm':   { windowMs: 60_000, max: 300, key: 'arn+mid',      message: production.routes['whip.warm'].message },
    'whip.patch':  { windowMs: 10_000, max: 50,  key: 'transportId',  message: production.routes['whip.patch'].message },
    'whep.create': { windowMs: 60_000, max: 600, key: 'arn+mid',      message: production.routes['whep.create'].message },
    'whep.patch':  { windowMs: 10_000, max: 200, key: 'transportId',  message: production.routes['whep.patch'].message },
  },
  exempt: { adminToken: true, internalProxy: true },
};

// Legacy-IP: the pre-v3.1 behavior. Single IP-keyed gate per route
// with the original 5/30 maxes. Kept so a regression revert is one
// env flip, not a code redeploy.
const legacyIp = {
  name: 'legacy-ip',
  routes: {
    'whip.cold':   { windowMs: 60_000, max: 5,  key: 'ip', message: production.routes['whip.cold'].message },
    'whip.warm':   { windowMs: 60_000, max: 5,  key: 'ip', message: production.routes['whip.warm'].message },
    'whip.patch':  null, // legacy didn't gate PATCH separately
    'whep.create': { windowMs: 60_000, max: 30, key: 'ip', message: production.routes['whep.create'].message },
    'whep.patch':  null,
  },
  exempt: { adminToken: true, internalProxy: true },
};

// Internal-test profile — all gates fully open. ONLY for the test
// suite's per-route tests that need to bypass the limiter to exercise
// other code paths.
const internalTest = {
  name: 'internal-test',
  routes: {
    'whip.cold':   { windowMs: 60_000, max: Number.MAX_SAFE_INTEGER, key: 'ip' },
    'whip.warm':   { windowMs: 60_000, max: Number.MAX_SAFE_INTEGER, key: 'ip' },
    'whip.patch':  null,
    'whep.create': { windowMs: 60_000, max: Number.MAX_SAFE_INTEGER, key: 'ip' },
    'whep.patch':  null,
  },
  exempt: { adminToken: true, internalProxy: true },
};

const profiles = { production, 'hangout-dev': hangoutDev, 'legacy-ip': legacyIp, 'internal-test': internalTest };

/**
 * Resolve the profile for a request. Layered: per-channel → tenant →
 * env → default. Channel-level lookup happens earlier in the request
 * pipeline (the channelStore is hot at this point); the resolver
 * accepts a pre-fetched channel object to avoid a redundant lookup.
 */
function resolveProfile({ channel, envName } = {}) {
  if (channel && channel.rateLimitProfile && profiles[channel.rateLimitProfile]) {
    return profiles[channel.rateLimitProfile];
  }
  const envChoice = envName || process.env.RATE_LIMIT_PROFILE;
  if (envChoice && profiles[envChoice]) return profiles[envChoice];
  return production;
}

module.exports = { profiles, resolveProfile, production, hangoutDev, legacyIp, internalTest };
