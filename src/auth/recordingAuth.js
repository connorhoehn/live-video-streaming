'use strict';
/**
 * Auth for recording artifacts — the recording list, segment files (MP4s and
 * transcript.json) and the recording thumbnail under /api/channels/:arn/.
 *
 * Accepted, each scoped to :arn:
 *   - ADMIN_TOKEN as a Bearer header (platform-api's server-side reads)
 *   - the channel's stream key (Bearer)
 *   - a participant JWT minted for this arn (Bearer)
 *   - a playback token for this arn (Bearer, or `?token=` when the route
 *     allows it: a <video src> or <img src> cannot send headers)
 *
 * Only playback tokens are read from the query string: they are short-lived,
 * audience-bound and per-channel. The admin token, stream keys and
 * participant tokens never go in a URL.
 *
 * No credential → 401; a credential for something else → 403.
 */

const adminAuth = require('./adminAuth');
const { verifyAny } = require('./bearerAuth');
const { verifyPlaybackToken } = require('./playbackAuth');

function bearer(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function playbackTokenFor(tok, arn) {
  const decoded = verifyPlaybackToken(tok);
  return Boolean(decoded && decoded.channelArn === arn);
}

/**
 * @param {object} channelStore  needs resolveByKey(key) → channel | null
 * @param {object} [opts]
 * @param {boolean} [opts.allowQueryToken=false]  read a playback token from ?token=
 */
function recordingAuth(channelStore, { allowQueryToken = false } = {}) {
  return async function recordingAuthMiddleware(req, res, next) {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const tok = bearer(req);
      const queryTok = allowQueryToken && req.query && typeof req.query.token === 'string'
        ? req.query.token.trim()
        : null;

      if (!tok && !queryTok) {
        return res.status(401).json({ error: 'missing bearer token' });
      }

      if (tok) {
        if (adminAuth.isAuthorized(req)) {
          req.authMode = 'admin';
          return next();
        }
        if (channelStore && typeof channelStore.resolveByKey === 'function') {
          const ch = await channelStore.resolveByKey(tok);
          if (ch && ch.arn === arn) {
            req.authMode = 'streamKey';
            return next();
          }
        }
        try {
          const decoded = verifyAny(tok);
          if (decoded && decoded.arn === arn) {
            req.authMode = 'jwt';
            return next();
          }
        } catch (_) { /* not a participant token — try playback below */ }
        if (playbackTokenFor(tok, arn)) {
          req.authMode = 'playback';
          return next();
        }
      }

      if (queryTok && playbackTokenFor(queryTok, arn)) {
        req.authMode = 'playback';
        return next();
      }

      return res.status(403).json({ error: 'invalid credentials' });
    } catch (e) {
      return res.status(500).json({ error: 'auth check failed' });
    }
  };
}

module.exports = recordingAuth;
