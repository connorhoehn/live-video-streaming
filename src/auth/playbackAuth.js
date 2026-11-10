const log = require('../log').child({ subsystem: 'playback-auth' });
const jwt = require('jsonwebtoken');
const keys = require('./keys');
const { incAuthQueryToken } = require('../observability/metrics');
const flags = require('../config/flags');
const { checkPlaybackRestriction } = require('./playbackRestriction');
const { playbackViewerOf } = require('../services/viewerRevocations');

// Rate-limit deprecation warnings to at most one log per minute per
// (caller IP, path) tuple. Key: `${ip}:${path}` → expiry timestamp.
const _deprecWarnSeen = new Map();
const DEPREC_WARN_TTL_MS = 60_000;
const MAX_DEPREC_WARN_CACHE = 1024;

function _maybeWarnQueryToken(req, path) {
  const ip = (req.headers && req.headers['x-forwarded-for']) || req.socket?.remoteAddress || 'unknown';
  const key = `${ip}:${path}`;
  const now = Date.now();
  const expiry = _deprecWarnSeen.get(key);
  if (expiry && now < expiry) return; // already warned recently
  if (_deprecWarnSeen.size >= MAX_DEPREC_WARN_CACHE) _deprecWarnSeen.clear();
  _deprecWarnSeen.set(key, now + DEPREC_WARN_TTL_MS);
  log.warn({ path, caller: ip }, '[SECURITY] Deprecated ?token= query param used — migrate to Authorization: Bearer header (AUDIT-SECURITY-2026-06-13 #1)');
}

/**
 * Playback authorization middleware for HLS and WHEP endpoints.
 * Validates JWT tokens passed via ?token= query param when channel has authorized=true.
 *
 * Token claims:
 *   - channelArn: string (required)
 *   - exp: number (required, expiration timestamp)
 *   - viewerId: string (optional; the viewer a revoke names)
 *   - viewerSessionVersion: integer (optional, default 0; IVS
 *     viewer-session version — a revoke covers versions <= N)
 *   - viewerSession: string (optional; also the viewer id when viewerId
 *     is absent)
 *
 * Before any credential check, the channel's playback restriction policy
 * (allowed origins / countries, src/auth/playbackRestriction.js) applies to
 * every request, public channels included. A playback token whose viewer
 * session was revoked (src/services/viewerRevocations.js) is refused with
 * 403 VIEWER_SESSION_REVOKED; the token's viewer is left on
 * `req.playbackViewer`.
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
 * @param {string} [options.viewerId] - Viewer id a revoke can name
 * @param {number} [options.viewerSessionVersion] - Non-negative integer version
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
  if (options.viewerId) {
    payload.viewerId = options.viewerId;
  }
  if (Number.isSafeInteger(options.viewerSessionVersion) && options.viewerSessionVersion >= 0) {
    payload.viewerSessionVersion = options.viewerSessionVersion;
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
    // A kid selects its key; an unknown kid is fetched from the shared key
    // set in the background (rate-limited) and this attempt fails. Tokens
    // without a kid are tried against every key.
    const header = (jwt.decode(token, { complete: true }) || {}).header || {};
    const kid = typeof header.kid === 'string' && header.kid !== '' ? header.kid : null;
    const keyData = keys.load(kid ? { kid } : undefined);
    const candidates = kid
      ? keyData.allPublicKeys.filter((k) => k.kid === kid)
      : keyData.allPublicKeys;

    for (const keyInfo of candidates) {
      try {
        const decoded = jwt.verify(token, keyInfo.publicKey, {
          algorithms: ['RS256'],
          audience: 'playback', // Validate audience (hub#1031)
          issuer: 'live-video-streaming', // Validate issuer (hub#1031)
        });
        return decoded;
      } catch {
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

      // Allowed origins / countries, for every playback request.
      const restricted = checkPlaybackRestriction(req, channel);
      if (restricted) {
        log.info({ arn, code: restricted.code }, 'playback denied: restriction policy');
        return res.status(restricted.status).json({ error: restricted.error, code: restricted.code });
      }

      const requiresAuth = channel.authorized || channel.type === 'PRIVATE';
      if (!requiresAuth) {
        // Channel is public — let it through
        return next();
      }

      // Channel is private — require a credential for it.
      // Preferred: Authorization: Bearer <token> header. Any credential for
      // the arn works: a participant JWT (what lvs-client sends on WHEP),
      // the stream key, the admin token, or a playback token.
      // Legacy fallback: ?token= query param (AUDIT-SECURITY-2026-06-13 #1),
      // playback tokens only.
      let token = null;
      const authHeader = req.headers && (req.headers['authorization'] || req.headers['Authorization']);
      if (authHeader && /^Bearer\s+/i.test(authHeader)) {
        token = authHeader.replace(/^Bearer\s+/i, '').trim() || null;
      }
      if (token) {
        // Lazy require: channelAuth requires this module.
        const { channelCredential } = require('./channelAuth');
        // Playback tokens take the path below (it sets req.playbackToken).
        const mode = await channelCredential(req, arn, deps.channelStore, { playback: false });
        if (mode) {
          req.playbackAuthMode = mode;
          return next();
        }
      }

      if (!token && req.query && req.query.token) {
        if (!flags.LVS_LEGACY_QUERY_TOKEN_ENABLED) {
          log.warn({ arn }, '[SECURITY] ?token= query param rejected — LVS_LEGACY_QUERY_TOKEN_ENABLED=false');
          return res.status(401).json({
            error: 'Authorization required via Bearer header — query param tokens are disabled',
            code: 'QUERY_TOKEN_DISABLED',
          });
        }
        token = req.query.token;
        incAuthQueryToken('playback');
        _maybeWarnQueryToken(req, 'playback');
      }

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

      // A revoked viewer session (memory copy; WHEP re-checks against Redis).
      const viewer = playbackViewerOf(decoded);
      if (viewer && deps.viewerRevocations && deps.viewerRevocations.isRevokedCached(arn, viewer)) {
        log.info({ arn, viewerId: viewer.viewerId }, 'playback denied: viewer session revoked');
        return res.status(403).json({
          error: 'Viewer session revoked',
          code: 'VIEWER_SESSION_REVOKED',
        });
      }

      // Token is valid — attach decoded payload to request
      req.playbackToken = decoded;
      req.playbackViewer = viewer;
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
