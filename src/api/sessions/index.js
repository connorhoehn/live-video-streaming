'use strict';
/**
 * /api/sessions alias layer — Path B gateway VNL→LVS cutover.
 *
 * Three routes map the gateway's VNL-shaped session contract onto existing
 * channelStore + participantToken primitives so websocket-gateway can point
 * VNL_API_URL at this service without changing its social-api code.
 *
 *   POST /api/sessions              → create LVS channel, return session shape
 *   POST /api/sessions/:id/join     → mint participant token for channel
 *   POST /api/sessions/:id/end      → delete channel
 *
 * The sessionId is the channelArn (stable string PK). :id params arrive
 * URL-encoded; we decode internally so callers can pass the raw ARN.
 */

const express = require('express');
const { sign: signParticipantToken } = require('../../auth/participantTokens');
const log = require('../../log').child({ subsystem: 'api-sessions' });

const crypto = require('crypto');

function mintParticipantId() {
  return (crypto.randomUUID && crypto.randomUUID()) ||
    `p-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

module.exports = (deps) => {
  const router = express.Router();
  const { channelStore } = deps;

  // Cognito JWT validation is wired PER-ROUTE on the 3 lifecycle endpoints
  // (POST /, /:id/join, /:id/end). Mount-level cognito would also gate the
  // /api/sessions/<arn>/* channels-router alias (mounted alongside this
  // router at the same prefix), but those alias routes use participant
  // tokens / stream keys — not Cognito — so the gates must be disjoint.
  // Tests that don't pass cognitoAuth get a no-op pass-through.
  const cognitoAuth = deps.cognitoAuth || ((_req, _res, next) => next());

  // ── POST /api/sessions ─────────────────────────────────────────────────────
  // Body: { name?, type?, creatorId, metadata? }
  // Returns: { sessionId, channelArn, createdAt, joinUrl, viewerUrl, hostToken }
  router.post('/', cognitoAuth, async (req, res) => {
    try {
      const { name, type, creatorId, metadata } = req.body || {};

      if (!creatorId) {
        return res.status(400).json({ error: 'creatorId is required' });
      }

      const channelType = type === 'PRIVATE' ? 'PRIVATE' : 'STANDARD';
      const channel = await channelStore.create({
        name: name || undefined,
        type: channelType,
        webhookUrl: metadata && metadata.webhookUrl ? metadata.webhookUrl : undefined,
      });

      const sessionId = channel.arn;
      const ttlSeconds = 3600;
      const hostToken = signParticipantToken({
        arn: channel.arn,
        role: 'publisher',
        participantId: `host-${creatorId}`,
        ttlSeconds,
      });

      log.info({ sessionId, creatorId }, 'session created');
      return res.status(201).json({
        sessionId,
        channelArn: channel.arn,
        createdAt: channel.createdAt,
        joinUrl: channel.ingestEndpoint,
        viewerUrl: channel.playbackUrl,
        hostToken,
      });
    } catch (err) {
      log.error({ err: err.message }, 'POST /api/sessions failed');
      return res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/sessions/:id/join ────────────────────────────────────────────
  // Body: { userId, displayName, role? }
  // Returns: { token, websocketUrl, expiresAt }
  router.post('/:id/join', cognitoAuth, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.id);
      const { userId, displayName, role } = req.body || {};

      if (!userId) {
        return res.status(400).json({ error: 'userId is required' });
      }

      const channel = await channelStore.get(arn);
      if (!channel) {
        // 410 Gone vs 404 Not Found — gateway FE keys off this distinction
        // to clear stale local state (cached session id, lingering REC pill,
        // etc.) on 410 while treating 404 as a typo / wrong region.
        if (channelStore.wasDeleted && (await channelStore.wasDeleted(arn))) {
          return res.status(410).json({ error: 'session ended' });
        }
        return res.status(404).json({ error: 'session not found' });
      }

      const participantRole = role === 'publisher' ? 'publisher' : 'subscriber';
      const participantId = `${userId}-${Date.now().toString(36)}`;
      const ttlSeconds = 3600;

      const token = signParticipantToken({
        arn,
        role: participantRole,
        participantId,
        ttlSeconds,
      });

      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      const websocketUrl = channel.ingestEndpoint
        ? channel.ingestEndpoint.replace(/^http/, 'ws').replace(/\/whip$/, '')
        : null;

      log.info({ sessionId: arn, userId, role: participantRole }, 'participant joined session');
      return res.json({
        token,
        websocketUrl,
        expiresAt,
        participantId,
        role: participantRole,
        displayName: displayName || userId,
      });
    } catch (err) {
      log.error({ err: err.message }, 'POST /api/sessions/:id/join failed');
      return res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/sessions/:id/end ─────────────────────────────────────────────
  // Body: { reason? } — also accepts navigator.sendBeacon() POSTs whose
  //   body is `Content-Type: text/plain` (the default for sendBeacon
  //   with a string payload). The handler does not read req.body, so
  //   the global express.json() middleware leaving req.body undefined
  //   on a text/plain hit is fine. No preflight: sendBeacon's POST
  //   with text/plain is a CORS-simple request.
  // Returns: { sessionId, endedAt, durationMs }
  router.post('/:id/end', cognitoAuth, async (req, res) => {
    // Reflective CORS so a sendBeacon from a third-party origin (gateway
    // running on a different host than the SFU) is accepted regardless of
    // the global cors() defaults. Reflective rather than '*' because if
    // future callers add credentials:'include', the spec disallows '*'.
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
    }
    try {
      const arn = decodeURIComponent(req.params.id);

      // Fetch before delete so we can compute durationMs from createdAt.
      const channel = await channelStore.get(arn);
      if (!channel) {
        // Idempotent — already ended / never existed
        const endedAt = new Date().toISOString();
        return res.json({ sessionId: arn, endedAt, durationMs: 0 });
      }

      const createdAt = channel.createdAt ? new Date(channel.createdAt).getTime() : Date.now();
      await channelStore.delete(arn);

      const endedAt = new Date().toISOString();
      const durationMs = Date.now() - createdAt;

      log.info({ sessionId: arn, durationMs }, 'session ended');
      return res.json({ sessionId: arn, endedAt, durationMs });
    } catch (err) {
      log.error({ err: err.message }, 'POST /api/sessions/:id/end failed');
      return res.status(500).json({ error: err.message });
    }
  });

  return router;
};
