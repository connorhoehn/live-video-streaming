const log = require('../../log').child({ subsystem: 'api-channels' });
const { generatePlaybackToken } = require('../../auth/playbackAuth');
const bearerAuthFactory = require('../../auth/bearerAuth');

/**
 * POST /api/channels/:arn/playback-tokens
 * Generate a short-lived JWT token for HLS/WHEP playback of an authorized channel.
 *
 * Request body:
 *   {
 *     "ttlSeconds": 3600,      // optional, default 3600 (1 hour)
 *     "viewerSession": "..."   // optional, for viewer tracking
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
      const { ttlSeconds = 3600, viewerSession } = req.body || {};

      // Validate channel exists
      const channel = await deps.channelStore.get(arn);
      if (!channel) {
        return res.status(404).json({ error: 'Channel not found' });
      }

      // Generate token
      const token = generatePlaybackToken(arn, {
        ttlSeconds: Math.min(ttlSeconds, 86400), // Cap at 24 hours
        viewerSession: viewerSession || `viewer-${Date.now()}`,
      });

      const expiresAt = new Date(Date.now() + Math.min(ttlSeconds, 86400) * 1000);

      log.info({ arn, ttlSeconds, expiresAt }, 'playback token generated');

      res.status(200).json({
        token,
        expiresAt: expiresAt.toISOString(),
      });
    } catch (err) {
      log.error({ err: err.message }, 'playback token generation failed');
      res.status(500).json({ error: err.message });
    }
  }];
};
