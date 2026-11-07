// Shared admin-token auth middleware — READ-ONLY debug/cluster surface.
//
// Two-tier token scheme (Wave 7 prod-hardening audit):
//   ADMIN_TOKEN — gates read-only debug/cluster endpoints:
//                 /api/debug/*, /diag, /api/cluster/topology,
//                 /api/cluster/snapshot, /api/cluster/singletons
//
//   OPS_TOKEN   — gates operational mutation endpoints (delete channels,
//                 quota overrides, key rotation, participant disconnect,
//                 lifecycle drain). See src/auth/opsAuth.js.
//
// Strict posture (no default token): if `process.env.ADMIN_TOKEN` is unset or
// empty, the endpoint refuses ALL traffic with HTTP 500 — treated as a
// configurator error, not an auth error, so operators see it loud and clear.
// If the env var is set, callers must present `Authorization: Bearer <value>`
// where <value> is an exact match.
//
// Use this from every admin-gated route by:
//   const adminAuth = require('../../auth/adminAuth');
//   router.use(adminAuth);                  // mount-level
//   router.post('/foo', adminAuth, handler) // per-route
//
// Or call the boolean helper `isAuthorized(req)` directly when a handler needs
// to combine admin-auth with other modes (e.g. stream-key fallback) — note
// that misconfiguration cannot be reported via the boolean form, so prefer
// the middleware whenever possible.

'use strict';

const { safeEqual } = require('./safeEqual');

function adminAuth(req, res, next) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) {
    return res.status(500).json({ error: 'server misconfigured: ADMIN_TOKEN unset' });
  }
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!m || !safeEqual(m[1].trim(), expected)) {
    return res.status(401).json({ error: 'admin token required' });
  }
  return next();
}

// Boolean form for handlers that mix admin-auth with other auth modes
// (e.g. WHIP fallback to stream-key). Returns false on misconfiguration —
// callers that care about the difference should use the middleware form.
function isAuthorized(req) {
  const expected = process.env.ADMIN_TOKEN;
  if (!expected) return false;
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return Boolean(m && safeEqual(m[1].trim(), expected));
}

module.exports = adminAuth;
module.exports.adminAuth = adminAuth;
module.exports.isAuthorized = isAuthorized;
