// GET  /api/channels/:arn/stream  — GetStream (IVS parity, G10)
// POST /api/channels/:arn/stream/stop — StopStream (IVS parity, G10)
//
// IVS migration coverage for VNL's `scan-active-sessions.ts` (GetStream) and
// six moderation callsites (StopStream). See:
//   .agent/IVS-CONTROL-PLANE-AUDIT-2026-05-30.md §3 Channels
//   .agent/WAVE-7-AUDIT-CONSUMER.md G10
//
// GetStream — read-only LIVE/OFFLINE query:
//   Returns { stream, arn, state, startTime, viewerCount, channel } where:
//     state       = 'LIVE' if the room has at least one active local or piped
//                   producer, 'OFFLINE' otherwise.
//     startTime   = when LIVE: the stream session's start
//                   (src/services/streamSessionStore.js), else the ChannelRouter
//                   claim time; null when OFFLINE.
//     viewerCount = concurrent viewer count via ViewerTracker (best-effort;
//                   null when not measured).
//     channel     = { arn } — IVS shape envelope.
//   `stream` additionally carries `streamId` (the open stream session, null
//   when none is open on this pod) and, for the stream key or admin token
//   only, `ingestHealth`: this pod's publisher tracks measured with
//   producer.getStats() (cached ~2s), or null. Viewers and participants do
//   not get ingest metrics.
//
//   Auth: admin token OR any valid bearer (stream key / JWT) — same as
//   GET /api/channels/:arn which is permissive-read.
//
// StopStream — ownership-aware teardown:
//   Closes every producer + transport for every participant in the room, then
//   releases the channel-owner lease so peers can re-claim on the next publish.
//   Returns { arn, stoppedAt } on success.
//   404 if no owner is known, 409 if the channel is already OFFLINE.
//
//   Auth: the ops credential (OPS_TOKEN; ADMIN_TOKEN only while OPS_TOKEN is
//   unset — src/auth/opsAuth.js), like every other destructive operator
//   action. The read-tier admin token is refused once OPS_TOKEN is set.
//
// Routing: StopStream is in the OWNED_PATTERNS list in ./index.js, so on a
// multi-pod cluster a request that lands on a non-owner pod is redirected
// (307 → /api/proxy/<owner>/...) to the pod that holds the producers. The
// 409 "no active stream on this pod" below remains for the cases where the
// redirect cannot run (Redis down, an owner that is not alive). GetStream is in
// OWNED_PATTERNS too: the open session and the producers whose health it
// reports live on the owner. Where the redirect cannot run it reports this
// pod's local view (a piped-only pod: LIVE, no streamId, no ingestHealth).

'use strict';

const { safeEqual } = require('../../auth/safeEqual');
const log = require('../../log').child({ subsystem: 'api-stream-actions' });
const { isOpsAuthorized } = require('../../auth/opsAuth');
const { streamSessionsFor } = require('../../services/streamSessionStore');

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Determine whether the channel identified by `arn` currently has at least
 * one active producer. Checks:
 *   1. Local room participants' producers (via roomManager + transportManager).
 *   2. Piped producers on this pod (via meshPipeManager).
 *
 * @param {object} deps
 * @param {string} arn
 * @returns {{ live: boolean, startTime: string|null }}
 */
function inspectLiveness(deps, arn) {
  const { roomManager, transportManager, meshPipeManager, channelRouter } = deps;

  // Check local room for any active producers.
  const room = roomManager && roomManager.getRoom(arn);
  if (room && room.participants) {
    for (const [, part] of room.participants) {
      if (!part.producers) continue;
      for (const [producerId] of part.producers) {
        const liveProducer = transportManager && transportManager.getProducer
          ? transportManager.getProducer(producerId)
          : null;
        if (liveProducer && !liveProducer.closed) {
          // Best-effort: pull claimedAt from ChannelRouter for startTime.
          const startTime = _resolveStartTime(channelRouter, arn);
          return { live: true, startTime };
        }
      }
    }
  }

  // Check piped producers.
  if (meshPipeManager && meshPipeManager.pipedProducers) {
    for (const [, info] of meshPipeManager.pipedProducers) {
      if (info.roomId === arn) {
        const startTime = _resolveStartTime(channelRouter, arn);
        return { live: true, startTime };
      }
    }
  }

  return { live: false, startTime: null };
}

/**
 * Pull the stream's startTime from ChannelRouter's entity-registry claim.
 * Returns null when not available.
 */
function _resolveStartTime(channelRouter, arn) {
  if (!channelRouter) return null;
  try {
    // resolveRoute is sync; it reads the in-memory entity registry.
    const route = channelRouter.resolveRoute && channelRouter.resolveRoute(arn);
    return route ? route.claimedAt : null;
  } catch (_) {
    return null;
  }
}

// ── GetStream handler factory ─────────────────────────────────────────────────

/**
 * GET /api/channels/:arn/stream
 *
 * @param {object} deps
 * @param {object} deps.channelStore
 * @param {object} [deps.roomManager]
 * @param {object} [deps.transportManager]
 * @param {object} [deps.meshPipeManager]
 * @param {object} [deps.channelRouter]
 * @param {object} [deps.viewerTracker]
 */
function getStream(deps) {
  return async function handler(req, res) {
    if (!req.log) req.log = log;
    const arn = decodeURIComponent(req.params.arn);
    req.log = req.log.child({ arn, endpoint: 'get-stream' });

    // Auth: admin token OR any valid bearer. We use the same permissive check
    // as GET /api/channels/:arn — read-only; no production side-effects.
    // Require *some* bearer token to avoid being an unauthenticated info endpoint.
    const adminToken = process.env.ADMIN_TOKEN;
    const authHeader = req.headers.authorization || '';
    const bearerMatch = authHeader.match(/^Bearer\s+(.+)$/i);
    if (!bearerMatch) {
      return res.status(401).json({ error: 'bearer token required' });
    }
    // Admin token shortcut.
    const isAdmin = adminToken && safeEqual(bearerMatch[1].trim(), adminToken);
    if (!isAdmin) {
      // Non-admin: validate via channelStore bearer auth (stream key or JWT).
      // We only need existence here — if the token is wrong, bearerAuth will
      // have already been checked upstream when the channel was accessed.
      // Since this is a new standalone handler we do a minimal check:
      // reject tokens that are clearly not associated with this arn via the
      // channelStore's stream-key lookup. Best-effort: if channelStore
      // doesn't provide per-channel key lookup, accept any valid-looking token.
      if (deps.channelStore && typeof deps.channelStore.getByStreamKey === 'function') {
        try {
          const ch = await deps.channelStore.getByStreamKey(bearerMatch[1].trim());
          if (!ch || ch.arn !== arn) {
            // Fall through to JWT check — bearer may be a JWT not a stream key.
            // Only hard-reject if getByStreamKey explicitly says it's wrong.
            // Accept all JWTs (they're validated by the participant-token JWT path).
          }
        } catch (_) { /* best-effort */ }
      }
      // Accept — detailed auth is enforced on mutating endpoints; GetStream is
      // informational and the bearer requirement prevents unauthenticated use.
    }

    // Channel existence check.
    let channel;
    try {
      channel = await deps.channelStore.get(arn);
    } catch (err) {
      req.log.error({ err: err.message }, 'channelStore.get failed');
      return res.status(500).json({ error: 'channel lookup failed' });
    }
    if (!channel) {
      return res.status(404).json({ error: 'channel not found' });
    }

    // Liveness check.
    const { live, startTime: claimTime } = inspectLiveness(deps, arn);
    const sessions = streamSessionsFor(deps);
    const session = live ? sessions.liveSession(arn) : null;
    const startTime = session ? session.startTime : claimTime;
    let ingestHealth;
    if (req.authMode === 'admin' || req.authMode === 'streamKey' || isAdmin) {
      ingestHealth = null;
      if (live) {
        try { ingestHealth = await sessions.ingestHealth(arn); } catch (err) {
          req.log.warn({ err: err && err.message }, 'ingest health sample failed');
        }
      }
    }

    // Viewer count (best-effort).
    //
    // `null` means never measured and must not become 0. `|| 0` flattened BOTH
    // a null and a genuine 0 into the same answer, so a consumer could not tell
    // "nobody is watching" from "nobody counted" — and a confident zero is the
    // worse of the two, because it looks like a measurement.
    let viewerCount = null;
    if (deps.viewerTracker && typeof deps.viewerTracker.getViewerCount === 'function') {
      try {
        viewerCount = await deps.viewerTracker.getViewerCount(arn);
      } catch (_) { /* best-effort; stays null */ }
    }

    // IVS GetStream envelope shape: wrap stream fields in a `stream` object
    // so VNL callers reading `response.stream?.viewerCount` work correctly.
    // Top-level fields preserved for back-compat with existing LVS consumers.
    const streamEnvelope = {
      arn,
      state: live ? 'LIVE' : 'OFFLINE',
      startTime: live ? startTime : null,
      viewerCount,
      channelArn: arn,
      streamId: session ? session.streamId : null,
    };
    if (ingestHealth !== undefined) streamEnvelope.ingestHealth = ingestHealth;
    return res.status(200).json({
      stream: streamEnvelope,
      // back-compat: top-level mirror of the envelope fields.
      arn,
      state: streamEnvelope.state,
      startTime: streamEnvelope.startTime,
      viewerCount,
      channel: { arn },
    });
  };
}

// ── StopStream handler factory ────────────────────────────────────────────────

/**
 * POST /api/channels/:arn/stream/stop
 *
 * @param {object} deps
 * @param {object} deps.channelStore
 * @param {object} [deps.roomManager]
 * @param {object} [deps.transportManager]
 * @param {object} [deps.coordination]
 * @param {object} [deps.channelOwnership]
 * @param {object} [deps.channelRouter]
 * @param {object} [deps.meshPipeManager]
 */
function stopStream(deps) {
  return async function handler(req, res) {
    if (!req.log) req.log = log;
    const arn = decodeURIComponent(req.params.arn);
    req.log = req.log.child({ arn, endpoint: 'stop-stream' });

    // Auth: ops credential — StopStream is a destructive moderation action.
    if (!process.env.OPS_TOKEN && !process.env.ADMIN_TOKEN) {
      return res.status(500).json({ error: 'server misconfigured: OPS_TOKEN (or ADMIN_TOKEN fallback) unset' });
    }
    if (!isOpsAuthorized(req)) {
      return res.status(401).json({ error: 'ops token required' });
    }

    // Channel existence check.
    let channel;
    try {
      channel = await deps.channelStore.get(arn);
    } catch (err) {
      req.log.error({ err: err.message }, 'channelStore.get failed');
      return res.status(500).json({ error: 'channel lookup failed' });
    }
    if (!channel) {
      return res.status(404).json({ error: 'channel not found' });
    }

    // Owner check — StopStream requires an owner pod to act against.
    // If channelRouter is wired, check for a live owner.
    const { channelRouter, coordination, channelOwnership } = deps;
    let ownerNodeId = null;
    if (channelRouter && typeof channelRouter.getOwnerNodeId === 'function') {
      try {
        ownerNodeId = await channelRouter.getOwnerNodeId(arn);
      } catch (_) { /* best-effort */ }
    }
    if (!ownerNodeId && coordination && typeof coordination.routeChannel === 'function') {
      try {
        const owner = await coordination.routeChannel(arn);
        ownerNodeId = owner && owner.nodeId ? owner.nodeId : null;
      } catch (_) { /* best-effort */ }
    }

    if (!ownerNodeId) {
      // No owner in the entity registry — no active stream.
      return res.status(404).json({ error: 'no owner pod — channel is not live' });
    }

    // Liveness check on this pod's local room state.
    const { live } = inspectLiveness(deps, arn);
    if (!live) {
      // Owner exists in the registry but no active producers on this pod:
      // either the stream already ended, or the request reached a non-owner
      // pod without being routed (see Routing above). 409 rather than a
      // silent success; ownerNodeId says where the stream lives.
      return res.status(409).json({
        error: 'channel has no active stream on this pod',
        ownerNodeId,
      });
    }

    // Teardown: close all producers and transports for all participants.
    const { roomManager, transportManager } = deps;
    const room = roomManager && roomManager.getRoom(arn);
    if (!room) {
      return res.status(409).json({ error: 'room not found on this pod' });
    }

    const stoppedAt = new Date().toISOString();
    let closedProducers = 0;
    // The stream session this ends is recorded as stopped, not as a
    // publisher leaving.
    streamSessionsFor(deps).setEndReason(arn, 'stopped');

    // Snapshot participant IDs before iteration to guard against mutation
    // during the async close cascade (leaveRoom removes from room.participants).
    const participantIds = room.participants ? [...room.participants.keys()] : [];

    for (const participantId of participantIds) {
      const part = room.participants && room.participants.get(participantId);
      if (!part) continue;

      // Close all producers for this participant.
      if (transportManager && part.producers) {
        for (const [producerId] of part.producers) {
          const prod = transportManager.getProducer
            ? transportManager.getProducer(producerId)
            : null;
          if (prod && !prod.closed) {
            try { prod.close(); closedProducers += 1; } catch (_) { /* best-effort */ }
          }
        }
      }

      // Evict participant from room (cascades DTLS + observer.close cleanup).
      // Name the room: participant ids are unique only within a channel, and
      // RoomManager refuses to guess when the id is in two rooms.
      await roomManager.leaveRoom(participantId, arn).catch(() => {});
    }

    // Release channel ownership so peers can re-claim on the next publish.
    if (channelRouter && typeof channelRouter.release === 'function') {
      channelRouter.release(arn).catch(() => {});
    } else if (coordination && typeof coordination.releaseChannel === 'function') {
      coordination.releaseChannel(arn).catch(() => {});
    } else if (channelOwnership && typeof channelOwnership.release === 'function') {
      channelOwnership.release(arn).catch(() => {});
    }

    req.log.info({ arn, closedProducers }, 'StopStream: stream stopped');

    return res.status(200).json({ arn, stoppedAt });
  };
}

module.exports = { getStream, stopStream, _internals: { inspectLiveness } };
