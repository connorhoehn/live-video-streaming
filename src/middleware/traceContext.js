'use strict';

// Per-request trace propagation + request-scoped child logger.
//
// Reads the incoming W3C `traceparent` header (hub#1233). When absent or
// malformed we generate a fresh one so every SFU log row carries a
// correlation id even for direct curl tests or pre-instrumented callers.
// The middleware stamps three things on `req`:
//
//   req.traceparent — full W3C trace-context value (echoed back on the
//                     response so consumers can pin a side-channel id)
//   req.requestId   — 16-hex span-id portion, useful as a short token in
//                     CLI/UI surfaces where the full traceparent is noisy
//   req.log         — pino child bound to {traceparent, requestId} so
//                     downstream handlers can `req.log.child({arn, ...})`
//                     once route-scoped identifiers are decoded
//
// On-call workflow this enables: a failed FE join report carries
// `traceparent`; oncall pipes the SFU kubectl logs through
// `jq 'select(.traceparent == "<id>")'` and gets every record for that
// one session across WHIP, DTLS, fan-out, recording, WHEP, Stage-WS —
// no more cross-pod time-window grepping.
//
// Cardinality: this DOES NOT add metric labels. The trace id is a log
// field only. Prom series count is unchanged.

const crypto = require('crypto');
const baseLogger = require('../log');

// W3C trace-context §3.2: "00-<32 hex>-<16 hex>-<2 hex>". We accept the
// canonical v00 layout only — future versions ("ff" is reserved) must
// still parse as opaque + we'll generate a fresh one rather than reject.
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

function parseTraceparent(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const m = TRACEPARENT_RE.exec(trimmed);
  if (!m) return null;
  // Reject all-zero trace-id / parent-id per W3C §3.2.2.3 / §3.2.2.4.
  if (m[2] === '00000000000000000000000000000000') return null;
  if (m[3] === '0000000000000000') return null;
  return { version: m[1], traceId: m[2], parentId: m[3], flags: m[4], full: trimmed };
}

function generateTraceparent() {
  const traceId = crypto.randomBytes(16).toString('hex');
  const parentId = crypto.randomBytes(8).toString('hex');
  // flags=01 ("sampled") — matches what callers without an instrumented
  // upstream would set by default if they were emitting one. We're not a
  // sampler — we just need a stable, non-zero hex string.
  return { version: '00', traceId, parentId, flags: '01', full: `00-${traceId}-${parentId}-01` };
}

function traceContextFactory(opts = {}) {
  const subsystem = opts.subsystem || 'http';
  const log = baseLogger.child({ subsystem });

  return function traceContext(req, res, next) {
    const incoming = parseTraceparent(req.headers && req.headers.traceparent);
    const ctx = incoming || generateTraceparent();
    req.traceparent = ctx.full;
    req.requestId = ctx.parentId;
    req.log = log.child({ traceparent: ctx.full, requestId: ctx.parentId });
    // Echo on response so a client (and any intermediary that prefers
    // reading the resolved value off the response) can pin the id even
    // when they didn't originate it.
    try { res.setHeader('traceparent', ctx.full); } catch (_) { /* headers sent */ }
    next();
  };
}

// Convenience for non-Express callers (WS upgrade, internal worker hops):
// given a raw header value (or undefined), return {traceparent, requestId,
// log} bound to a per-connection child. Caller passes the desired subsystem
// so stage-ws / chat-ws keep their existing log namespace.
function traceContextFromHeader(rawHeader, opts = {}) {
  const ctx = parseTraceparent(rawHeader) || generateTraceparent();
  const subsystem = opts.subsystem || 'http';
  const base = opts.baseLog || baseLogger.child({ subsystem });
  const extra = opts.fields || {};
  return {
    traceparent: ctx.full,
    requestId: ctx.parentId,
    log: base.child({ traceparent: ctx.full, requestId: ctx.parentId, ...extra }),
  };
}

module.exports = traceContextFactory;
module.exports.traceContextFromHeader = traceContextFromHeader;
module.exports.parseTraceparent = parseTraceparent;
module.exports.generateTraceparent = generateTraceparent;
