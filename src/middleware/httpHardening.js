/**
 * HTTP edge hardening — CORS allowlist enforcement + body-parser error
 * classification.
 *
 * Why this module exists (both halves were silent-failure bugs):
 *
 * 1. CORS. The original Wave 9.1 allowlist passed an Error to the cors()
 *    origin callback. cors@2 forwards that to next(err), and with no error
 *    middleware mounted, every disallowed origin became a stack-trace 500 —
 *    including preflights. A mistyped LVS_CORS_ORIGINS entry would read as
 *    an SFU outage on dashboards (5xx rate + span status=ERROR) instead of
 *    a config problem. corsOriginGuard() rejects disallowed browser origins
 *    with an explicit 403 + sfu_http_cors_denied_total + a warn log carrying
 *    the origin, BEFORE cors() runs — cors() itself never errors.
 *
 *    Note this is deliberately an explicit 403, not the cors-idiomatic
 *    "omit the ACAO header and let the browser block": omitting headers
 *    still executes the route (state change happens, response is merely
 *    unreadable). For an SFU where WHIP/WHEP posts mutate media state, a
 *    hard reject is the safer contract — and it's observable.
 *
 * 2. Body parsing. A global express.json() mounted in app.js consumed the
 *    body before any router ran, which made every per-route
 *    express.json({limit}) cap inert (body-parser skips when req._body is
 *    already set) — a 4kb route cap silently accepted 256KB. The global
 *    parser is gone; every body-reading route now mounts its own parser.
 *    bodyErrorHandler() is the terminal error middleware that classifies
 *    parser failures (413 too_large / 400 parse_failed) and counts anything
 *    unclassified as sfu_http_unhandled_error_total before responding 500 —
 *    so a future route that loses its parser (req.body undefined → throw)
 *    is a counted, logged signal instead of an invisible default-handler 500.
 */

'use strict';

const metrics = require('../observability/metrics');
const { insecureDevMode } = require('../config/insecureDev');
const defaultLog = require('../log').child({ subsystem: 'http-hardening' });

/**
 * Parse LVS_CORS_ORIGINS into { wildcard, allowlist }.
 *
 * '*' or unset → wildcard mode only under INSECURE_DEV_MODE=true; otherwise an
 * empty allowlist (no cross-origin access; same-origin requests still pass).
 * Otherwise a comma-separated allowlist → { wildcard: false, allowlist: Set }.
 *
 * Startup visibility: logs the active mode, and warns per entry that does
 * not look like a browser Origin (scheme://host[:port] — no path, no
 * trailing slash). Suspicious entries are still honored (operator may know
 * better) but the warn makes the near-certain misconfiguration visible at
 * boot instead of at the first denied request.
 */
function parseCorsOrigins(envVal, log = defaultLog, env = process.env) {
  const raw = (envVal || '').trim();
  if (raw === '*') {
    if (insecureDevMode(env)) {
      log.info('CORS: wildcard mode — any browser origin accepted (INSECURE_DEV_MODE)');
      return { wildcard: true, allowlist: null };
    }
    log.warn('CORS: LVS_CORS_ORIGINS=* is honoured only under INSECURE_DEV_MODE=true — cross-origin browser access is closed (same-origin still works)');
    return { wildcard: false, allowlist: new Set() };
  }
  if (raw === '') {
    if (insecureDevMode(env)) {
      log.info('CORS: LVS_CORS_ORIGINS unset — wildcard mode (INSECURE_DEV_MODE)');
      return { wildcard: true, allowlist: null };
    }
    log.info('CORS: LVS_CORS_ORIGINS unset — no cross-origin browser access (same-origin only)');
    return { wildcard: false, allowlist: new Set() };
  }
  const entries = raw.split(',').map((s) => s.trim()).filter(Boolean);
  // An Origin header is scheme://host[:port] — never a path, never a
  // trailing slash. Entries that violate that will never match anything.
  const originShape = /^https?:\/\/[^/\s]+$/;
  for (const entry of entries) {
    if (!originShape.test(entry)) {
      log.warn({ entry }, 'CORS: allowlist entry does not look like an Origin (expected scheme://host[:port], no path/trailing slash) — it will never match a browser Origin header');
    }
  }
  log.info({ origins: entries }, 'CORS: origin allowlist active');
  return { wildcard: false, allowlist: new Set(entries) };
}

/**
 * Express middleware: 403 any request whose Origin header is present and
 * not in the allowlist. Requests without an Origin (same-origin, curl,
 * server-to-server) pass through — CORS is a browser contract, absence of
 * the header means the browser contract doesn't apply.
 *
 * Mount BEFORE cors(). With this in front, cors() can run in plain echo
 * mode and never needs an erroring origin callback.
 */
function corsOriginGuard(allowlist, log = defaultLog) {
  return function corsOriginGuardMiddleware(req, res, next) {
    const origin = req.headers.origin;
    if (!origin || allowlist.has(origin)) return next();
    // Same-origin browsers (the dashboard UI served by this process) send an
    // Origin header on POSTs too; its host equals the Host header.
    try { if (req.headers.host && new URL(origin).host === req.headers.host) return next(); } catch (_) { /* malformed origin: denied below */ }
    metrics.incHttpCorsDenied();
    (req.log || log).warn({ origin, method: req.method, path: req.originalUrl }, 'CORS: origin denied (not in LVS_CORS_ORIGINS)');
    res.status(403).json({ error: 'origin not allowed' });
  };
}

/**
 * Terminal error middleware. Classifies body-parser errors into stable
 * client responses + metrics; everything else is a counted, logged 500.
 *
 * body-parser sets err.type:
 *   'entity.too.large'                → 413 + body_rejected{too_large}
 *   'entity.parse.failed' (+ charset/
 *    encoding/verify failures)        → 400 + body_rejected{parse_failed}
 * Anything else                       → 500 + sfu_http_unhandled_error_total
 *                                       + error log with stack.
 */
function bodyErrorHandler(log = defaultLog) {
  // eslint-disable-next-line no-unused-vars -- 4-arg signature is how express recognizes error middleware
  return function bodyErrorHandlerMiddleware(err, req, res, next) {
    if (res.headersSent) return next(err);
    const l = req.log || log;
    if (err && err.type === 'entity.too.large') {
      metrics.incHttpBodyRejected('too_large');
      l.warn({ path: req.originalUrl, limit: err.limit, length: err.length }, 'request body over parser limit');
      return res.status(413).json({ error: 'request body too large' });
    }
    if (err && (err.type === 'entity.parse.failed'
      || err.type === 'charset.unsupported'
      || err.type === 'encoding.unsupported'
      || err.type === 'entity.verify.failed'
      || err.type === 'request.aborted')) {
      metrics.incHttpBodyRejected('parse_failed');
      l.warn({ path: req.originalUrl, type: err.type }, 'request body rejected by parser');
      return res.status(400).json({ error: 'malformed request body' });
    }
    metrics.incHttpUnhandledError();
    l.error({ err, path: req.originalUrl, method: req.method }, 'unhandled request error');
    res.status(500).json({ error: 'internal error' });
  };
}

module.exports = { parseCorsOrigins, corsOriginGuard, bodyErrorHandler };
