const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/participant-tokens
// Auth: Bearer streamKey (channel owner only).
// Body: { role: 'publisher'|'subscriber', participantId?: string, ttlSeconds?: number }
//
// Response (IVS-parity shape, audit finding G9 / Wave 8):
//   {
//     participantToken: {          ← IVS envelope (VNL reads .participantToken.token)
//       token, participantId,
//       expirationTime,            ← IVS field name
//       capabilities,              ← ['PUBLISH','SUBSCRIBE'] | ['SUBSCRIBE']
//       duration,                  ← minutes (IVS field)
//       expiresAt,                 ← @deprecated  kept for back-compat
//     },
//     // @deprecated top-level fields — kept for back-compat with WSG + older callers
//     token, participantId, expiresAt, role, arn
//   }
//
// Caller-supplied participantId wins (stable IDs across reconnects). When
// omitted, a UUID is minted. The id is embedded in the JWT claim so the
// SFU's WHIP handler can attribute the producer to the right participant
// and the @local-ivs/web-broadcast shim's isLocal detection works.

const crypto = require('crypto');
const { sign } = require('../../auth/participantTokens');
const bearerAuthFactory = require('../../auth/bearerAuth');

function mintParticipantId() {
  // crypto.randomUUID is available on node 14.17+. Use it directly rather
  // than pulling in a dep.
  return (crypto.randomUUID && crypto.randomUUID())
    || `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

module.exports = (deps) => {
  const auth = bearerAuthFactory(deps.channelStore)({ allowStreamKey: true, allowJwt: false });

  return [auth, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const role = (req.body && req.body.role) || 'subscriber';
      const ttlSeconds = (req.body && req.body.ttlSeconds) || 3600;
      const participantId = (req.body && typeof req.body.participantId === 'string' && req.body.participantId.trim())
        || mintParticipantId();
      if (role !== 'publisher' && role !== 'subscriber') {
        return res.status(400).json({ error: 'invalid role' });
      }
      const displayName = (req.body && typeof req.body.displayName === 'string' && req.body.displayName.trim()) || undefined;
      const token = sign({ arn, role, participantId, displayName, ttlSeconds });
      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      const capabilities = role === 'publisher' ? ['PUBLISH', 'SUBSCRIBE'] : ['SUBSCRIBE'];
      const durationMinutes = Math.floor(ttlSeconds / 60);
      res.json({
        // IVS-parity envelope (G9) — VNL reads .participantToken.token / .participantId / .expirationTime
        participantToken: {
          token,
          participantId,
          expirationTime: expiresAt,  // IVS field name
          capabilities,
          duration: durationMinutes,
          // @deprecated — kept inside the sub-object for any caller that spread the envelope
          expiresAt,
        },
        // @deprecated top-level fields — preserved for back-compat with WSG + pre-G9 callers
        token,
        participantId,
        expiresAt,
        role,
        arn,
      });
    } catch (e) {
      log.error({ err: e.message }, 'participant-token mint failed');
      res.status(500).json({ error: e.message });
    }
  }];
};
