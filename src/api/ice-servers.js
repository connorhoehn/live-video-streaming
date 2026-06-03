// GET /api/ice-servers — emit the iceServers array the browser feeds to
// `new RTCPeerConnection({ iceServers })`.
//
// Topology this is built for: the browser does NOT dial mediasoup pods
// directly. Instead it dials coturn as a TURN *relay* sitting behind the
// same host-reachable address as the API ingress (e.g. local-ivs.test in
// dev, the public NLB DNS in prod), and coturn relays media into the
// cluster network to the announced pod address. This removes every
// host:port-to-pod kubectl port-forward and lets the same configuration
// shape work locally on Colima and in EC2 with different env values.
//
// Env contract (set per environment via overlays / Secret):
//   LVS_TURN_URL            base TURN URL, e.g. "turn:local-ivs.test:3478"
//                           (comma-separated for multiple endpoints). We
//                           expand into ?transport=udp + ?transport=tcp
//                           unless the URL already pins a transport.
//   LVS_TURN_STATIC_SECRET  shared HMAC secret matching coturn's
//                           `static-auth-secret`. When set together with
//                           LVS_TURN_URL we mint time-bound credentials per
//                           request following coturn's `use-auth-secret`
//                           (rfc5766-style) algorithm:
//                             username   = "<expiryEpoch>:<userId>"
//                             credential = base64(HMAC-SHA1(secret, username))
//   LVS_TURN_TTL_SECONDS    credential lifetime; default 7200 (2h).
//   ICE_TRANSPORT_POLICY    "all" (default) or "relay" (force-relay).
//
// Backward compat: legacy TURN_PUBLIC_URL / TURN_PUBLIC_USER /
// TURN_PUBLIC_PASS still produce a static-cred entry when LVS_TURN_URL is
// unset. STUN_PUBLIC_URL is preserved. When nothing is configured we
// return an empty list — the historical SFU-architecture default that the
// existing unit tests assume.
//
// Why use-auth-secret instead of long-term static users: coturn realm-bound
// users tend to get committed to manifests and rotate poorly. The HMAC scheme
// mints a fresh expiry-bound credential per browser fetch against a single
// secret stored in a k8s Secret — the same shape Twilio / Cloudflare TURN
// use and what every modern WebRTC stack expects for ephemeral credentials.

'use strict';

const crypto = require('crypto');

/**
 * Build an iceServers payload from process.env. Pure function — accepts the
 * env and an optional logger so tests can stub both.
 *
 * @param {object} opts
 * @param {NodeJS.ProcessEnv} [opts.env]    defaults to process.env
 * @param {number}            [opts.now]    epoch-ms; defaults to Date.now()
 * @param {string}            [opts.userId] identity to bake into the TURN
 *                                          username; default 'anon'
 * @param {{warn: Function}}  [opts.log]    structured logger
 * @returns {{iceServers: Array<object>, iceTransportPolicy: string}}
 */
function buildIceServersPayload({ env = process.env, now = Date.now(), userId = 'anon', log } = {}) {
  const servers = [];
  const turnUrl = env.LVS_TURN_URL || '';
  const turnSecret = env.LVS_TURN_STATIC_SECRET || '';
  const ttlSeconds = parseInt(env.LVS_TURN_TTL_SECONDS || '7200', 10);

  if (turnUrl && turnSecret) {
    // username encodes the expiry so coturn can validate stateless.
    const expiry = Math.floor(now / 1000) + ttlSeconds;
    const username = `${expiry}:${userId}`;
    const credential = crypto
      .createHmac('sha1', turnSecret)
      .update(username)
      .digest('base64');

    // Expand into explicit udp + tcp entries unless the URL pins a transport.
    // Browsers iterate the list in order; UDP first is the fast path, TCP is
    // the NAT/symmetric-firewall fallback.
    const urls = [];
    for (const raw of turnUrl.split(',').map((s) => s.trim()).filter(Boolean)) {
      if (raw.includes('?transport=')) {
        urls.push(raw);
      } else {
        urls.push(`${raw}?transport=udp`);
        urls.push(`${raw}?transport=tcp`);
      }
    }
    servers.push({ urls, username, credential });
  } else if (turnUrl && !turnSecret) {
    // Misconfiguration: surface a structured log so the operator sees it.
    // Fall through to legacy/empty so the response is still parseable JSON.
    if (log && typeof log.warn === 'function') {
      log.warn(
        { turnUrl: turnUrl.split('?')[0] },
        'LVS_TURN_URL set but LVS_TURN_STATIC_SECRET missing — TURN credentials cannot be minted'
      );
    }
  } else if (env.TURN_PUBLIC_URL) {
    servers.push({
      urls: env.TURN_PUBLIC_URL,
      username: env.TURN_PUBLIC_USER || '',
      credential: env.TURN_PUBLIC_PASS || ''
    });
  }

  if (env.STUN_PUBLIC_URL) {
    servers.push({ urls: env.STUN_PUBLIC_URL });
  }

  return {
    iceServers: servers,
    iceTransportPolicy: env.ICE_TRANSPORT_POLICY || 'all'
  };
}

/**
 * Express handler factory. Reads process.env at request time so a SIGHUP /
 * deployed env change is picked up without a process restart.
 *
 * @param {{log?: {warn: Function}}} [deps]
 * @returns {import('express').RequestHandler}
 */
function createIceServersHandler({ log } = {}) {
  return function iceServersHandler(req, res) {
    const userId =
      (req.user && (req.user.id || req.user.sub)) || 'anon';
    const payload = buildIceServersPayload({ userId, log });
    res.json(payload);
  };
}

module.exports = {
  buildIceServersPayload,
  createIceServersHandler,
};
