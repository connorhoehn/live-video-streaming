'use strict';

/**
 * Admission-gate 307 pickoff (D2 v1, hub#1366).
 *
 * Implements the two helpers the WHIP/WHEP saturation paths use to
 * choose between {old 503 path} and {new 307 pickoff path}:
 *
 *   - tryEmit307Pickoff(...)  — saturated owner's branch.
 *   - parsePickoffHeaders(req) — picker pod / owner-bypass parser.
 *   - computePickoffToken(arn, requestId, secret) — HMAC mint.
 *   - verifyPickoffToken(token, arn, requestId, secret) — constant-time check.
 *
 * The two saturation sites (src/api/channels/index.js for WHIP and
 * src/api/channels/whep.js for WHEP) call into this single helper so
 * the redirect rules + observability touchpoints stay in one place.
 */

const crypto = require('crypto');
const http = require('http');
const constants = require('../../utils/constants');
const clusterMetrics = require('../../observability/cluster-metrics');
const { pickLeastLoadedPeer } = require('../../cluster/placement');

const log = require('../../log').child({ subsystem: 'admission-pickoff' });

const HOPS_HEADER_LOWER = constants.PICKOFF_HOPS_HEADER.toLowerCase();
const TRAIL_HEADER_LOWER = constants.PICKOFF_TRAIL_HEADER.toLowerCase();
const TOKEN_HEADER_LOWER = constants.PICKOFF_TOKEN_HEADER.toLowerCase();

/**
 * HMAC-SHA256(`<arn>|<requestId>`) → hex string. Returns '' if any
 * required input is missing — callers should treat empty as
 * "cannot produce a valid token" and fall through to 503.
 */
function computePickoffToken(arn, requestId, secret) {
  if (!arn || !requestId || !secret) return '';
  return crypto
    .createHmac('sha256', secret)
    .update(`${arn}|${requestId}`)
    .digest('hex');
}

/**
 * Constant-time comparison of a supplied token against the expected
 * HMAC. Returns false on any malformed input (different length, empty,
 * non-hex) without leaking timing info.
 */
function verifyPickoffToken(token, arn, requestId, secret) {
  if (!token || typeof token !== 'string') return false;
  const expected = computePickoffToken(arn, requestId, secret);
  if (!expected) return false;
  if (token.length !== expected.length) return false;
  let a, b;
  try {
    a = Buffer.from(token, 'hex');
    b = Buffer.from(expected, 'hex');
  } catch (_) { return false; }
  if (a.length !== b.length || a.length === 0) return false;
  try { return crypto.timingSafeEqual(a, b); }
  catch (_) { return false; }
}

/**
 * Read the three pickoff headers off an inbound request.
 * Returns `{ hops, trail, token }` where:
 *   hops:  integer ≥ 0 (default 0 when header is absent/invalid)
 *   trail: array of nodeIds (default [])
 *   token: string (default '')
 */
function parsePickoffHeaders(req) {
  const h = (req && req.headers) || {};
  let hops = parseInt(h[HOPS_HEADER_LOWER], 10);
  if (!Number.isFinite(hops) || hops < 0) hops = 0;
  const rawTrail = h[TRAIL_HEADER_LOWER];
  const trail = typeof rawTrail === 'string' && rawTrail.length > 0
    ? rawTrail.split(',').map((s) => s.trim()).filter(Boolean)
    : [];
  const token = (typeof h[TOKEN_HEADER_LOWER] === 'string') ? h[TOKEN_HEADER_LOWER] : '';
  return { hops, trail, token };
}

/**
 * True iff the inbound request carries a valid pickoff token for
 * (arn, req.requestId). The saturated owner uses this to skip its
 * gate.acquire() — gate-bypass path.
 *
 * Defensive: when the feature flag is off, ALWAYS returns false (no
 * bypass) so accidentally-set headers can't sidestep the gate.
 */
function hasValidPickoffBypass(req, arn) {
  if (!constants.LVS_ADMISSION_PICKOFF_307) return false;
  const secret = constants.getPickoffSecret();
  if (!secret) return false;
  const { token } = parsePickoffHeaders(req);
  if (!token) return false;
  const requestId = req && req.requestId;
  if (!requestId) return false;
  return verifyPickoffToken(token, arn, requestId, secret);
}

/**
 * Choose a 307 target. Returns { ownerNodeId, target, trail, hops } or
 * null when no eligible peer was found (degraded → caller falls through
 * to 503). Side-effects: emits the failure-reason counter when null is
 * returned.
 *
 * scope: 'whip' | 'whep' (used only for failure-counter label).
 */
function _selectRedirectTarget({
  arn, scope, deps, req, channelRouter, selfNodeId,
}) {
  const hopsHeader = parsePickoffHeaders(req);
  const hops = hopsHeader.hops;
  const trail = hopsHeader.trail.slice();

  // Cap: we are the redirect ROOT only when hops === 0. Otherwise we're
  // a relay pod that's been picked off, and we should NOT 307 again
  // (the design is single-redirect; chain bouncing wastes hops).
  if (hops >= constants.MAX_PICKOFF_HOPS) {
    clusterMetrics.incAdmissionGate307Failed('max_hops');
    return null;
  }

  // Pull the cluster-wide load map. Empty / no gossip = degraded.
  const peerLoadGossip = deps.peerLoadGossip
    || (channelRouter && channelRouter.peerLoadGossip)
    || null;
  if (!peerLoadGossip || typeof peerLoadGossip.getPeerLoadMap !== 'function') {
    clusterMetrics.incAdmissionGate307Failed('gossip_empty');
    return null;
  }

  // peerLoadMap is fetched async. We can't `await` here cleanly without
  // making this helper async; do so — callers already run inside an
  // async handler. (The handler signature is already async.)
  // NOTE: this function returns a Promise.
  return peerLoadGossip.getPeerLoadMap().then((peerLoadMap) => {
    if (!peerLoadMap || peerLoadMap.size === 0) {
      clusterMetrics.incAdmissionGate307Failed('gossip_empty');
      return null;
    }
    // Build the alive-set filter when ClusterAdapter is wired so we
    // never 307 to a corpse (mirrors the dead-owner skip in
    // src/api/channels/index.js redirect middleware).
    let aliveNodeIds = null;
    const ca = deps._clusterAdapter || (channelRouter && channelRouter.clusterAdapter);
    if (ca && typeof ca.getAliveNodes === 'function') {
      try {
        aliveNodeIds = new Set(
          (ca.getAliveNodes() || []).map((n) => n && (n.id || n.nodeId)).filter(Boolean)
        );
      } catch (_) { aliveNodeIds = null; }
    }
    // Trail includes the saturated owner itself so a relay doesn't
    // bounce back to us.
    const trailWithSelf = trail.includes(selfNodeId) ? trail : trail.concat([selfNodeId]);

    // Pre-filter on admission-gate headroom AND alive-set. pickLeastLoadedPeer
    // only knows about cluster load (egress + sessions + CPU); the
    // admission-gate dimension and the dead-pod skip live here, since the
    // helper is intentionally shared with non-gate callers (D1 claim).
    //
    // Apply PICKOFF_MIN_HEADROOM_PCT to admission-gate utilization too:
    // a peer at >= (100 - minHeadroomPct)% inflight is too close to saturating
    // to be worth redirecting to. With default 25%, peers at >=75% utilization
    // are dropped — leaves room for the redirected request without immediately
    // re-saturating the picker.
    const minHeadroomPct = Math.max(0,
      Math.min(100, Number(constants.PICKOFF_MIN_HEADROOM_PCT) || 0));
    const inflightCeilingFrac = (100 - minHeadroomPct) / 100;
    const filteredMap = new Map();
    for (const [nodeId, entry] of peerLoadMap.entries()) {
      if (!nodeId || !entry) continue;
      if (aliveNodeIds && !aliveNodeIds.has(nodeId)) continue;
      const cap = Number(entry.admissionGateCapacity);
      const inflight = Number(entry.admissionGateInflight);
      if (Number.isFinite(cap) && cap > 0 && Number.isFinite(inflight)) {
        if (inflight >= cap * inflightCeilingFrac) continue;
      }
      filteredMap.set(nodeId, entry);
    }

    // `exclude` is the union of self + relay trail — pickLeastLoadedPeer
    // skips any nodeId in this Set. Using the existing `exclude` param
    // keeps the helper's signature small and shared with D1.
    const exclude = new Set(trailWithSelf);

    const selection = pickLeastLoadedPeer({
      peerLoadMap: filteredMap,
      exclude,
      minHeadroomPct: constants.PICKOFF_MIN_HEADROOM_PCT,
      freshnessMs: constants.PICKOFF_GOSSIP_FRESHNESS_MS,
    });
    if (!selection) {
      clusterMetrics.incAdmissionGate307Failed('no_eligible_peer');
      return null;
    }
    const target = selection.nodeId;
    // Defensive loop guard — the exclude Set should have already rejected
    // any trail member, so this fires only if pickLeastLoadedPeer is ever
    // refactored to lose its exclude semantics.
    /* istanbul ignore next — backstop for a contract regression we cannot trigger today */
    if (trail.includes(target)) {
      clusterMetrics.incAdmissionGate307Failed('loop_detected');
      return null;
    }
    return { target, hops, trail: trailWithSelf };
  }).catch((err) => {
    log.warn({ err: err && err.message, arn, scope }, 'pickoff target selection failed');
    clusterMetrics.incAdmissionGate307Failed('gossip_empty');
    return null;
  });
}

/**
 * Try to emit a 307 pickoff redirect from a saturated owner. Returns
 * `true` when a 307 was written to `res`; `false` when the caller
 * should fall through to its old 503 path.
 *
 * Side-effects: writes status/headers/body to `res` only when returning
 * true; emits the success counter + chain-length histogram in that
 * case. Failure paths only emit the failure-reason counter.
 *
 * scope: 'whip' | 'whep' — used to gate per-route sub-flag + as a
 * label on the success counter.
 */
async function tryEmit307Pickoff({
  scope, arn, req, res, deps,
}) {
  // Master flag. When off, never 307.
  if (!constants.LVS_ADMISSION_PICKOFF_307) {
    clusterMetrics.incAdmissionGate307Failed('flag_off');
    return false;
  }
  // Per-route sub-flag.
  if (scope === 'whip' && !constants.LVS_ADMISSION_PICKOFF_WHIP) {
    clusterMetrics.incAdmissionGate307Failed('flag_off');
    return false;
  }
  if (scope === 'whep' && !constants.LVS_ADMISSION_PICKOFF_WHEP) {
    clusterMetrics.incAdmissionGate307Failed('flag_off');
    return false;
  }
  // Secret REQUIRED. assertPickoffConfigValid runs at boot, but be
  // defensive in case unit tests flip the flag mid-process.
  const secret = constants.getPickoffSecret();
  if (!secret) {
    clusterMetrics.incAdmissionGate307Failed('secret_missing');
    return false;
  }
  // ChannelRouter is needed to resolve target → host:port for the
  // redirect URL.
  const channelRouter = deps.channelRouter
    || (deps.app && typeof deps.app.getChannelRouter === 'function'
          ? deps.app.getChannelRouter() : null);
  if (!channelRouter || typeof channelRouter.getOwnerHttpAddress !== 'function') {
    clusterMetrics.incAdmissionGate307Failed('no_router');
    return false;
  }
  const selfNodeId = channelRouter.nodeId || deps.nodeId || process.env.NODE_ID || null;
  if (!selfNodeId) {
    clusterMetrics.incAdmissionGate307Failed('no_router');
    return false;
  }

  const selection = await _selectRedirectTarget({
    arn, scope, deps, req, channelRouter, selfNodeId,
  });
  if (!selection) return false;

  const { target, hops, trail } = selection;
  const addr = channelRouter.getOwnerHttpAddress(target);
  if (!addr) {
    clusterMetrics.incAdmissionGate307Failed('no_eligible_peer');
    return false;
  }

  // Build the redirect Location. Keep the original path/query so the
  // picker pod sees the SAME WHIP/WHEP URL it would have served.
  const originalUrl = req.originalUrl || req.url || `/api/channels/${encodeURIComponent(arn)}/${scope}`;
  const location = `http://${addr.host}:${addr.port}${originalUrl}`;
  const nextHops = hops + 1;
  const nextTrail = trail.join(',');

  // Headers we need to set:
  //   Location, X-SFU-Pickoff-Hops, X-SFU-Pickoff-Trail.
  // The relay pod is the one that mints the token (it knows the
  // upstream owner's requestId after it re-issues the proxy hop) —
  // we do NOT stamp the token here. The relay's WHIP/WHEP handler
  // will detect the inbound hops>0 and compute the token before
  // proxying. See WHIP/WHEP handler "picker" branch.
  if (!res.headersSent) {
    res.setHeader('Location', location);
    res.setHeader(constants.PICKOFF_HOPS_HEADER, String(nextHops));
    res.setHeader(constants.PICKOFF_TRAIL_HEADER, nextTrail);
    // X-SFU-Pickoff-From — pinpoints THIS pod as the redirector. Useful
    // for tracing chained pickoffs in logs without parsing the full trail.
    res.setHeader('X-SFU-Pickoff-From', selfNodeId);
    res.setHeader('Retry-After', '0');
    res.status(307)
      .type('application/json')
      .send(JSON.stringify({
        error: 'admission gate saturated — redirect',
        redirectTo: target,
        hops: nextHops,
      }));
  }
  clusterMetrics.incAdmissionGate307(target, scope);
  clusterMetrics.observeAdmissionGateRedirectChainLength(nextHops);
  if (req.log) {
    req.log.info({
      arn, target, hops: nextHops, trail: nextTrail, scope,
    }, 'admission-gate saturated — emitting 307 pickoff');
  } else {
    log.info({ arn, target, hops: nextHops, scope }, 'admission-gate saturated — 307');
  }
  return true;
}

/**
 * Picker-pod path: this pod received a WHIP/WHEP with hops>0, meaning a
 * saturated owner 307'd to us. Instead of going through ChannelRouter's
 * generic proxy (which doesn't propagate `traceparent` and doesn't mint
 * the pickoff token), forward the request to the owner pod directly
 * with:
 *   - traceparent propagation (so req.requestId matches on the owner)
 *   - X-SFU-Pickoff-Token header (HMAC of arn|requestId)
 *   - X-SFU-Pickoff-Hops / Trail propagation (for cap + loop guard)
 *   - X-Sfu-Proxied: 1 (so the owner's ownership middleware doesn't
 *     bounce the hop back through its own redirect)
 *
 * Owner pod's saturation site sees the valid token + bypasses gate.
 *
 * Resolves once the upstream response has streamed back. Never throws —
 * any error becomes a 502 on `res`. Returns true on success, false if
 * pre-flight failed (no router / no owner) so the caller can choose to
 * fall through to local handling.
 */
async function proxyWithPickoffToken({ scope, arn, req, res, deps }) {
  const channelRouter = deps.channelRouter
    || (deps.app && typeof deps.app.getChannelRouter === 'function'
          ? deps.app.getChannelRouter() : null);
  if (!channelRouter || typeof channelRouter.getOwnerNodeId !== 'function') {
    return false;
  }
  let ownerNodeId = null;
  try { ownerNodeId = await channelRouter.getOwnerNodeId(arn); }
  catch (err) {
    if (req.log) req.log.warn({ err: err && err.message }, 'pickoff: getOwnerNodeId failed');
    return false;
  }
  if (!ownerNodeId) return false;
  const addr = typeof channelRouter.getOwnerHttpAddress === 'function'
    ? channelRouter.getOwnerHttpAddress(ownerNodeId)
    : null;
  if (!addr) return false;

  const secret = constants.getPickoffSecret();
  const requestId = req.requestId;
  const token = computePickoffToken(arn, requestId, secret);
  if (!token) {
    if (req.log) req.log.warn({ arn }, 'pickoff: cannot mint token (secret/requestId missing)');
    return false;
  }

  const { hops, trail } = parsePickoffHeaders(req);
  const originalUrl = req.originalUrl || req.url || `/api/channels/${encodeURIComponent(arn)}/${scope}`;

  const headers = {
    'X-Sfu-Proxied': '1',
    [constants.PICKOFF_TOKEN_HEADER]: token,
    [constants.PICKOFF_HOPS_HEADER]: String(hops),
    [constants.PICKOFF_TRAIL_HEADER]: trail.join(','),
  };
  // Propagate traceparent so the owner's traceContext middleware
  // derives the SAME req.requestId we minted the token for. Without
  // this the owner generates a fresh traceparent and verifyPickoffToken
  // fails.
  if (req.traceparent) headers['traceparent'] = req.traceparent;
  else if (req.headers && req.headers['traceparent']) headers['traceparent'] = req.headers['traceparent'];
  if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
  if (req.headers['authorization']) headers['Authorization'] = req.headers['authorization'];
  if (req.headers['idempotency-key']) headers['Idempotency-Key'] = req.headers['idempotency-key'];
  if (req.headers['if-match']) headers['If-Match'] = req.headers['if-match'];

  if (req.log) {
    req.log.info({ arn, ownerNodeId, hops, scope, host: addr.host, port: addr.port },
      'pickoff: proxying to owner with bypass token');
  }

  return new Promise((resolve) => {
    let settled = false;
    const settle = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    let upstream;
    try {
      upstream = http.request({
        host: addr.host,
        port: addr.port,
        path: originalUrl,
        method: req.method,
        headers,
        timeout: 15000,
      }, (up) => {
        if (!res.headersSent) {
          res.status(up.statusCode || 502);
          for (const [k, v] of Object.entries(up.headers)) {
            if (k === 'connection' || k === 'transfer-encoding') continue;
            try { res.setHeader(k, v); } catch (_) {}
          }
        }
        up.on('end', () => settle(true));
        up.on('error', () => settle(false));
        up.pipe(res);
      });
    } catch (err) {
      if (req.log) req.log.error({ err: err.message }, 'pickoff: http.request threw');
      if (!res.headersSent) res.status(502).type('text/plain').send('pickoff proxy setup failed');
      return settle(false);
    }
    upstream.on('timeout', () => {
      try { upstream.destroy(); } catch (_) {}
      if (!res.headersSent) res.status(504).type('text/plain').send('pickoff upstream timeout');
      settle(false);
    });
    upstream.on('error', (e) => {
      if (req.log) req.log.error({ err: e.message }, 'pickoff: upstream error');
      if (!res.headersSent) res.status(502).type('text/plain').send(e.message);
      settle(false);
    });
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      let payload = null;
      if (typeof req.body === 'string') payload = req.body;
      else if (Buffer.isBuffer(req.body)) payload = req.body;
      else if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
        payload = JSON.stringify(req.body);
        if (!headers['Content-Type']) {
          try { upstream.setHeader && upstream.setHeader('Content-Type', 'application/json'); } catch (_) {}
        }
      }
      if (payload != null) upstream.write(payload);
    }
    upstream.end();
  });
}

module.exports = {
  computePickoffToken,
  verifyPickoffToken,
  parsePickoffHeaders,
  hasValidPickoffBypass,
  tryEmit307Pickoff,
  proxyWithPickoffToken,
  // Re-export the boot-time config validator so callers (and tests) can
  // reach it from the pickoff module — the underlying implementation
  // lives on constants.js, but the natural home for discovery is here.
  assertPickoffConfigValid: constants.assertPickoffConfigValid,
};
