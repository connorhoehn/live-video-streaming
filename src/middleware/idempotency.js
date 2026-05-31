// IETF Idempotency-Key handling for WHIP/WHEP POST handlers.
//
// Problem this closes: a network blip between `res.send(answerSdp)` and the
// FE's `setRemoteDescription()` causes the FE to retry the WHIP/WHEP POST.
// The server has no way to distinguish "retry of a request whose response I
// already sent" from "fresh request", so a second mediasoup transport is
// created — leaking a quota slot until the original times out via ICE consent
// (~60s). Under WiFi/4G handoff this manifests as ghost-transport drift.
//
// Wire protocol: client sends `Idempotency-Key: <uuid>` on the POST. Server
// caches the 201 response keyed by `(scope, arn, key)` for `ttlMs`. A second
// POST with the same key + same body hash within the TTL replays the cached
// response without touching mediasoup state.
//
// Cache layout in Redis:
//
//   key:   whip:idem:<arn>:<idempotency-key>     (or `whep:idem:...`)
//   value: JSON of one of two shapes:
//     PENDING — first request in-flight:
//       { v:1, state:"pending", bodyHash:"<sha256>" }
//     COMPLETED — first request finished, response cached:
//       { v:1, state:"completed", bodyHash:"<sha256>",
//         status:201, headers:{...}, body:"<sdp answer>" }
//
// Both entries share the same TTL (default 60s) — long enough to cover the
// ICE-consent window during which a duplicate transport would otherwise
// linger; short enough that the cache footprint is bounded.

const crypto = require('crypto');

const DEFAULT_TTL_MS = 60_000;
const RECORD_VERSION = 1;

function _cacheKey(scope, arn, key) {
  return `${scope}:idem:${arn}:${key}`;
}

function hashBody(body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body || ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Atomically claim the idempotency key.
 *
 * Returns one of:
 *   { state:"claimed" }       — first request; caller proceeds with normal flow
 *   { state:"replay", record} — second request, prior completed; caller replays
 *   { state:"pending" }       — second request while first still in flight
 *   { state:"conflict" }      — same key, different body hash
 *   { state:"skipped" }       — no key provided OR Redis unavailable
 */
async function tryClaimIdempotency({ redis, scope, arn, key, bodyHash, ttlMs = DEFAULT_TTL_MS }) {
  if (!key || !redis) return { state: 'skipped' };
  const cacheKey = _cacheKey(scope, arn, key);
  const pending = JSON.stringify({
    v: RECORD_VERSION,
    state: 'pending',
    bodyHash,
  });
  // `SET key val NX PX <ttl>` returns 'OK' on claim, null on existing key.
  let claimed = null;
  try {
    claimed = await redis.set(cacheKey, pending, { NX: true, PX: ttlMs });
  } catch (_) {
    return { state: 'skipped' };
  }
  if (claimed === 'OK' || claimed === true) {
    return { state: 'claimed' };
  }
  // Key already exists — fetch the stored record.
  let raw = null;
  try {
    raw = await redis.get(cacheKey);
  } catch (_) {
    // Treat redis errors as "skip" so a flaky cache can't 5xx the WHIP path.
    return { state: 'skipped' };
  }
  if (raw == null) {
    // Race: TTL expired between SET-NX and GET. Re-try claim.
    try {
      claimed = await redis.set(cacheKey, pending, { NX: true, PX: ttlMs });
    } catch (_) {
      return { state: 'skipped' };
    }
    if (claimed === 'OK' || claimed === true) return { state: 'claimed' };
    return { state: 'skipped' };
  }
  let record;
  try {
    record = JSON.parse(raw);
  } catch (_) {
    return { state: 'skipped' };
  }
  if (record.bodyHash !== bodyHash) {
    return { state: 'conflict' };
  }
  if (record.state === 'completed') {
    return { state: 'replay', record };
  }
  return { state: 'pending' };
}

/**
 * Store the completed response under the cache key, replacing the pending
 * marker. Resets TTL so a retry arriving up to `ttlMs` after the first
 * completes still hits the cache.
 */
async function completeIdempotency({ redis, scope, arn, key, bodyHash, response, ttlMs = DEFAULT_TTL_MS }) {
  if (!key || !redis) return;
  const cacheKey = _cacheKey(scope, arn, key);
  const record = JSON.stringify({
    v: RECORD_VERSION,
    state: 'completed',
    bodyHash,
    status: response.status,
    headers: response.headers || {},
    body: response.body,
  });
  try {
    await redis.set(cacheKey, record, { PX: ttlMs });
  } catch (_) { /* best effort */ }
}

/**
 * Release the pending claim on the error path so a legitimate retry isn't
 * blocked by a transient failure. Not used on success — completeIdempotency
 * overwrites the pending marker with the completed record.
 */
async function releaseIdempotency({ redis, scope, arn, key }) {
  if (!key || !redis) return;
  const cacheKey = _cacheKey(scope, arn, key);
  try {
    await redis.del(cacheKey);
  } catch (_) { /* best effort */ }
}

/**
 * Convenience helper for express handlers: write a cached response back to
 * the wire, preserving headers, content-type, and status code.
 */
function writeReplay(res, record) {
  const headers = record.headers || {};
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === 'content-type') res.type(v);
    else res.set(k, v);
  }
  return res.status(record.status || 201).send(record.body);
}

module.exports = {
  tryClaimIdempotency,
  completeIdempotency,
  releaseIdempotency,
  writeReplay,
  hashBody,
  DEFAULT_TTL_MS,
};
