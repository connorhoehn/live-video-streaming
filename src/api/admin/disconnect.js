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
// Both endpoints are bearer-token-gated against `ADMIN_TOKEN`.

'use strict';

function isAuthorized(req) {
  const expected = process.env.ADMIN_TOKEN || 'admin';
  const auth = req.headers.authorization || '';
  const m = auth.match(/^Bearer\s+(.+)$/i);
  return Boolean(m && m[1] === expected);
}

const disconnectParticipant = (deps) => async (req, res) => {
  try {
    if (!isAuthorized(req)) return res.status(401).type('text/plain').send('unauthorized');
    const arn = decodeURIComponent(req.params.arn);
    const participantId = decodeURIComponent(req.params.participantId);
    const reason = (req.body && req.body.reason) || 'admin disconnect';

    const tm = deps.transportManager;
    if (!tm || typeof tm.getTransportsByParticipant !== 'function') {
      return res.status(503).json({ error: 'transportManager not wired' });
    }

    const byParticipant = tm.getTransportsByParticipant();
    const targets = byParticipant[participantId] || [];
    let closed = 0;
    for (const t of targets) {
      try {
        const ok = await tm.closeTransport(t.id);
        if (ok) closed += 1;
      } catch (err) {
        // Don't bail — best-effort sweep across multiple transports.
        console.warn(`[admin/disconnect] close ${t.id} failed: ${err && err.message}`);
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
    console.error('[admin/disconnect-participant] failed:', err);
    res.status(500).json({ error: err.message });
  }
};

const disconnectChatUser = (deps) => async (req, res) => {
  try {
    if (!isAuthorized(req)) return res.status(401).type('text/plain').send('unauthorized');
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
    console.error('[admin/disconnect-chat-user] failed:', err);
    res.status(500).json({ error: err.message });
  }
};

module.exports = { disconnectParticipant, disconnectChatUser };
