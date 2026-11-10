'use strict';
/**
 * Channel-scoped credential check for the /api/channels/:arn/* routes.
 *
 * Accepted, each for :arn only:
 *   - ADMIN_TOKEN (Bearer) — operators and platform-api's server-side calls
 *   - the channel's stream key (Bearer) — the publisher's credential
 *   - a stage (participant) JWT minted for the arn (Bearer); `publisher: true`
 *     requires role=publisher. Chat tokens are refused: verifyAny accepts
 *     stage tokens only, and every stage token carries a media role.
 *   - a playback token for the arn — only when `playback: true` (read
 *     routes), as Bearer, or in `?token=` when `queryToken: true` (media a
 *     <video>/<img> element loads and so cannot send headers)
 *
 * Only playback tokens are ever read from the query string: they are
 * short-lived and audience-bound. No credential → 401, a credential for
 * something else → 403.
 */

const adminAuth = require('./adminAuth');
const { isOpsAuthorized } = require('./opsAuth');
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
 * Resolve how (if at all) `req` is authorized for `arn`.
 * @returns {Promise<string|null>} 'admin' | 'streamKey' | 'jwt' | 'playback' | null
 */
async function channelCredential(req, arn, channelStore, { publisher = false, playback = false, queryToken = false } = {}) {
  const tok = bearer(req);
  if (tok) {
    if (adminAuth.isAuthorized(req)) return 'admin';
    if (channelStore && typeof channelStore.resolveByKey === 'function') {
      const ch = await channelStore.resolveByKey(tok);
      if (ch && ch.arn === arn) return 'streamKey';
    }
    try {
      const decoded = verifyAny(tok);
      if (decoded && decoded.arn === arn && (!publisher || decoded.role === 'publisher')) {
        req.token = decoded;
        return 'jwt';
      }
    } catch (_) { /* not a stage token (chat, playback, bad signature, expired) */ }
    if (playback && !publisher && playbackTokenFor(tok, arn)) return 'playback';
  }
  if (playback && !publisher && queryToken && req.query && typeof req.query.token === 'string') {
    if (playbackTokenFor(req.query.token.trim(), arn)) return 'playback';
  }
  return null;
}

function hasAnyCredential(req, { queryToken = false } = {}) {
  return Boolean(bearer(req)) || Boolean(queryToken && req.query && req.query.token);
}

/**
 * Middleware factory.
 * @param {object} channelStore  needs resolveByKey(key) → channel | null
 * @param {object} [opts] see channelCredential
 */
function channelAuth(channelStore, opts = {}) {
  return async function channelAuthMiddleware(req, res, next) {
    try {
      if (!hasAnyCredential(req, opts)) {
        return res.status(401).json({ error: 'missing bearer token' });
      }
      const arn = decodeURIComponent(req.params.arn);
      const mode = await channelCredential(req, arn, channelStore, opts);
      if (!mode) return res.status(403).json({ error: 'invalid credentials' });
      req.authMode = mode;
      return next();
    } catch (e) {
      return res.status(500).json({ error: 'auth check failed' });
    }
  };
}

/** OPS_TOKEN or ADMIN_TOKEN (destructive operator actions). */
function opsOrAdmin(req, res, next) {
  if (!process.env.OPS_TOKEN && !process.env.ADMIN_TOKEN) {
    return res.status(500).json({ error: 'server misconfigured: OPS_TOKEN / ADMIN_TOKEN unset' });
  }
  if (!bearer(req)) return res.status(401).json({ error: 'missing bearer token' });
  if (isOpsAuthorized(req) || adminAuth.isAuthorized(req)) return next();
  return res.status(403).json({ error: 'ops or admin token required' });
}

module.exports = { channelAuth, channelCredential, opsOrAdmin };
