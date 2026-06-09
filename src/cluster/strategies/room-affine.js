// room-affine.js — placement strategy that pins same-room peers to one pod.
//
// "Room" in this codebase IS the channel ARN (Phase-2 review agent 3).
// SessionStore at src/services/sessionStore.js dedupes `lobbyName → ARN` at
// session-create time, so all peers in a hangout already share the same
// ARN by the time WHIP claims arrive at LVS. The affinity key here is
// therefore the same ARN used by the existing channel-owner lease — the
// room-affinity lease records WHICH POD a channel's room state lives on,
// which is the same pod that holds the channel-owner lease for steady-
// state operation but is recorded INDEPENDENTLY so that:
//   - placement decisions can read it without claim-time round trips
//   - re-homing semantics can be reasoned about separately from the
//     channel-owner lease lifecycle
//
// PlacementStrategy contract (ADR-003 + Phase-2 review):
//   pick(ctx) returns { redirect, reason, candidatesConsidered, scores }
//
// This strategy returns:
//   { redirect: ownerNodeId, reason: 'room_affine' }
//     when a different pod already owns the room's affinity lease AND
//     that pod is alive in membership.
//   { redirect: null,        reason: 'self-is-owner' }
//     when this pod already owns the affinity lease (no redirect needed).
//   { redirect: null,        reason: 'no-owner' }
//     when no affinity lease exists (cache miss). Pipeline falls through
//     to load-aware which may claim locally and then SET the affinity
//     lease as a side-effect of winning the channel-owner race.
//   { redirect: null,        reason: 'owner-not-alive' }
//     when the lease exists but its owner is DEAD/SUSPECT in dcore.
//     Falls through so load-aware can recover.

'use strict';

// Owner-string encoding for the affinity lease value. Uses '|' separator
// (rather than ':room:') to dodge any roomId/arn that contains ':room:'
// as a substring (per Phase-2 review agent 2 safety note).
function ownerString(nodeId, roomId) {
  return `${nodeId}|${roomId}`;
}

function parseOwner(value) {
  if (!value || typeof value !== 'object') return null;
  const owner = value.owner;
  if (typeof owner !== 'string') return null;
  const sep = owner.indexOf('|');
  if (sep <= 0) return null;
  return {
    nodeId: owner.slice(0, sep),
    roomId: owner.slice(sep + 1),
    expiresAt: Number(value.expiresAt) || 0,
  };
}

function buildRoomAffine({
  roomLeaseStore,
  logger = null,
} = {}) {
  if (!roomLeaseStore || typeof roomLeaseStore.read !== 'function') {
    throw new Error('room-affine: roomLeaseStore with read() is required');
  }
  const log = logger || { debug: () => {}, info: () => {}, warn: () => {} };

  return {
    id: 'room-affine',
    description: 'Direct same-room peers to the pod that already owns the room affinity lease.',
    async pick(ctx) {
      const { arn, membership, selfNodeId } = ctx;
      const roomId = arn; // "room" == ARN — see header.

      let stored;
      try {
        stored = await roomLeaseStore.read(roomId);
      } catch (err) {
        log.warn({ arn, err: err && err.message }, 'room-affine: lease read failed; abstaining');
        return { redirect: null, reason: 'lease-read-failed', candidatesConsidered: null, scores: null };
      }
      if (!stored) {
        return { redirect: null, reason: 'no-owner', candidatesConsidered: null, scores: null };
      }
      const parsed = parseOwner(stored);
      if (!parsed) {
        log.warn({ arn, stored }, 'room-affine: lease value unparseable; abstaining');
        return { redirect: null, reason: 'lease-unparseable', candidatesConsidered: null, scores: null };
      }
      // Expired but not yet swept — treat as absent so the pipeline can race.
      if (parsed.expiresAt > 0 && parsed.expiresAt < Date.now()) {
        return { redirect: null, reason: 'lease-expired', candidatesConsidered: null, scores: null };
      }
      // Self already owns it — no redirect, no work for downstream strategies.
      if (parsed.nodeId === selfNodeId) {
        return { redirect: null, reason: 'self-is-owner', candidatesConsidered: [selfNodeId], scores: null };
      }
      // Owner is a different pod — verify it's still alive before redirecting.
      if (membership && typeof membership.get === 'function') {
        const peer = membership.get(parsed.nodeId);
        if (!peer) {
          log.info({ arn, owner: parsed.nodeId }, 'room-affine: owner not in membership; abstaining');
          return { redirect: null, reason: 'owner-not-in-membership', candidatesConsidered: [parsed.nodeId], scores: null };
        }
        if (peer.status && peer.status !== 'ALIVE' && peer.status !== 'SUSPECT') {
          log.info({ arn, owner: parsed.nodeId, status: peer.status },
            'room-affine: owner not alive; abstaining (load-aware will pick recovery target)');
          return { redirect: null, reason: 'owner-not-alive', candidatesConsidered: [parsed.nodeId], scores: null };
        }
      }
      log.debug({ arn, owner: parsed.nodeId }, 'room-affine: redirecting to room-owner pod');
      return {
        redirect: parsed.nodeId,
        reason: 'room_affine',
        candidatesConsidered: [parsed.nodeId],
        scores: null,
      };
    },
  };
}

module.exports = buildRoomAffine;
module.exports.ownerString = ownerString;
module.exports.parseOwner = parseOwner;
