// Two-tier admin token middleware — operational mutations.
//
// Token hierarchy (Wave 7 prod-hardening audit, P2 finding):
//
//   ADMIN_TOKEN  — read-only debug/cluster surface
//                  (debug endpoints, topology, cluster snapshot, singletons view)
//
//   OPS_TOKEN    — operational mutations
//                  (delete channels, stop recordings, force-claim/drain pods,
//                   quota overrides, key rotation, participant disconnect)
//
// Migration / backward-compat:
//   If OPS_TOKEN is unset, opsAuth falls back to accepting ADMIN_TOKEN.
//   Each fallback logs a deprecation warning at the WARN level so operators
//   see the migration path without a hard breakage during rollout.
//
//   Operator migration path:
//     1. Set OPS_TOKEN to a fresh secret in the SFU pod env.
//     2. Update callers (k8s preStop hooks, CI scripts, platform-api) to
//        send OPS_TOKEN on mutating endpoints.
//     3. Once no fallback warnings appear in logs, you can rotate ADMIN_TOKEN
//        freely knowing it no longer grants data-plane write rights.
//
// Misconfiguration posture:
//   If both OPS_TOKEN and ADMIN_TOKEN are unset the endpoint returns 500
//   (same loud-fail as adminAuth) — treated as configurator error, not auth.
//
// Usage:
//   const opsAuth = require('../../auth/opsAuth');
//   router.use(opsAuth);                   // mount-level
//   router.post('/foo', opsAuth, handler)  // per-route
//   router.post('/foo', opsAuth, handler)  // per-route
//
// Boolean helper (for handlers that mix ops-auth with other auth modes):
//   const { isOpsAuthorized } = require('../../auth/opsAuth');

'use strict';

const log = require('../log').child({ subsystem: 'opsAuth' });
const { safeEqual } = require('./safeEqual');

function _extractBearer(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function opsAuth(req, res, next) {
  const opsToken = process.env.OPS_TOKEN;
  const adminToken = process.env.ADMIN_TOKEN;

  // Neither token configured — loud misconfiguration error.
  if (!opsToken && !adminToken) {
    return res.status(500).json({ error: 'server misconfigured: OPS_TOKEN (or ADMIN_TOKEN fallback) unset' });
  }

  const presented = _extractBearer(req);

  // Fast path: OPS_TOKEN is set and matches.
  if (opsToken && safeEqual(presented, opsToken)) {
    return next();
  }

  // Fallback: accept ADMIN_TOKEN when OPS_TOKEN is not configured.
  // Log a deprecation warning on every fallback use so operators know to
  // migrate callers to OPS_TOKEN.
  if (!opsToken && adminToken && safeEqual(presented, adminToken)) {
    log.warn(
      { path: req.path, method: req.method },
      'opsAuth: falling back to ADMIN_TOKEN because OPS_TOKEN is unset — ' +
      'set OPS_TOKEN and update callers to separate read-only and write-ops credentials'
    );
    return next();
  }

  // OPS_TOKEN is set but the presented credential was neither the ops token
  // nor a valid fallback. Return 401.
  return res.status(401).json({ error: 'ops token required' });
}

// Boolean helper for handlers that mix ops-auth with other auth modes.
// Returns false on misconfiguration (callers that care about the difference
// should use the middleware form which returns the correct 500/401 split).
function isOpsAuthorized(req) {
  const opsToken = process.env.OPS_TOKEN;
  const adminToken = process.env.ADMIN_TOKEN;
  const presented = _extractBearer(req);

  if (!presented) return false;

  if (opsToken && safeEqual(presented, opsToken)) return true;
  if (!opsToken && adminToken && safeEqual(presented, adminToken)) return true;
  return false;
}

module.exports = opsAuth;
module.exports.opsAuth = opsAuth;
module.exports.isOpsAuthorized = isOpsAuthorized;
