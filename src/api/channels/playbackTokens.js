const log = require('../../log').child({ subsystem: 'api-channels' });
const { generatePlaybackToken } = require('../../auth/playbackAuth');
const bearerAuthFactory = require('../../auth/bearerAuth');
const { parseCapEnv } = require('../../config/caps');
const { viewerIdError, versionError } = require('../../services/viewerRevocations');

const DEFAULT_TTL_SECONDS = 3600;
const DEFAULT_MAX_TTL_SECONDS = 86400; // 24 h

// Upper bound on ttlSeconds, LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS (default
// 24 h). "No cap" spellings (0, unlimited) are not honoured.
function maxTtlSeconds() {
  const v = parseCapEnv('LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS', DEFAULT_MAX_TTL_SECONDS);
  return Number.isFinite(v) ? v : DEFAULT_MAX_TTL_SECONDS;
}

// Absent (undefined/null) → default; otherwise a positive integer JSON
// number, clamped to the maximum; anything else is a 400.
function resolveTtlSeconds(raw) {
  if (raw === undefined || raw === null) return { ok: true, ttlSeconds: DEFAULT_TTL_SECONDS };
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw <= 0) {
    return { ok: false, error: 'ttlSeconds must be a positive integer' };
  }
  return { ok: true, ttlSeconds: Math.min(raw, maxTtlSeconds()) };
}

/**
 * POST /api/channels/:arn/playback-tokens
 * Generate a short-lived JWT token for HLS/WHEP playback of an authorized channel.
 *
 * Request body:
 *   {
 *     "ttlSeconds": 3600,      // optional positive integer, default 3600 (1 hour),
 *                              // clamped to LVS_PLAYBACK_TOKEN_MAX_TTL_SECONDS
 *                              // (default 86400); anything else → 400
 *     "viewerSession": "...",  // optional, for viewer tracking; also the
 *                              // viewer id a revoke names when viewerId is absent
 *     "viewerId": "...",       // optional, 1-128 chars: the viewer a
 *                              // RevokeViewerSession names
 *     "viewerSessionVersion": 0 // optional non-negative integer (default 0);
 *                              // a revoke covers versions <= N, so mint a
 *                              // higher version to let a revoked viewer back
 *   }
 *
 * Response:
 *   {
 *     "token": "eyJhbGc...",
 *     "expiresAt": "2026-05-04T20:00:00.000Z"
 *   }
 */
module.exports = (deps) => {
  // Require authentication — only channel owners or admins can mint playback tokens
  const auth = bearerAuthFactory(deps.channelStore)({
    allowStreamKey: true,
    allowJwt: true,
    requireRole: 'publisher' // Publisher role can mint viewer tokens
  });

  return [auth, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const { viewerSession, viewerId, viewerSessionVersion } = req.body || {};
      const ttl = resolveTtlSeconds(req.body ? req.body.ttlSeconds : undefined);
      if (!ttl.ok) return res.status(400).json({ error: ttl.error });
      if (viewerId !== undefined) {
        const err = viewerIdError(viewerId);
        if (err) return res.status(400).json({ error: err });
      }
      if (viewerSessionVersion !== undefined) {
        const err = versionError(viewerSessionVersion);
        if (err) return res.status(400).json({ error: err });
      }
      const { ttlSeconds } = ttl;

      // Validate channel exists. Skip the check for admin-role callers —
      // platform-api proxies recording playback-token requests using the
      // ADMIN_TOKEN and channels are ephemeral (reaped shortly after the
      // live session ends). The recording artifact outlives the channel,
      // so the admin caller has already authorized via DDB recording
      // metadata; re-requiring the channel row here would 404 every
      // playback-token request for any recording older than the channel
      // TTL → 502 to the FE.
      // bearerAuth populates req.token (decoded JWT) + req.authMode
      // ('streamKey' | 'jwt' | 'admin'). admin = ADMIN_TOKEN wildcard
      // — see src/auth/bearerAuth.js:71-77.
      const isAdmin = req.authMode === 'admin' || (req.token && req.token.role === 'admin');
      const channel = await deps.channelStore.get(arn);
      if (!channel && !isAdmin) {
        return res.status(404).json({ error: 'Channel not found' });
      }

      // Generate token
      const token = generatePlaybackToken(arn, {
        ttlSeconds,
        viewerSession: viewerSession || `viewer-${Date.now()}`,
        ...(viewerId !== undefined ? { viewerId } : {}),
        ...(viewerSessionVersion !== undefined ? { viewerSessionVersion } : {}),
      });

      const expiresAt = new Date(Date.now() + ttlSeconds * 1000);

      log.info({ arn, ttlSeconds, expiresAt }, 'playback token generated');

      res.status(200).json({
        token,
        expiresAt: expiresAt.toISOString(),
        ...(viewerId !== undefined ? { viewerId } : {}),
        ...(viewerSessionVersion !== undefined ? { viewerSessionVersion } : {}),
      });
    } catch (err) {
      log.error({ err: err.message }, 'playback token generation failed');
      res.status(500).json({ error: err.message });
    }
  }];
};

module.exports.maxTtlSeconds = maxTtlSeconds;
