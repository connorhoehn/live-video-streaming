const log = require('../../log').child({ subsystem: 'api-channels' });
// POST /api/channels/:arn/participant-tokens
// Auth: Bearer streamKey (channel owner only).
// Body: { role: 'publisher'|'subscriber', participantId?: string, ttlSeconds?: number,
//         displayName?: string, attributes?: { [key]: string } }
//   ttlSeconds: positive integer, default 3600, clamped to
//   LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS (default 1209600 = 14 days, the
//   AWS IVS limit); a non-integer or non-positive value is a 400.
//   attributes: string values only, at most 1 KB in total (UTF-8 bytes of
//   every key plus every value, the IVS limit), keys at most 128 bytes, at
//   most 64 entries (src/auth/participantTokens.js validateAttributes); 400
//   otherwise. Carried in the token, shown on the participant resource
//   (GET /:arn/participants) and on the publisher's producer.added frames.
//
// Response (IVS-parity shape, audit finding G9 / Wave 8):
//   {
//     participantToken: {          ← IVS envelope (VNL reads .participantToken.token)
//       token, participantId,
//       expirationTime,            ← IVS field name
//       capabilities,              ← ['PUBLISH','SUBSCRIBE'] | ['SUBSCRIBE']
//       duration,                  ← minutes (IVS field)
//       attributes,                ← IVS field; {} when none were given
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
const { validateAttributes } = require('../../auth/participantAttributes');
const bearerAuthFactory = require('../../auth/bearerAuth');
const { parseCapEnv } = require('../../config/caps');

const DEFAULT_TTL_SECONDS = 3600;
// AWS IVS caps participant tokens at 14 days (20160 minutes).
const DEFAULT_MAX_TTL_SECONDS = 14 * 24 * 60 * 60;

// Upper bound on ttlSeconds, LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS
// (default 14 days). Read per request so an operator change applies without
// a restart. "No cap" spellings (0, unlimited) are not honoured: an
// unbounded publisher token is the thing this limit exists to prevent.
function maxTtlSeconds() {
  const v = parseCapEnv('LVS_PARTICIPANT_TOKEN_MAX_TTL_SECONDS', DEFAULT_MAX_TTL_SECONDS);
  return Number.isFinite(v) ? v : DEFAULT_MAX_TTL_SECONDS;
}

// Absent (undefined/null) → default. Otherwise a positive integer JSON
// number, clamped to the maximum; anything else is a 400. Strings are
// refused: jsonwebtoken reads a numeric string as milliseconds.
function resolveTtlSeconds(raw) {
  if (raw === undefined || raw === null) return { ok: true, ttlSeconds: DEFAULT_TTL_SECONDS };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    return { ok: false, error: 'ttlSeconds must be a positive integer' };
  }
  return { ok: true, ttlSeconds: Math.min(raw, maxTtlSeconds()) };
}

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
      const ttl = resolveTtlSeconds(req.body ? req.body.ttlSeconds : undefined);
      if (!ttl.ok) return res.status(400).json({ error: ttl.error });
      const { ttlSeconds } = ttl;
      const participantId = (req.body && typeof req.body.participantId === 'string' && req.body.participantId.trim())
        || mintParticipantId();
      if (role !== 'publisher' && role !== 'subscriber') {
        return res.status(400).json({ error: 'invalid role' });
      }
      const displayName = (req.body && typeof req.body.displayName === 'string' && req.body.displayName.trim()) || undefined;
      const attrs = validateAttributes(req.body ? req.body.attributes : undefined);
      if (!attrs.ok) return res.status(400).json({ error: attrs.error });
      const token = sign({ arn, role, participantId, displayName, attributes: attrs.attributes, ttlSeconds });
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
          attributes: attrs.attributes || {},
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
