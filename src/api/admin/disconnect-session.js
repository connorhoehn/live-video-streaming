// Admin moderation: revoke a single live transport.
//
// POST /api/admin/channels/:arn/sessions/:transportId/disconnect
//   - Closes the specified producer/consumer WebRTC transport on this pod.
//   - Emits `participant.disconnected` on the stage-WS bus so other
//     channel subscribers learn the participant has been kicked.
//   - Bearer-token-gated against `ADMIN_TOKEN`.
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
const { isAuthorized } = require('../../auth/adminAuth');

function adminAuthOrReject(req, res) {
  if (!process.env.ADMIN_TOKEN) {
    res.status(500).json({ error: 'server misconfigured: ADMIN_TOKEN unset' });
    return false;
  }
  if (!isAuthorized(req)) {
    res.status(401).type('text/plain').send('unauthorized');
    return false;
  }
  return true;
}

const disconnectSession = (deps) => async (req, res) => {
  try {
    if (!adminAuthOrReject(req, res)) return;
    const arn = decodeURIComponent(req.params.arn);
    const transportId = decodeURIComponent(req.params.transportId);
    const reason = (req.body && req.body.reason) || 'admin disconnect';

    const tm = deps.transportManager;
    if (!tm || typeof tm.closeTransport !== 'function') {
      return res.status(503).json({ error: 'transportManager not wired' });
    }

    // Resolve the transport so we can include the participantId in the
    // emitted event. If it doesn't exist on this pod, the request is a
    // no-op — return 404 so the operator knows the transport id may
    // belong to a peer pod.
    const wt = tm.transports && tm.transports.get(transportId);
    if (!wt) {
      return res.status(404).json({
        error: 'transport not found on this pod',
        transportId,
        hint: 'check X-SFU-Node header from the original WHIP/WHEP 201 to route to the owning pod',
      });
    }
    const participantId = wt.participantId || null;

    const ok = await tm.closeTransport(transportId);
    if (!ok) {
      return res.status(500).json({ error: 'closeTransport returned false', transportId });
    }

    // Fan a participant.disconnected event so other channel subscribers
    // see the kick. The affected participant's own stage-WS subscriber
    // sees it too — clients should treat receipt of this event with
    // their own participantId as terminal (close the LvsClient).
    const hub = deps.streamEventsHub;
    if (hub && typeof hub.emit === 'function' && participantId) {
      try {
        hub.emit(arn, 'participant.disconnected', {
          participantId,
          transportId,
          reason,
        });
      } catch (err) {
        log.warn({ err: err.message, arn, transportId }, 'streamEventsHub.emit failed (non-fatal)');
      }
    }

    log.info({ arn, transportId, participantId, reason }, 'admin disconnected session');
    res.status(200).json({
      ok: true,
      arn,
      transportId,
      participantId,
      reason,
    });
  } catch (err) {
    log.error({ err: err.message }, 'disconnect session failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = { disconnectSession };
