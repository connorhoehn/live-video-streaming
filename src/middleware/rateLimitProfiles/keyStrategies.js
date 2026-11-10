'use strict';

/**
 * Key strategies for rate limiting. Each is `async (req, ctx) => bucket`
 * where `bucket` is `{ key, kind }` or null ("this gate does not apply").
 *
 *   ctx.address      client address (clientAddress.js, proxy-trust aware)
 *   ctx.identity()   memoised verified identity (identity.js)
 *
 * `kind` is 'identity' (keyed on a verified credential), 'address' (keyed on
 * the client address: no credential, or one that failed verification) or
 * 'transport'. Only verified identities ever produce an identity key; claims
 * read from an unverified token are never used.
 */

function _arn(req) {
  if (!req.params || !req.params.arn) return null;
  try { return decodeURIComponent(req.params.arn); } catch (_) { return req.params.arn; }
}

async function _verifiedId(ctx) {
  const who = await ctx.identity();
  return who && who.id ? who.id : null;
}

/** `ip` — client address only (legacy-ip profile). */
async function ipStrategy(req, ctx) {
  return { key: `ip:${ctx.address}`, kind: 'address' };
}

/**
 * `identity` — the verified identity, else the client address. Used for the
 * control-plane routes (token minting, SendEvent, bans, taps, compose, key
 * rotation, channel and session lifecycle).
 */
async function identityStrategy(req, ctx) {
  const id = await _verifiedId(ctx);
  if (id) return { key: `id:${id}`, kind: 'identity' };
  return { key: `ip:${ctx.address}`, kind: 'address' };
}

/**
 * `arn+identity` — WHEP create and warm WHIP. Per (channel, verified
 * identity), so each tab or viewer of a channel gets its own bucket; without
 * a verified identity, per (channel, client address).
 */
async function arnIdentityStrategy(req, ctx) {
  const arn = _arn(req);
  if (!arn) return identityStrategy(req, ctx);
  const id = await _verifiedId(ctx);
  if (id) return { key: `warm:${arn}:${id}`, kind: 'identity' };
  return { key: `cold:${arn}:${ctx.address}`, kind: 'address' };
}

/**
 * `cold-or-warm` — the WHIP cold gate. Skips requests with a verified
 * identity (the warm gate, mounted next, limits those); everything else is
 * limited per client address.
 */
async function coldOrWarmStrategy(req, ctx) {
  const id = await _verifiedId(ctx);
  if (id) return null;
  return { key: `cold-whip:${ctx.address}`, kind: 'address' };
}

/**
 * `transportId` — WHEP PATCH (trickle / ICE restart) and layer switches.
 * Per transport, so one tab's ICE restarts do not hold back its neighbours.
 * Transport ids are server-minted UUIDs and the route rejects unknown ones
 * without crypto; the route profile adds a per-address ceiling so a client
 * cycling made-up ids is still bounded.
 */
async function transportIdStrategy(req, ctx) {
  const tid = req.params && req.params.transportId;
  if (!tid) return ipStrategy(req, ctx);
  return { key: `tid:${tid}`, kind: 'transport' };
}

const strategies = {
  ip: ipStrategy,
  identity: identityStrategy,
  'arn+identity': arnIdentityStrategy,
  'cold-or-warm': coldOrWarmStrategy,
  transportId: transportIdStrategy,
};

function getStrategy(name) {
  return strategies[name] || null;
}

module.exports = { strategies, getStrategy };
