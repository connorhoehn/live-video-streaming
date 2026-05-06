'use strict';

// GET /api/sessions/:id/caption-credentials — short-lived STT signing creds (hub#1194).
// Owner-only, requires captionsEnabled=true on session.
// If STT_BACKEND=server-side (default), returns an HMAC-signed internal token.
// If STT_BACKEND=aws-transcribe, returns scoped Cognito identity (stub).

const crypto = require('crypto');
const { resolveOwnerId, isAdminToken } = require('./auth');

const TTL_SEC = 15 * 60; // 15 min

function makeScopedToken(sessionId, ownerId) {
  const expiresAt = Math.floor(Date.now() / 1000) + TTL_SEC;
  const secret = process.env.JWT_SECRET || process.env.ADMIN_TOKEN || 'dev-secret';
  const payload = Buffer.from(JSON.stringify({ sessionId, sub: ownerId, expiresAt, scope: 'captions' })).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64url');
  return { token: `${payload}.${sig}`, expiresAt: new Date(expiresAt * 1000).toISOString() };
}

function getCaptionCredentials(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      if (!isAdminToken(req)) {
        const userId = await resolveOwnerId(req);
        if (!userId || userId !== session.ownerId) {
          return res.status(403).json({ error: 'owner only' });
        }
      }

      if (!session.captionsEnabled || session.captionsEnabled === 'false') {
        return res.status(409).json({ error: 'captions not enabled for this session' });
      }

      const backend = process.env.STT_BACKEND || 'none';

      if (backend === 'aws-transcribe') {
        // Stub: real impl would call Cognito GetCredentialsForIdentity
        return res.json({
          backend: 'aws-transcribe',
          region: process.env.AWS_REGION || 'us-east-1',
          identityPoolId: process.env.COGNITO_IDENTITY_POOL_ID || null,
          note: 'Configure COGNITO_IDENTITY_POOL_ID to receive real credentials',
          expiresAt: new Date(Date.now() + TTL_SEC * 1000).toISOString(),
        });
      }

      // Server-side or none: return internal HMAC token for ingestCaption endpoint
      const { token, expiresAt } = makeScopedToken(session.id, session.ownerId);
      res.json({
        backend: backend === 'none' ? 'server-side' : backend,
        token,
        ingestUrl: `${process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3001}`}/api/sessions/${session.id}/captions`,
        expiresAt,
      });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { getCaptionCredentials };
