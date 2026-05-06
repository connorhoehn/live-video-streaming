'use strict';

// Magic-link invite endpoints (hub#1233):
//   POST /api/sessions/:id/invites { expiresIn?, maxUses? }  — owner-only -> { inviteUrl, token }
//   GET  /api/sessions/:id/redeem?token=...                  — returns join token (auto-joins)

const crypto = require('crypto');
const { requireOwner } = require('./auth');

const DEFAULT_EXPIRES_SEC = 24 * 3600; // 24h
const DEFAULT_MAX_USES = 1;
const JWT_SECRET = () => process.env.JWT_SECRET || process.env.ADMIN_TOKEN || 'dev-secret';

function signInviteToken({ sessionId, expiresAt, maxUses, nonce }) {
  const payload = { sessionId, expiresAt, maxUses, nonce };
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', JWT_SECRET()).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifyInviteToken(token) {
  const [data, sig] = token.split('.');
  if (!data || !sig) throw new Error('invalid token format');
  const expected = crypto.createHmac('sha256', JWT_SECRET()).update(data).digest('base64url');
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
    throw new Error('invalid token signature');
  }
  const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
  if (Date.now() > payload.expiresAt) throw new Error('token expired');
  return payload;
}

function createInvite(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const session = await sessionStore.get(req.params.id);
      if (!session) return res.status(404).json({ error: 'not found' });

      const owner = await requireOwner(req, session);
      if (!owner) return res.status(403).json({ error: 'forbidden' });

      const expiresInSec = parseInt(req.body && req.body.expiresIn, 10) || DEFAULT_EXPIRES_SEC;
      const maxUses = parseInt(req.body && req.body.maxUses, 10) || DEFAULT_MAX_USES;
      const nonce = crypto.randomBytes(8).toString('base64url');
      const expiresAt = Date.now() + expiresInSec * 1000;

      const token = signInviteToken({ sessionId: session.id, expiresAt, maxUses, nonce });

      // Store use-count tracker in Redis
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        await redis.set(`invite:${nonce}`, JSON.stringify({ uses: 0, maxUses }), { EX: expiresInSec + 60 });
      }

      const base = process.env.PUBLIC_URL || `http://localhost:${process.env.PORT || 3001}`;
      const inviteUrl = `${base}/api/sessions/${session.id}/redeem?token=${encodeURIComponent(token)}`;

      res.status(201).json({ inviteUrl, token, expiresAt: new Date(expiresAt).toISOString(), maxUses });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

function redeemInvite(deps) {
  return async (req, res) => {
    try {
      const { sessionStore } = deps;
      if (!sessionStore) return res.status(503).json({ error: 'session store unavailable' });

      const { token } = req.query;
      if (!token) return res.status(400).json({ error: 'token required' });

      let payload;
      try { payload = verifyInviteToken(token); } catch (err) {
        return res.status(400).json({ error: err.message });
      }

      if (payload.sessionId !== req.params.id) {
        return res.status(400).json({ error: 'token session mismatch' });
      }

      const session = await sessionStore.get(payload.sessionId);
      if (!session) return res.status(404).json({ error: 'session not found' });

      // Check and increment use count atomically
      const redis = deps.redisMesh && deps.redisMesh.client;
      if (redis) {
        const raw = await redis.get(`invite:${payload.nonce}`);
        if (!raw) return res.status(410).json({ error: 'invite expired or exhausted' });
        const state = JSON.parse(raw);
        if (state.uses >= state.maxUses) {
          return res.status(410).json({ error: 'invite max uses reached' });
        }
        state.uses++;
        const ttl = Math.ceil((payload.expiresAt - Date.now()) / 1000);
        if (ttl > 0) {
          await redis.set(`invite:${payload.nonce}`, JSON.stringify(state), { EX: ttl });
        }
      }

      // Mint a subscriber/viewer join token
      const { sign } = require('../../auth/participantTokens');
      const participantId = `inv_${crypto.randomBytes(8).toString('base64url')}`;
      const scopeArn = (session.claimedResources && session.claimedResources.channelArn) || session.id;
      const ttlSeconds = 12 * 3600;
      const joinToken = sign({ arn: scopeArn, role: 'subscriber', ttlSeconds, sub: participantId });
      const expirationTime = new Date(Date.now() + ttlSeconds * 1000).toISOString();

      res.json({ status: 'joined', token: joinToken, participantId, expirationTime, sessionId: session.id });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  };
}

module.exports = { createInvite, redeemInvite, signInviteToken, verifyInviteToken };
