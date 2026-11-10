'use strict';

/**
 * POST /api/channels/:arn/viewer-sessions/revoke   (AWS IVS RevokeViewerSession)
 *
 * Body: { viewerId: string, viewerSessionVersionsLessThanOrEqualTo?: integer >= 0 (default 0) }
 * 200:  { channelArn, viewerId, viewerSessionVersionsLessThanOrEqualTo, expiresAt }
 *       `viewerSessionVersionsLessThanOrEqualTo` is the version now revoked
 *       (the higher of this call's and any earlier revoke still in force);
 *       `expiresAt` is when the revocation lapses (the playback-token max TTL
 *       from now, by which time every token it covers has expired).
 * 400 bad body, 401 no credential, 403 wrong credential, 404 no such
 * channel, 503 revocation store unavailable.
 *
 * Every pod refuses the viewer's playback tokens with version <= N on WHEP
 * and HLS from then on and closes the viewer's open WHEP transports
 * (src/services/viewerRevocations.js, src/workers/viewerRevocationWatcher.js).
 * HLS segments already fetched keep playing; the next manifest or segment
 * request is refused.
 *
 * Auth: a control-plane call, so the channel's stream key, the admin token
 * or the ops token — not a participant JWT.
 */

const express = require('express');
const log = require('../../log').child({ subsystem: 'api-viewer-sessions' });
const adminAuth = require('../../auth/adminAuth');
const { isOpsAuthorized } = require('../../auth/opsAuth');
const { viewerIdError, versionError } = require('../../services/viewerRevocations');

const BODY_FIELDS = ['viewerId', 'viewerSessionVersionsLessThanOrEqualTo'];

function bearer(req) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  return m ? m[1].trim() : null;
}

function ownerAuth(deps) {
  return async function viewerSessionOwnerAuth(req, res, next) {
    try {
      const tok = bearer(req);
      if (!tok) return res.status(401).json({ error: 'missing bearer token' });
      if (adminAuth.isAuthorized(req) || isOpsAuthorized(req)) return next();
      const arn = decodeURIComponent(req.params.arn);
      const store = deps.channelStore;
      const ch = store && typeof store.resolveByKey === 'function' ? await store.resolveByKey(tok) : null;
      if (ch && ch.arn === arn) return next();
      return res.status(403).json({ error: 'stream key, admin or ops token required' });
    } catch (_) {
      return res.status(500).json({ error: 'auth check failed' });
    }
  };
}

function revoke(deps) {
  return async function revokeViewerSession(req, res) {
    const arn = decodeURIComponent(req.params.arn);
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'body must be a JSON object' });
    }
    const unknown = Object.keys(body).filter((k) => !BODY_FIELDS.includes(k));
    if (unknown.length) return res.status(400).json({ error: `unknown field(s): ${unknown.join(', ')}` });
    const idErr = viewerIdError(body.viewerId);
    if (idErr) return res.status(400).json({ error: idErr });
    const version = body.viewerSessionVersionsLessThanOrEqualTo === undefined
      ? 0 : body.viewerSessionVersionsLessThanOrEqualTo;
    const vErr = versionError(version, 'viewerSessionVersionsLessThanOrEqualTo');
    if (vErr) return res.status(400).json({ error: vErr });

    const revocations = deps.viewerRevocations;
    if (!revocations || typeof revocations.revoke !== 'function') {
      return res.status(503).json({ error: 'viewer session revocation not available' });
    }
    try {
      if (!(await deps.channelStore.get(arn))) return res.status(404).json({ error: 'Channel not found' });
      const result = await revocations.revoke(arn, body.viewerId, { versionsLessThanOrEqualTo: version });
      if (!result) return res.status(503).json({ error: 'viewer session revocation not available' });
      return res.status(200).json({
        channelArn: arn,
        viewerId: body.viewerId,
        viewerSessionVersionsLessThanOrEqualTo: result.maxVersion,
        expiresAt: result.expiresAt,
      });
    } catch (err) {
      log.error({ err: err.message, arn }, 'viewer session revoke failed');
      return res.status(500).json({ error: 'viewer session revoke failed' });
    }
  };
}

/**
 * Middleware chain for the route: auth, a small JSON body parser (the app has
 * no global one), the handler.
 */
module.exports = (deps) => [
  ownerAuth(deps),
  express.json({ limit: '4kb' }),
  revoke(deps),
];
module.exports.revoke = revoke;
module.exports.ownerAuth = ownerAuth;
