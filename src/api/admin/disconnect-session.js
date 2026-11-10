// Admin moderation: revoke a single live transport.
//
// POST /api/admin/channels/:arn/sessions/:transportId/disconnect
//   - Closes the specified producer/consumer WebRTC transport on this pod.
//   - Emits `participant.disconnected` on the stage-WS bus so other
//     channel subscribers learn the participant has been kicked.
//   - Bearer-token-gated against OPS_TOKEN (write mutation; falls back to ADMIN_TOKEN).
//   See src/auth/opsAuth.js for the two-tier token scheme.
//
// Distinct from `DELETE /api/admin/channels/:arn/participants/:participantId`:
//   - Per-transport surgical close, not per-participant sweep.
//   - Designed for hub#1249 revocation: when a stage token is revoked or
//     denylisted, the admin path can close exactly the offending live
//     transport without touching the participant's other sessions
//     (e.g. publisher's camera transport stays alive while their
//     screen-share transport is killed).
//
// The companion SDK-side hook (lvs-client v0.2.0 `getAuthToken`) lets the
// client refresh its token proactively before WHIP/WHEP requests. This
// endpoint covers the reactive case where the server has already
// determined the token must not be honored.

'use strict';

const log = require('../../log').child({ subsystem: 'api-admin' });
const { isOpsAuthorized } = require('../../auth/opsAuth');

function opsAuthOrReject(req, res) {
  const opsToken = process.env.OPS_TOKEN;
  const adminToken = process.env.ADMIN_TOKEN;
  if (!opsToken && !adminToken) {
    res.status(500).json({ error: 'server misconfigured: OPS_TOKEN (or ADMIN_TOKEN fallback) unset' });
    return false;
  }
  if (!isOpsAuthorized(req)) {
    res.status(401).type('text/plain').send('unauthorized');
    return false;
  }
  return true;
}

/**
 * The cluster-wide half of a kick, shared with DisconnectParticipant
 * (./disconnect.js): run after the caller closed what it holds locally.
 *
 *   - Denylist (hub#1249): every pod's DenyListWatcher closes its OWN
 *     matching transports in the channel (publisher, viewer, screen share,
 *     and the token's other identities), and WHIP, WHEP and the stage
 *     socket refuse the participant while the entry lives (24h default).
 *     A participant may have N transports across N pods after a multi-WHIP
 *     fan-out; one call reaches all of them. broadcast:true makes the
 *     entry visible to peer pods via the deny-list pub/sub topic.
 *   - `participant.disconnected` on the stage-WS bus (all pods), so other
 *     subscribers see the kick. The kicked participant's own stage socket
 *     does not receive it (stageWsServer drops participant.* frames about
 *     the subscriber itself); it sees its transports close instead, and
 *     the denylist refuses its reconnects.
 *
 * @returns {Promise<{ denylisted: boolean }>}  false when the denylist is
 *   unavailable (no Redis), or the entry already existed.
 */
async function revokeParticipant(deps, { arn, participantId, transportId, reason }) {
  let denylisted = false;
  if (deps.denyList && deps.denyList.connected && participantId) {
    try {
      denylisted = await deps.denyList.add(arn, participantId, {
        reason: reason || 'admin disconnect',
      });
    } catch (err) {
      log.warn({ err: err.message, arn, participantId }, 'denyList.add failed (non-fatal)');
    }
  }

  const hub = deps.streamEventsHub;
  if (hub && typeof hub.emit === 'function' && participantId) {
    try {
      hub.emit(arn, 'participant.disconnected', {
        participantId,
        ...(transportId ? { transportId } : {}),
        reason,
        source: 'admin-disconnect',
      });
    } catch (err) {
      log.warn({ err: err.message, arn, transportId }, 'streamEventsHub.emit failed (non-fatal)');
    }
  }
  return { denylisted };
}

const disconnectSession = (deps) => async (req, res) => {
  try {
    if (!opsAuthOrReject(req, res)) return;
    const arn = decodeURIComponent(req.params.arn);
    const transportId = decodeURIComponent(req.params.transportId);
    const reason = (req.body && req.body.reason) || 'admin disconnect';

    const tm = deps.transportManager;
    if (!tm || typeof tm.closeTransport !== 'function') {
      return res.status(503).json({ error: 'transportManager not wired' });
    }

    // Resolve the transport so we can include the participantId in the
    // emitted event. Even if the transport doesn't exist on this pod, we
    // still want to write the denylist entry so other pods close their
    // own copies. The "participantId" body param is the fallback for
    // that case.
    const wt = tm.transports && tm.transports.get(transportId);
    const localParticipantId = wt ? (wt.participantId || null) : null;
    const participantId = localParticipantId || (req.body && req.body.participantId) || null;

    if (!wt && !participantId) {
      return res.status(404).json({
        error: 'transport not found on this pod and no participantId in body',
        transportId,
        hint: 'pass `participantId` in body to revoke cluster-wide via denylist; check X-SFU-Node from the original WHIP/WHEP 201 to route to the owning pod for direct close',
      });
    }

    let closedLocally = false;
    if (wt) {
      closedLocally = await tm.closeTransport(transportId);
      if (!closedLocally) {
        log.warn({ transportId }, 'local closeTransport returned false; falling through to denylist write');
      }
    }

    const { denylisted } = participantId
      ? await revokeParticipant(deps, { arn, participantId, transportId, reason })
      : { denylisted: false };

    log.info({
      arn, transportId, participantId, reason,
      closedLocally, denylisted,
    }, 'admin disconnected session');
    res.status(200).json({
      ok: true,
      arn,
      transportId,
      participantId,
      reason,
      closedLocally,
      denylisted,
    });
  } catch (err) {
    log.error({ err: err.message }, 'disconnect session failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = { disconnectSession, revokeParticipant };
