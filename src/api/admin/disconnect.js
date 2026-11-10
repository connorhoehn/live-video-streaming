// Admin moderation: kick a participant or a chat user.
//
// DELETE /api/admin/channels/:arn/participants/:participantId
//   - Closes any WHIP/WHEP transports owned by participantId on this pod.
//   - Mirrors AWS IVS Stages `DisconnectParticipantCommand`.
//
// DELETE /api/admin/channels/:arn/chat-users/:userId
//   - Emits IVS-Chat USER_DISCONNECTED event into the chat WS room and
//     closes any open WebSockets for that userId.
//   - Mirrors AWS IVS Chat `DisconnectUserCommand`.
//
// Both endpoints are bearer-token-gated against OPS_TOKEN (write mutations).
// OPS_TOKEN falls back to ADMIN_TOKEN when OPS_TOKEN is unset (backward-compat).
// See src/auth/opsAuth.js for the two-tier token scheme.

'use strict';

const log = require('../../log').child({ subsystem: 'api-admin' });
const { isOpsAuthorized } = require('../../auth/opsAuth');

function opsAuthOrReject(req, res) {
  // Mirror the shared middleware's split between "misconfigured" (500) and
  // "unauthorized" (401), but inside a handler — so we can keep these routes
  // mounted directly via app.delete(...) rather than reshaping them as a
  // router.use(opsAuth) sub-router.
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

const disconnectParticipant = (deps) => async (req, res) => {
  try {
    if (!opsAuthOrReject(req, res)) return;
    const arn = decodeURIComponent(req.params.arn);
    const participantId = decodeURIComponent(req.params.participantId);
    const reason = (req.body && req.body.reason) || 'admin disconnect';

    const tm = deps.transportManager;
    if (!tm || typeof tm.getTransportsByParticipant !== 'function') {
      return res.status(503).json({ error: 'transportManager not wired' });
    }

    const byParticipant = tm.getTransportsByParticipant();
    // Participant ids are only unique within a channel (two channels can each
    // have a `host`), so only close this participant's transports in :arn.
    const targets = (byParticipant[participantId] || []).filter((t) => t && t.roomId === arn);
    let closed = 0;
    for (const t of targets) {
      try {
        const ok = await tm.closeTransport(t.id);
        if (ok) closed += 1;
      } catch (err) {
        // Don't bail — best-effort sweep across multiple transports.
        log.warn({ transportId: t.id, err: err && err.message }, 'close transport failed');
      }
    }

    res.status(200).json({
      ok: true,
      arn,
      participantId,
      transportsClosed: closed,
      transportsAttempted: targets.length,
      reason,
    });
  } catch (err) {
    log.error({ err: err.message }, 'disconnect participant failed');
    res.status(500).json({ error: err.message });
  }
};

const disconnectChatUser = (deps) => async (req, res) => {
  try {
    if (!opsAuthOrReject(req, res)) return;
    const arn = decodeURIComponent(req.params.arn);
    const userId = decodeURIComponent(req.params.userId);
    const reason = (req.body && req.body.reason) || 'admin disconnect';

    const hub = deps.chatHub;
    if (!hub || typeof hub.disconnectUser !== 'function') {
      return res.status(503).json({ error: 'chatHub not wired' });
    }

    const sent = await hub.disconnectUser({ arn, userId, reason });
    res.status(200).json({ ok: true, arn, userId, broadcast: sent, reason });
  } catch (err) {
    log.error({ err: err.message }, 'disconnect chat user failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = { disconnectParticipant, disconnectChatUser };
