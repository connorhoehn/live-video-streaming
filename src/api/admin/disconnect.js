// Admin moderation: kick a participant or a chat user.
//
// DELETE /api/admin/channels/:arn/participants/:participantId
//   - Closes the participant's WHIP/WHEP transports in :arn on this pod,
//     then takes the same cluster-wide path as the per-session disconnect
//     (./disconnect-session.js revokeParticipant): a denylist entry, so
//     every pod's DenyListWatcher closes its own copies and WHIP, WHEP and
//     the stage socket refuse the participant while it lives (the kick
//     sticks instead of the client simply reconnecting), and a
//     `participant.disconnected` stage event on every pod.
//   - Without the denylist (no Redis) the request is relayed to the
//     channel's owner pod (../channels/ownerRouting.js), which holds the
//     publisher's transports; the kick then does not stick.
//   - Mirrors AWS IVS Stages `DisconnectParticipantCommand`.
//   - Response: { ok, arn, participantId, transportsClosed,
//     transportsAttempted, reason, denylisted } — the counts are this
//     pod's; other pods close theirs asynchronously.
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
const { revokeParticipant } = require('./disconnect-session');
const { relayToOwner } = require('../channels/ownerRouting');
const { chatUserIdError } = require('../../chat/chatLimits');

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

    // No denylist to carry the kick to other pods: act on the owner pod.
    if (!(deps.denyList && deps.denyList.connected)
        && await relayToOwner(deps, arn, req, res, log)) return;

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

    const { denylisted } = await revokeParticipant(deps, { arn, participantId, reason });

    res.status(200).json({
      ok: true,
      arn,
      participantId,
      transportsClosed: closed,
      transportsAttempted: targets.length,
      reason,
      denylisted,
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
    const userIdError = chatUserIdError(userId);
    if (userIdError) return res.status(400).json({ error: userIdError });
    const reason = (req.body && req.body.reason) || 'admin disconnect';

    const hub = deps.chatHub;
    if (!hub || typeof hub.disconnectUser !== 'function') {
      return res.status(503).json({ error: 'chatHub not wired' });
    }

    const sent = await hub.disconnectUser({ arn, userId, reason, actor: { userId: 'server', credential: 'admin' } });
    res.status(200).json({ ok: true, arn, userId, broadcast: sent, reason });
  } catch (err) {
    log.error({ err: err.message }, 'disconnect chat user failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = { disconnectParticipant, disconnectChatUser };
