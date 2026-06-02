// memberId derivation — the per-(session, user) seat identifier introduced
// in Wave 5 of the lvs-react migration (see
// `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md`).
//
// Replaces the four-namespace mess: today's `participantId` (per WHIP
// transport, per tab), `userId` (Cognito sub, per account), `sessionId`
// (per call), `clientId` (per WS) all conflate. memberId is the smallest
// stable key that is unique per (session, user): same value across tabs,
// different value across calls.
//
// Determinism: uuidv5 over a fixed namespace UUID + the string
// `${sessionId}#${userId}`. Two pods, no shared state, both derive the
// same memberId from the same inputs. Idempotent across crashes.
//
// Backward-compat (Wave 5): the JWT also carries the legacy
// `participantId` claim, aliased to memberId, until Wave 7 deletes the
// alias.

'use strict';

const crypto = require('crypto');

// A randomly-generated namespace UUID for the LVS member-id derivation.
// Locked here so future memberIds are stable across LVS pod restarts +
// across repo redeploys. DO NOT regenerate without coordinating with
// every persisted memberId on every gateway.
const MEMBER_NAMESPACE = 'b6c1f0ec-6f0a-4f3a-a9e5-1e2d3c4b5a69';

/**
 * Derive `memberId = uuidv5(sessionId#userId)` deterministically. Returns
 * null if either input is missing.
 *
 * Uses RFC 4122 v5 (SHA-1-based) so the same (sid, userId) always yields
 * the same UUID. crypto.subtle isn't available in Node's CJS without
 * a polyfill, so we implement v5 here directly. Length matches a
 * standard UUID string (`xxxxxxxx-xxxx-5xxx-yxxx-xxxxxxxxxxxx`).
 */
function deriveMemberId(sessionId, userId) {
  if (!sessionId || !userId) return null;
  return uuidv5(`${sessionId}#${userId}`, MEMBER_NAMESPACE);
}

// Local v5 implementation. Avoids a runtime dep on `uuid` for this single
// helper — keeps the cluster build slim.
function uuidv5(name, namespace) {
  const nsBytes = parseUuid(namespace);
  const nameBytes = Buffer.from(name, 'utf8');
  const buf = Buffer.concat([nsBytes, nameBytes]);
  const hash = crypto.createHash('sha1').update(buf).digest();
  const out = Buffer.from(hash.slice(0, 16));
  // Set version (5) + RFC variant.
  out[6] = (out[6] & 0x0f) | 0x50;
  out[8] = (out[8] & 0x3f) | 0x80;
  return formatUuid(out);
}

function parseUuid(uuid) {
  const hex = uuid.replace(/-/g, '');
  return Buffer.from(hex, 'hex');
}

function formatUuid(b) {
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

module.exports = {
  deriveMemberId,
  MEMBER_NAMESPACE,
};
