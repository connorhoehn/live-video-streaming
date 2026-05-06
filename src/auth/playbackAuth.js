const log = require('../log').child({ subsystem: 'playback-auth' });
const jwt = require('jsonwebtoken');
const keys = require('./keys');

/**
 * Playback authorization middleware for HLS and WHEP endpoints.
 * Validates JWT tokens passed via ?token= query param when channel has authorized=true.
 *
 * Token claims:
 *   - channelArn: string (required)
 *   - exp: number (required, expiration timestamp)
 *   - viewerSession: string (optional, for viewer tracking)
 *
 * Usage:
 *   const playbackAuth = require('./auth/playbackAuth');
 *   router.get('/hls/playlist.m3u8', playbackAuth(deps), handler);
 */

/**
 * Generate a playback token for a channel.
 * @param {string} channelArn - Channel ARN
 * @param {object} options
 * @param {number} [options.ttlSeconds=300] - Token validity duration (default 5min for viewers)
 * @param {string} [options.viewerSession] - Viewer session ID for tracking
 * @returns {string} Signed JWT token
 */
function generatePlaybackToken(channelArn, options = {}) {
  const ttlSeconds = options.ttlSeconds || 300; // 5 minutes default (hub#1031)
  const keyData = keys.load();

  const payload = {
    channelArn,
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
    iat: Math.floor(Date.now() / 1000),
    aud: 'playback', // Prevent token replay across different endpoints (hub#1031)
    iss: 'live-video-streaming', // Issuer validation (hub#1031)
  };

  if (options.viewerSession) {
    payload.viewerSession = options.viewerSession;
  }

  const token = jwt.sign(payload, keyData.activeKey.privateKey, {
    algorithm: 'RS256',
    keyid: keyData.activeKey.kid,
  });

  return token;
}

/**
 * Verify a playback token.
 * @param {string} token - JWT token
 * @returns {object|null} Decoded payload if valid, null otherwise
 */
function verifyPlaybackToken(token) {
  try {
    const keyData = keys.load();

    // Try each public key (supports rotation)
    for (const keyInfo of keyData.allPublicKeys) {
      try {
        const decoded = jwt.verify(token, keyInfo.publicKey, {
          algorithms: ['RS256'],
          audience: 'playback', // Validate audience (hub#1031)
          issuer: 'live-video-streaming', // Validate issuer (hub#1031)
        });
        return decoded;
      } catch (err) {
        // Try next key
        continue;
      }
    }
    return null;
  } catch (err) {
    log.warn({ err: err.message }, 'token verification failed');
    return null;
  }
}

/**
 * Express middleware factory for playback authorization.
 * @param {object} deps - Application dependencies
 * @param {object} deps.channelStore - Channel metadata store
 * @returns {Function} Express middleware
 */
function playbackAuthMiddleware(deps) {
  return async (req, res, next) => {
    try {
      const arn = decodeURIComponent(req.params.arn);

      // Check if channel requires authorization (hub#802)
      // Both authorized=true (legacy) and type=PRIVATE require tokens
      const channel = await deps.channelStore.get(arn);
      if (!channel) {
        // Channel doesn't exist — let it through, 404 handled by handler
        return next();
      }

      const requiresAuth = channel.authorized || channel.type === 'PRIVATE';
      if (!requiresAuth) {
        // Channel is public — let it through
        return next();
      }

      // Channel is private — require token
      const token = req.query.token;
      if (!token) {
        log.info({ arn }, 'playback denied: missing token for authorized channel');
        return res.status(403).json({
          error: 'Authorization required',
          code: 'TOKEN_MISSING',
        });
      }

      const decoded = verifyPlaybackToken(token);
      if (!decoded) {
        log.info({ arn }, 'playback denied: invalid token');
        return res.status(403).json({
          error: 'Invalid or expired token',
          code: 'TOKEN_INVALID',
        });
      }

      // Verify token is for this channel
      if (decoded.channelArn !== arn) {
        log.info({ arn, tokenArn: decoded.channelArn }, 'playback denied: token ARN mismatch');
        return res.status(403).json({
          error: 'Token not valid for this channel',
          code: 'TOKEN_ARN_MISMATCH',
        });
      }

      // Token is valid — attach decoded payload to request
      req.playbackToken = decoded;
      next();
    } catch (err) {
      log.error({ err: err.message }, 'playback auth middleware error');
      res.status(500).json({ error: 'Authorization check failed' });
    }
  };
}

module.exports = playbackAuthMiddleware;
module.exports.generatePlaybackToken = generatePlaybackToken;
module.exports.verifyPlaybackToken = verifyPlaybackToken;
