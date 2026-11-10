'use strict';

/**
 * Named rate-limit profiles. A profile is a bundle of per-route limits plus
 * the exemption policy. Pick one with RATE_LIMIT_PROFILE (default
 * `production`); `channel.rateLimitProfile` overrides it when a caller
 * passes the channel to resolveProfile.
 *
 * Route entry: { windowMs, max, key, message, addressMax?, ceiling? }
 *   windowMs / max  sliding window: at most `max` requests per `windowMs`
 *   key             key strategy name (keyStrategies.js)
 *   addressMax      limit used instead of `max` when the request is keyed on
 *                   the client address, i.e. it carried no credential or one
 *                   that failed verification. Lets a route be generous to a
 *                   verified caller and strict to anonymous / failing ones.
 *   ceiling         { windowMs, max }: an extra per-client-address limit
 *                   checked before the keyed bucket, for routes keyed on
 *                   something the client chooses (transport ids).
 * `null` disables the gate for that route in that profile.
 *
 * exempt.serverCredentials: requests whose Bearer is ADMIN_TOKEN, OPS_TOKEN
 * or LVS_SERVICE_TOKEN skip the gate. Those are trusted backends: platform-api
 * calls with them on behalf of every user, so a per-credential bucket would
 * throttle the whole platform as one client. Its own users are its to limit.
 *
 * Anti-pattern reminder: do NOT ship `internal-test` anywhere. Use
 * `hangout-dev` for local multi-tab testing.
 */

const MINUTE = 60_000;

const MESSAGES = Object.freeze({
  'whip.cold': 'Too many WHIP publish attempts. Please wait before trying again.',
  'whip.warm': 'Too many WHIP publish attempts for this session.',
  'whep.create': 'Too many WHEP subscribe attempts for this session.',
  'whep.patch': 'Too many trickle or layer requests for this transport.',
  'token.participant': 'Too many participant token requests.',
  'token.playback': 'Too many playback token requests.',
  'token.chat': 'Too many chat token requests.',
  'chat.event': 'Too many chat events.',
  'chat.ban': 'Too many ban requests.',
  'tap.create': 'Too many tap requests.',
  'recording.compose': 'Too many compose requests.',
  'key.rotate': 'Too many key rotation requests.',
  'channel.create': 'Too many channel create requests.',
  'channel.delete': 'Too many channel delete requests.',
  'session.lifecycle': 'Too many session requests.',
  'timed.metadata': 'Too many timed-metadata requests.',
  'clip.create': 'Too many clip requests.',
  'participant.read': 'Too many participant list requests.',
  'participant.control': 'Too many publish revoke or grant requests.',
});

// Failed or missing credentials on a credentialed route: 30 a minute per
// address leaves room for a client retrying with a refreshed token and stops
// a client brute-forcing a shared secret or spraying forged tokens.
const ANON = 30;

/*
 * Production limits and what each is based on.
 *
 * whip.cold      10/min per address. Unauthenticated WHIP is refused by auth;
 *                10 covers an encoder retrying with a mistyped key.
 * whip.warm      30/min per (channel, identity). A publisher reconnecting
 *                (network flap, tab reload) re-POSTs a few times a minute.
 * whep.create    60/min per (channel, identity) or (channel, address) for
 *                public channels: one subscribe per tile plus reconnects.
 * whep.patch     20 per 10s per transport: a browser trickles roughly 5-15
 *                candidates per gathering round and re-trickles on ICE
 *                restart; layer switches follow tile resizes. Ceiling
 *                1200/min per address bounds made-up transport ids while
 *                leaving room for ~100 viewers behind one NAT joining at once.
 * token.participant 600/min per identity. platform-api mints one per joining
 *                tab with the channel's stream key, so this is a per-channel
 *                join rate (10/s); an RS256 sign is ~1-2 ms, so the cap
 *                bounds one channel to ~2% of a core.
 * token.playback 600/min per identity: same signing cost and per-channel
 *                minting pattern as participant tokens.
 * token.chat     ADMIN_TOKEN only (exempt); the gate limits failed attempts.
 * chat.event     600/min per identity: 10/s, the AWS IVS Chat SendEvent
 *                default rate this API mirrors.
 * chat.ban       300/min per identity: a moderator clearing a raid through
 *                tooling bans a few hundred accounts in a minute.
 * tap.create     10/min per identity: each tap opens a PlainTransport and may
 *                start an ffmpeg transcode; real use is a handful per stream.
 * recording.compose 5/min per identity: each spawns an ffmpeg composition of
 *                every leg; callers compose once per recording.
 * key.rotate     5/min per identity: an operator action, rare by nature.
 * channel.create / channel.delete / session.lifecycle: ops or service
 *                credentials only (exempt), so in practice these gate failed
 *                attempts per address; 60/min for any other verified caller.
 * timed.metadata 300/min per identity: the stream-key holder's whole budget
 *                for the channel is 5/s (the AWS IVS PutMetadata quota, also
 *                enforced per channel by the queue), i.e. 300 a minute.
 * clip.create    10/min per identity: each clip runs an ffmpeg trim of a
 *                recording; real use is a handful per stream.
 * participant.read 300/min per identity: ListParticipants reads every stored
 *                participant of the channel from Redis (up to
 *                LVS_PARTICIPANTS_MAX); a roster UI polling every few seconds
 *                from a few tabs stays far below it.
 * participant.control 300/min per identity: revoke / grant publishing, a
 *                moderator action; the same budget as chat bans.
 */
const production = {
  name: 'production',
  routes: {
    'whip.cold':   { windowMs: MINUTE, max: 10, key: 'cold-or-warm' },
    'whip.warm':   { windowMs: MINUTE, max: 30, key: 'arn+identity' },
    // WHIP DELETE, WHEP DELETE and tap DELETE are deliberately ungated:
    // throttling teardown leaks transports and producers.
    'whep.create': { windowMs: MINUTE, max: 60, key: 'arn+identity' },
    'whep.patch':  { windowMs: 10_000, max: 20, key: 'transportId',
                     ceiling: { windowMs: MINUTE, max: 1200 } },
    'token.participant': { windowMs: MINUTE, max: 600, addressMax: ANON, key: 'identity' },
    'token.playback':    { windowMs: MINUTE, max: 600, addressMax: ANON, key: 'identity' },
    'token.chat':        { windowMs: MINUTE, max: 60,  addressMax: ANON, key: 'identity' },
    'chat.event':        { windowMs: MINUTE, max: 600, addressMax: ANON, key: 'identity' },
    'chat.ban':          { windowMs: MINUTE, max: 300, addressMax: ANON, key: 'identity' },
    'tap.create':        { windowMs: MINUTE, max: 10,  addressMax: 10,   key: 'identity' },
    'recording.compose': { windowMs: MINUTE, max: 5,   addressMax: 10,   key: 'identity' },
    'key.rotate':        { windowMs: MINUTE, max: 5,   addressMax: 10,   key: 'identity' },
    'channel.create':    { windowMs: MINUTE, max: 60,  addressMax: ANON, key: 'identity' },
    'channel.delete':    { windowMs: MINUTE, max: 60,  addressMax: ANON, key: 'identity' },
    'session.lifecycle': { windowMs: MINUTE, max: 60,  addressMax: ANON, key: 'identity' },
    'timed.metadata':    { windowMs: MINUTE, max: 300, addressMax: ANON, key: 'identity' },
    'clip.create':       { windowMs: MINUTE, max: 10,  addressMax: 10,   key: 'identity' },
    'participant.read':    { windowMs: MINUTE, max: 300, addressMax: ANON, key: 'identity' },
    'participant.control': { windowMs: MINUTE, max: 300, addressMax: ANON, key: 'identity' },
  },
  exempt: { serverCredentials: true },
};

for (const [name, cfg] of Object.entries(production.routes)) cfg.message = MESSAGES[name];

function scaled(profile, name, factor) {
  const routes = {};
  for (const [route, cfg] of Object.entries(profile.routes)) {
    if (!cfg) { routes[route] = null; continue; }
    routes[route] = {
      ...cfg,
      max: cfg.max * factor,
      ...(cfg.addressMax ? { addressMax: cfg.addressMax * factor } : {}),
      ...(cfg.ceiling ? { ceiling: { ...cfg.ceiling, max: cfg.ceiling.max * factor } } : {}),
    };
  }
  return { name, routes, exempt: { ...profile.exempt } };
}

// Hangout-dev: production key strategies with every limit 10x, so a local
// 10-tab stress test on localhost (one address, often no proxy) does not 429
// itself while the gates still run.
const hangoutDev = scaled(production, 'hangout-dev', 10);

// Legacy-IP: the behaviour before identity keying. Address-keyed WHIP/WHEP
// gates with the original 5/30 maxes and no gates on the routes that had
// none, so reverting is one env flip rather than a redeploy.
const legacyIp = {
  name: 'legacy-ip',
  routes: {
    'whip.cold':   { windowMs: MINUTE, max: 5,  key: 'ip', message: MESSAGES['whip.cold'] },
    'whip.warm':   { windowMs: MINUTE, max: 5,  key: 'ip', message: MESSAGES['whip.warm'] },
    'whep.create': { windowMs: MINUTE, max: 30, key: 'ip', message: MESSAGES['whep.create'] },
  },
  exempt: { serverCredentials: true },
};

// Internal-test: every gate open. Only for test suites that need to bypass
// the limiter to exercise other code paths.
const internalTest = { name: 'internal-test', routes: {}, exempt: { serverCredentials: true } };

for (const route of Object.keys(production.routes)) {
  if (!(route in legacyIp.routes)) legacyIp.routes[route] = null;
  internalTest.routes[route] = null;
}

const profiles = { production, 'hangout-dev': hangoutDev, 'legacy-ip': legacyIp, 'internal-test': internalTest };

/** Route names every profile defines (null = gate off in that profile). */
const ROUTES = Object.freeze(Object.keys(production.routes));

/**
 * Resolve the profile: channel override → env (RATE_LIMIT_PROFILE) →
 * production.
 */
function resolveProfile({ channel, envName } = {}) {
  if (channel && channel.rateLimitProfile && profiles[channel.rateLimitProfile]) {
    return profiles[channel.rateLimitProfile];
  }
  const envChoice = envName || process.env.RATE_LIMIT_PROFILE;
  if (envChoice && profiles[envChoice]) return profiles[envChoice];
  return production;
}

module.exports = { profiles, resolveProfile, production, hangoutDev, legacyIp, internalTest, ROUTES };
