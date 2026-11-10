exports.NODE_ID = process.env.NODE_ID || 'sfu1';

// HTTP response header names used by the channel-router endpoints
// (/api/route/:arn, /api/cluster/topology). Centralized so the
// SDK/gateway and the route handlers can match on a single string.
exports.LVS_OWNER_NODE_HEADER = 'X-LVS-Owner-Node';
exports.LVS_LEASE_EXPIRES_HEADER = 'X-LVS-Lease-Expires';
exports.SFU_NODE_HEADER = 'X-SFU-Node';
exports.SFU_OWNER_HEADER = 'X-Sfu-Owner';

// Cross-origin headers the SFU writes that the gateway/SDK must be able
// to read. Mounted in app.js via `cors({ exposedHeaders })`. Missing any
// of these silently strips the header from cross-origin JS (browsers
// receive but hide the value) — the original ghost-participant bug was
// Location/ETag being dropped here. New headers added below must also
// land in this list or the corresponding client codepath dies silently.
exports.CORS_EXPOSED_HEADERS = [
  'Location',
  'ETag',
  'Retry-After',
  exports.SFU_NODE_HEADER,
  exports.SFU_OWNER_HEADER,
  exports.LVS_OWNER_NODE_HEADER,
  exports.LVS_LEASE_EXPIRES_HEADER,
  // Pagination and truncation markers on list responses.
  'X-LVS-Next-Token',
  'X-LVS-Truncated',
  'X-LVS-Participants-Truncated',
];

// End-to-end request headers a pod forwards when it relays a request to a
// peer (owner proxy, pickoff relay, legacy signaling proxy, /api/proxy):
// everything the channel/recording handlers read (grep `req.headers[` under
// src/api and src/auth), conditional-request and idempotency headers (WHEP
// ICE restart keys on If-Match, WHEP layer preference on Prefer-Layer), and
// trace context. Lower-case, as Node presents inbound header names.
// Hop-by-hop headers and inter-pod hop markers are never in this list: the
// forwarding pod signs its own (src/cluster/interPodHop.js).
// All four forwarders (src/api/proxy.js among them) import this list, so they
// cannot drift.
exports.FORWARDED_REQUEST_HEADERS = Object.freeze([
  'content-type',
  'authorization',
  'range',
  'if-match',
  'if-none-match',
  'idempotency-key',
  'traceparent',
  'tracestate',
  'prefer-layer',
  'x-sfu-direct',
  'accept',
  'user-agent',
  (process.env.OTLP_HEAD_SAMPLE_HEADER || 'x-trace-sample').toLowerCase(),
]);

/**
 * Headers for a relayed request: the FORWARDED_REQUEST_HEADERS present on
 * `req` (lower-case names) plus `x-forwarded-for` extended with this hop's
 * peer address, so the receiving pod still sees the client address (rate
 * limits, logs; trusted only per RATE_LIMIT_TRUSTED_HOPS/_PROXIES).
 */
exports.forwardedRequestHeaders = function forwardedRequestHeaders(req) {
  const out = {};
  const inbound = (req && req.headers) || {};
  for (const name of exports.FORWARDED_REQUEST_HEADERS) {
    const v = inbound[name];
    if (v !== undefined && v !== null && v !== '') out[name] = v;
  }
  const peer = req && req.socket && req.socket.remoteAddress;
  const xff = inbound['x-forwarded-for'];
  if (xff || peer) out['x-forwarded-for'] = [xff, peer].filter(Boolean).join(', ');
  return out;
};

// Placement-aware claim (D1) — hub#1365. Constants baked in 2026-06-09;
// LVS_PLACEMENT_AWARE_CLAIM / LVS_PLACEMENT_MAX_HOPS / LVS_PLACEMENT_REDIRECT_MARGIN
// env flags deleted. Tune in code, not at deploy time.
exports.PLACEMENT_HOP_HEADER = 'X-Sfu-Placement-Hop';
exports.REDIRECT_MARGIN = 0.15;
exports.MAX_PLACEMENT_HOPS = 1;

// Admission-gate 307 pickoff (D2 v1, hub#1366) -----------------------------
//
// When a pod's AdmissionGate is saturated, instead of returning 503
// Retry-After we redirect the client with 307 to a known-headroom peer
// selected from peer-load gossip. That peer proxies to the original
// owner with a signed pickoff token so the owner admits the request
// without consuming a gate slot. Saturation rotates onto idle replicas
// instead of trapping clients in a retry storm on the saturated owner.
//
// Headers (all lowercase on the wire; Node normalizes):
//   X-SFU-Pickoff-Hops   — integer, incremented per hop, default cap = 2.
//   X-SFU-Pickoff-Trail  — comma-joined nodeIds visited so far (loop guard).
//   X-SFU-Pickoff-Token  — hex HMAC-SHA256(`<arn>|<requestId>`) with
//                          LVS_PICKOFF_SECRET; gate-bypass credential.
//
// Flags:
//   LVS_ADMISSION_PICKOFF_307   — master kill-switch (default off).
//   LVS_ADMISSION_PICKOFF_WHIP  — per-route override (default true when master on).
//   LVS_ADMISSION_PICKOFF_WHEP  — per-route override (default true when master on).
//   LVS_PICKOFF_SECRET          — HMAC key, REQUIRED when master flag is on
//                                 (boot throws if missing).
//
// Tunables:
//   MAX_PICKOFF_HOPS            — hops cap (default 2). After this the
//                                 saturated pod falls through to 503.
//   PICKOFF_MIN_HEADROOM_PCT    — a peer is eligible only if its
//                                 cpuPct ≤ (100 - PICKOFF_MIN_HEADROOM_PCT).
//                                 Default 25 → cpuPct ≤ 75 to be eligible.
//   PICKOFF_GOSSIP_FRESHNESS_MS — peer-load entries older than this are
//                                 ignored as stale. Default 15s.
const _intEnv = (name, fallback) => {
  const v = parseInt(process.env[name], 10);
  return Number.isFinite(v) && v >= 0 ? v : fallback;
};
const _boolEnv = (name, fallback) => {
  const raw = process.env[name];
  if (raw == null || raw === '') return fallback;
  return raw === '1' || raw === 'true' || raw === 'yes';
};

exports.PICKOFF_HOPS_HEADER = 'X-SFU-Pickoff-Hops';
exports.PICKOFF_TRAIL_HEADER = 'X-SFU-Pickoff-Trail';
exports.PICKOFF_TOKEN_HEADER = 'X-SFU-Pickoff-Token';

exports.LVS_ADMISSION_PICKOFF_307 = _boolEnv('LVS_ADMISSION_PICKOFF_307', false);
// Per-route sub-flags default to the master flag's value when the master
// is on, but can be turned OFF individually (e.g. enable WHIP only while
// soaking). When master is off, both routes are forced off regardless.
exports.LVS_ADMISSION_PICKOFF_WHIP =
  exports.LVS_ADMISSION_PICKOFF_307 && _boolEnv('LVS_ADMISSION_PICKOFF_WHIP', true);
exports.LVS_ADMISSION_PICKOFF_WHEP =
  exports.LVS_ADMISSION_PICKOFF_307 && _boolEnv('LVS_ADMISSION_PICKOFF_WHEP', true);

exports.MAX_PICKOFF_HOPS = _intEnv('MAX_PICKOFF_HOPS', 2);
exports.PICKOFF_MIN_HEADROOM_PCT = _intEnv('PICKOFF_MIN_HEADROOM_PCT', 25);
exports.PICKOFF_GOSSIP_FRESHNESS_MS = _intEnv('PICKOFF_GOSSIP_FRESHNESS_MS', 15000);

// Pickoff HMAC secret. REQUIRED when LVS_ADMISSION_PICKOFF_307 is on —
// without it the owner-side gate-bypass path can't validate tokens, and
// the 307 hops would degrade to plain 503s anyway. Resolved lazily via
// getter so unit tests that don't enable the feature flag can require
// this module without exporting an env var.
exports.getPickoffSecret = function getPickoffSecret() {
  return process.env.LVS_PICKOFF_SECRET || '';
};

// Boot-time validation hook. Called from app.js after constants load —
// throws when the feature flag is on but no secret is configured, so
// the pod fails fast rather than silently 503-ing every saturated
// request.
exports.assertPickoffConfigValid = function assertPickoffConfigValid() {
  if (exports.LVS_ADMISSION_PICKOFF_307 && !exports.getPickoffSecret()) {
    throw new Error(
      'LVS_ADMISSION_PICKOFF_307=true but LVS_PICKOFF_SECRET is unset — ' +
      'set the shared HMAC secret on every pod or disable the feature flag.'
    );
  }
};

