'use strict';
/**
 * /api/sessions — canonical session-owner endpoints (Wave 4 of the
 * lvs-react migration; see `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md`).
 *
 * The Path B alias layer for the gateway VNL→LVS cutover is now backed by
 * a real `sessionStore` (Redis-backed), not a thin derivation over
 * `channelStore`. New endpoints introduced for the canonical-owner work:
 *
 *   POST /api/sessions                    create channel + session (with optional findOrCreate by lobbyName)
 *   POST /api/sessions/:id/join           mint participant token + register participant
 *   POST /api/sessions/:id/end            soft-end (last participant) or hard-end (admin)
 *   POST /api/sessions/:id/refresh-token  rotate a participant's stage token (hub#1249 server completion)
 *   GET  /api/sessions/by-lobby/:lobby    lookup-by-name (replaces gateway lobby-state ownership)
 *
 * The sessionId is the channelArn (stable string PK). :id params arrive
 * URL-encoded; we decode internally so callers can pass the raw ARN.
 *
 * All new behaviour is additive — existing 3-endpoint contract preserved.
 * sessionStore writes are best-effort: if Redis is unavailable, we still
 * fall back to the original channelStore-only path so existing consumers
 * don't break.
 */

const express = require('express');
const { insecureDevMode } = require('../../config/insecureDev');
const { sign: signParticipantToken } = require('../../auth/participantTokens');
const { validateAttributes } = require('../../auth/participantAttributes');
const { deriveMemberId } = require('../../auth/memberId');
const { isServiceToken } = require('../../middleware/cognito-auth');
const { validateWebhookTarget } = require('../../utils/webhookTarget');
const { recordingConfigCreateError } = require('../channels/recordingConfigInput');
const { createRouteLimiter } = require('../../middleware/rateLimit');
const { teardownChannel } = require('../channels/teardown');
const { relayToOwner } = require('../channels/ownerRouting');
const log = require('../../log').child({ subsystem: 'api-sessions' });


// Defensive metrics require — boot-order safe.
let _metrics;
function metrics() {
  if (_metrics !== undefined) return _metrics;
  try { _metrics = require('../../observability/metrics'); }
  catch (_) { _metrics = null; }
  return _metrics;
}
function obsRefresh(result) {
  const m = metrics();
  if (m && typeof m.observeSessionRefresh === 'function') {
    try { m.observeSessionRefresh(result); } catch (_) { /* */ }
  }
}

// Dev escape hatch: LVS_AUTH_BYPASS=true together with INSECURE_DEV_MODE=true.
function devBypassActive() {
  return process.env.LVS_AUTH_BYPASS === 'true' && insecureDevMode();
}

/**
 * The lifecycle routes take only the service credential (LVS_SERVICE_TOKEN,
 * constant-time compare). These routes mint publisher/subscriber tokens for
 * an identity named in the body, and LVS has no lobby rules of its own — the
 * caller (platform-api) decides who may join which lobby. Accepting a user's
 * Cognito token here let any signed-in user mint a token for any session as
 * anyone, bypassing those checks, so user tokens are refused.
 *
 * LVS_AUTH_BYPASS=true (never in production) still opens the routes for
 * local stacks that run without a service token; `req.serviceCaller` stays
 * false then, which keeps hard-end closed (see /:id/end).
 */
function requireServiceToken(req, res, next) {
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (m && isServiceToken(m[1].trim())) {
    req.serviceCaller = true;
    req.authMode = 'service';
    return next();
  }
  if (devBypassActive()) {
    log.warn({ path: req.path }, 'LVS_AUTH_BYPASS active — /api/sessions without the service token');
    return next();
  }
  return res.status(401).json({
    error: 'auth_failed',
    reason: m ? 'service token required' : 'missing Bearer token',
  });
}

module.exports = (deps) => {
  const router = express.Router();
  const { channelStore, sessionStore } = deps;

  // The service gate is wired PER-ROUTE on the lifecycle endpoints
  // (POST /, /:id/join, /:id/end, /:id/refresh-token, GET /by-lobby/*).
  // A mount-level gate would also catch the /api/sessions/<arn>/* channels-
  // router alias mounted at the same prefix, which uses participant tokens /
  // stream keys, so the gates must stay disjoint.
  const serviceAuth = requireServiceToken;

  // Rate limit (session.lifecycle, src/middleware/rateLimitProfiles/
  // profiles.js) mounted before the service gate so failed auth is charged
  // to the client address. The service token itself is exempt, so this
  // bounds callers without it. One budget shared by create, join and
  // refresh-token; end is not limited (throttling teardown leaves sessions
  // open).
  const lifecycleRateLimit = createRouteLimiter(deps, 'session.lifecycle');

  // Per-route body parser — there is no app-level express.json() (a global
  // parser would defeat route-level {limit} caps elsewhere), so the four
  // lifecycle routes mount their own. 8kb covers the largest legit payload
  // (POST / with recordingConfiguration). Deliberately NOT mounted at the
  // /sessions prefix in handlers/api/index.js: the channels alias router
  // shares that mount and enforces its own tighter per-route caps.
  const jsonBody = express.json({ limit: '8kb' });

  // The publish permission (src/services/publishControl.js) of a session
  // participant, under every identity its tokens carry: the per-join
  // participantId, the app user id and the memberId derived from it. Null
  // when none is set or the store is unavailable (the recorded role stands).
  async function publishControlState(arn, participantId, userId) {
    const pc = deps.publishControl;
    if (!pc || !pc.connected) return null;
    const ids = [participantId];
    if (userId) ids.push(userId, deriveMemberId(arn, userId));
    try {
      return await pc.stateOf(arn, ids);
    } catch (err) {
      log.warn({ err: err && err.message, arn, participantId }, 'publish control read failed (using the recorded role)');
      return null;
    }
  }

  // ── POST /api/sessions ─────────────────────────────────────────────────────
  // Body: { name?, type? ('PRIVATE' default | 'STANDARD'), creatorId, metadata?, lobbyName?, findOrCreate?, expiresInSec? }
  // Returns: { sessionId, channelArn, createdAt, joinUrl, viewerUrl, hostToken,
  //            lobbyName?, sessionFound? }
  router.post('/', lifecycleRateLimit, serviceAuth, jsonBody, async (req, res) => {
    try {
      const {
        name, type, creatorId, metadata,
        lobbyName, findOrCreate, expiresInSec,
      } = req.body || {};

      if (!creatorId) {
        return res.status(400).json({ error: 'creatorId is required' });
      }

      // platform-api forwards `metadata` from its own client, so a webhook
      // URL here is caller-chosen: refuse internal targets.
      if (metadata && metadata.webhookUrl) {
        const target = await validateWebhookTarget(String(metadata.webhookUrl),
          deps.webhookTargetLookup ? { lookup: deps.webhookTargetLookup } : {});
        if (!target.ok) return res.status(400).json({ error: target.reason });
      }

      // The same create-time checks as POST /api/channels: destination and
      // endpoint shape, and the pod-credential bucket and endpoint policy
      // (SEC-10). The run-time check in createBackend still applies.
      const rcError = await recordingConfigCreateError(req.body && req.body.recordingConfiguration,
        { lookup: deps.webhookTargetLookup });
      if (rcError) return res.status(rcError.status).json(rcError.body);

      // findOrCreate path: if lobbyName already has a live session, return it.
      if (findOrCreate && lobbyName && sessionStore && sessionStore.connected) {
        const existing = await sessionStore.readByLobby(lobbyName);
        if (existing && existing.status !== 'ended') {
          const channel = await channelStore.get(existing.sid);
          if (channel) {
            const ttlSeconds = 3600;
            const hostToken = signParticipantToken({
              arn: channel.arn,
              role: 'publisher',
              participantId: `host-${creatorId}`,
              ttlSeconds,
            });
            log.info({ sessionId: existing.sid, lobbyName, creatorId }, 'session reused (findOrCreate)');
            return res.status(200).json({
              sessionId: existing.sid,
              channelArn: channel.arn,
              createdAt: channel.createdAt,
              joinUrl: channel.ingestEndpoint,
              viewerUrl: channel.playbackUrl,
              hostToken,
              lobbyName: existing.lobbyName,
              sessionFound: true,
            });
          }
        }
      }

      // Calls are PRIVATE unless the caller asks for a public broadcast:
      // WHEP and HLS on a STANDARD channel need no credential, so a
      // STANDARD call could be watched by anyone who learned its arn.
      const channelType = type === 'STANDARD' ? 'STANDARD' : 'PRIVATE';
      // 2026-08-22 — pick a COMPOSING recording profile by lobby shape.
      // The channel default ({enabled, destination}) carries no profile,
      // so resolveRecordingProfile synthesized composePerPeer:false and
      // every multi-party call recorded ONE participant's producer
      // (findProducersForChannel takes the first video it finds) — the
      // other people were simply absent from the file. `dm:` lobbies get
      // the 2-leg `dm` profile; hangouts/rooms get `hangout` (12 legs).
      // An explicit recordingConfiguration from the caller always wins,
      // and callers that want the old single-producer shape can ask for
      // the `broadcast` profile.
      const callerRecordingConfig = (req.body && req.body.recordingConfiguration) || null;
      let recordingConfiguration = callerRecordingConfig;
      if (!callerRecordingConfig || !callerRecordingConfig.recordingProfile) {
        const isDm = typeof lobbyName === 'string' && lobbyName.startsWith('dm:');
        const profile = isDm ? 'dm' : 'hangout';
        recordingConfiguration = { ...(callerRecordingConfig || {}), recordingProfile: profile };
        // 2026-08-24 — the `dm` profile ships transcribe:false in the
        // event-catalog registry, so DM calls NEVER produced transcripts
        // (the operator-visible symptom behind "transcription pipeline
        // exists but real calls yield nothing"). The profile declares
        // `transcribe` overridable, so an env opt-in flips it per-deploy
        // without forking the registry: LVS_DM_TRANSCRIBE=true (set by
        // the dev Tiltfile) rides the sanctioned override mechanism.
        // resolveRecordingProfile applies it, the webhook's denormalized
        // `transcribe` field carries it, and platform-api's lvs-webhook
        // honors it as an override when enqueueing transcription jobs.
        // Default ON only under INSECURE_DEV_MODE (off everywhere else). The flag is set by the dev Tiltfile,
        // but a local stack started any other way (plain `node src/server.js`)
        // silently had DM transcription off and every DM call produced no
        // transcript — indistinguishable from a broken transcription pipeline,
        // and diagnosed as one more than once. Production still opts in
        // explicitly; only the dev default changes.
        const dmTranscribe = process.env.LVS_DM_TRANSCRIBE !== undefined
          ? process.env.LVS_DM_TRANSCRIBE === 'true'
          : insecureDevMode();
        if (isDm && dmTranscribe) {
          recordingConfiguration.overrides = {
            ...(recordingConfiguration.overrides || {}),
            transcribe: true,
          };
        }
      }
      const channel = await channelStore.create({
        // Default the channel name to the lobby so operator listings
        // (GET /api/channels) and e2e verifiers can resolve a lobby by
        // name instead of a bare UUID. Explicit `name` still wins.
        name: name || lobbyName || undefined,
        type: channelType,
        webhookUrl: metadata && metadata.webhookUrl ? metadata.webhookUrl : undefined,
        // Pass through recordingConfiguration so platform-api callers
        // (and any other session-creating consumer) can configure
        // recording without dropping to the lower-level POST /api/channels.
        recordingConfiguration,
      });

      const sessionId = channel.arn;
      const ttlSeconds = 3600;
      const hostToken = signParticipantToken({
        arn: channel.arn,
        role: 'publisher',
        participantId: `host-${creatorId}`,
        ttlSeconds,
      });

      // Session record is additive: failure here doesn't block the response.
      if (sessionStore && sessionStore.connected) {
        try {
          await sessionStore.create({
            sid: sessionId,
            lobbyName: lobbyName || undefined,
            creatorId,
            metadata,
            expiresInSec,
          });
        } catch (err) {
          if (err.code === 'LOBBY_TAKEN') {
            // Lobby was claimed between our findOrCreate-miss and our create.
            // Surface as 409 so the caller can retry with the resolved sid.
            await channelStore.delete(channel.arn).catch(() => undefined);
            return res.status(409).json({ error: 'lobbyName already claimed', lobbyName });
          }
          log.warn({ err: err.message, sessionId }, 'sessionStore.create failed (non-fatal)');
        }
      }

      log.info({ sessionId, creatorId, lobbyName: lobbyName || null }, 'session created');
      return res.status(201).json({
        sessionId,
        channelArn: channel.arn,
        createdAt: channel.createdAt,
        joinUrl: channel.ingestEndpoint,
        viewerUrl: channel.playbackUrl,
        hostToken,
        ...(lobbyName ? { lobbyName, sessionFound: false } : {}),
      });
    } catch (err) {
      log.error({ err: err.message }, 'POST /api/sessions failed');
      return res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/sessions/by-lobby/:lobbyName ──────────────────────────────────
  // Returns: { sessionId, channelArn, status, participantCount, createdAt, lastActiveAt }
  // 404 if no active session exists for that name.
  //
  // Replaces the gateway's CallStateStore lobby-name lookup for video calls.
  router.get('/by-lobby/:lobbyName', serviceAuth, async (req, res) => {
    try {
      if (!sessionStore || !sessionStore.connected) {
        return res.status(503).json({ error: 'sessionStore unavailable' });
      }
      const lobbyName = decodeURIComponent(req.params.lobbyName);
      const record = await sessionStore.readByLobby(lobbyName);
      if (!record || record.status === 'ended') {
        return res.status(404).json({ error: 'no active session for lobby' });
      }
      const channel = await channelStore.get(record.sid);
      return res.json({
        sessionId: record.sid,
        channelArn: record.sid,
        lobbyName: record.lobbyName,
        status: record.status,
        participantCount: record.participantCount,
        createdAt: new Date(record.createdAt).toISOString(),
        lastActiveAt: new Date(record.lastActiveAt).toISOString(),
        joinUrl: channel ? channel.ingestEndpoint : null,
        viewerUrl: channel ? channel.playbackUrl : null,
      });
    } catch (err) {
      log.error({ err: err.message }, 'GET /api/sessions/by-lobby failed');
      return res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/sessions/:id/join ────────────────────────────────────────────
  // Body: { userId, displayName, role?, attributes? }
  //   attributes: participant token attributes, bounded as on
  //   POST /api/channels/:arn/participant-tokens (400 otherwise)
  // Returns: { token, websocketUrl, expiresAt, participantId, role, displayName, attributes }
  router.post('/:id/join', lifecycleRateLimit, serviceAuth, jsonBody, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.id);
      const { userId, displayName, role } = req.body || {};

      if (!userId) {
        return res.status(400).json({ error: 'userId is required' });
      }
      // Participant token attributes (IVS), bounded as on the mint route.
      const attrs = validateAttributes(req.body ? req.body.attributes : undefined);
      if (!attrs.ok) return res.status(400).json({ error: attrs.error });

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
      // participantId is still per-call (timestamp-suffixed) for legacy
      // callers + audit log clarity. Wave 5 also stamps `sub` + `mid` on
      // the token so the same userId across tabs maps to the same memberId.
      const participantId = `${userId}-${Date.now().toString(36)}`;
      const ttlSeconds = 3600;

      const token = signParticipantToken({
        arn,
        role: participantRole,
        userId,                 // Wave 5: derives `mid` via uuidv5(arn#userId)
        participantId,
        displayName: displayName || userId,  // F4: name rides the claim
        attributes: attrs.attributes,
        ttlSeconds,
      });

      // Register participant in the session store so /refresh-token can verify them later.
      if (sessionStore && sessionStore.connected) {
        await sessionStore.addParticipant(arn, {
          participantId,
          identity: userId,
          role: participantRole,
          displayName: displayName || userId,  // F4: refresh re-mints from this
          attributes: attrs.attributes,
        }).catch((err) => {
          log.warn({ err: err.message, arn, participantId }, 'sessionStore.addParticipant failed (non-fatal)');
        });
      }

      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      const websocketUrl = channel.ingestEndpoint
        ? channel.ingestEndpoint.replace(/^http/, 'ws').replace(/\/whip$/, '')
        : null;

      log.info({ sessionId: arn, userId, role: participantRole, participantId }, 'participant joined session');
      return res.json({
        token,
        websocketUrl,
        expiresAt,
        participantId,
        role: participantRole,
        displayName: displayName || userId,
        attributes: attrs.attributes || {},
      });
    } catch (err) {
      log.error({ err: err.message }, 'POST /api/sessions/:id/join failed');
      return res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/sessions/:id/refresh-token ───────────────────────────────────
  // Body: { participantId, role? }
  // Returns: { token, expiresAt, participantId, role }
  //
  // hub#1249 server-side completion. Mints a fresh JWT for a participant
  // already registered in the session — proves they belong here before
  // issuing the new token. Same TTL as initial join (1 hour). The caller
  // (lvs-react via getAuthToken hook) re-issues this just before the old
  // token's exp.
  //
  // The role is the one recorded for the participant, never the body's:
  // platform-api forwards its browser caller's `role` verbatim, so trusting
  // it let a subscriber refresh into a publisher token. The recorded role is
  // the one from /join until a publish grant or revoke changes it (POST
  // /api/channels/:arn/participants/:participantId/grant-publish |
  // revoke-publish, the explicit promote / demote path). `role` is still
  // accepted for compatibility — omitted or equal to the participant's role
  // is fine; a different role is a 409, and anything other than
  // 'publisher'/'subscriber' is a 400. Attributes from /join are re-minted.
  router.post('/:id/refresh-token', lifecycleRateLimit, serviceAuth, jsonBody, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.id);
      const { participantId, role } = req.body || {};

      if (!participantId) {
        obsRefresh('error');
        return res.status(400).json({ error: 'participantId is required' });
      }
      if (role !== undefined && role !== null && role !== 'publisher' && role !== 'subscriber') {
        obsRefresh('error');
        return res.status(400).json({ error: "role must be 'publisher' or 'subscriber'" });
      }

      const channel = await channelStore.get(arn);
      if (!channel) {
        if (channelStore.wasDeleted && (await channelStore.wasDeleted(arn))) {
          obsRefresh('ended');
          return res.status(410).json({ error: 'session ended' });
        }
        obsRefresh('unknown');
        return res.status(404).json({ error: 'session not found' });
      }

      if (!sessionStore || !sessionStore.connected) {
        obsRefresh('error');
        return res.status(503).json({ error: 'sessionStore unavailable' });
      }
      const registered = await sessionStore.hasParticipant(arn, participantId);
      if (!registered) {
        obsRefresh('unknown');
        return res.status(404).json({ error: 'participant not registered in session' });
      }

      // F4: rebuild identity claims from the participant record —
      // refresh-minted tokens are what WhipPublisher actually sends
      // (getAuthToken supersedes the join token), so dropping
      // displayName/userId here silently stripped names from every
      // producer.added. The role comes from the same record (see above).
      // A store read failure propagates to the 500 below rather than
      // minting with a guessed role.
      const rec = await sessionStore.getParticipant(arn, participantId);
      const storedIdentity = (rec && rec.identity) || undefined;
      // Records written by /join always carry a role; a record without one
      // (or none at all, racing a leave) gets the least privilege. A publish
      // grant or revoke (POST /api/channels/:arn/participants/:id/
      // grant-publish | revoke-publish) rewrites the recorded role, and its
      // entry in the publish-control store wins over the record while it
      // lives: that is the promote path, and a revoked participant cannot
      // refresh back into a publisher token.
      let participantRole = rec && rec.role === 'publisher' ? 'publisher' : 'subscriber';
      const control = await publishControlState(arn, participantId, storedIdentity);
      if (control && control.state === 'revoked') participantRole = 'subscriber';
      else if (control && control.state === 'granted') participantRole = 'publisher';
      if (role !== undefined && role !== null && role !== participantRole) {
        obsRefresh('error');
        return res.status(409).json({
          error: `participant's role is ${participantRole}; refresh cannot change it (promotion is POST /api/channels/:arn/participants/:participantId/grant-publish)`,
          role: participantRole,
        });
      }
      const storedDisplayName = (rec && rec.displayName) || undefined;
      let storedAttributes;
      try { storedAttributes = rec && rec.attributes ? JSON.parse(rec.attributes) : undefined; } catch (_) { storedAttributes = undefined; }
      const ttlSeconds = 3600;
      const token = signParticipantToken({
        arn,
        role: participantRole,
        participantId,
        userId: storedIdentity,
        displayName: storedDisplayName,
        attributes: storedAttributes,
        ttlSeconds,
      });
      await sessionStore.recordRefresh(arn, participantId).catch(() => undefined);

      const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString();
      log.info({ sessionId: arn, participantId }, 'participant token refreshed');
      obsRefresh('minted');
      return res.json({ token, expiresAt, participantId, role: participantRole });
    } catch (err) {
      log.error({ err: err.message }, 'POST /api/sessions/:id/refresh-token failed');
      obsRefresh('error');
      return res.status(500).json({ error: err.message });
    }
  });

  // ── POST /api/sessions/:id/end ─────────────────────────────────────────────
  // Body: { reason?, participantId?, hard? }
  //   - participantId present + !hard → soft-end: decrement count; if 0 → hard-end
  //   - hard=true OR no participantId → hard-end immediately; needs the
  //     service token even when the dev bypass is on (403 otherwise)
  // Returns: { sessionId, endedAt, durationMs, participantsRemaining? }
  //
  // Hard-end tears the channel down like DELETE /api/channels/:arn (stop and
  // finalize the recording, taps, transports, room, ownership lease, chat
  // state, then the row; src/api/channels/teardown.js) but KEEPS the
  // recordings: the call's recording outlives the call, and platform-api
  // reads it afterwards. The request is relayed to the channel's owner pod
  // (src/api/channels/ownerRouting.js), which holds the recording and the
  // transports; a channel nobody owns is ended here.
  router.post('/:id/end', serviceAuth, jsonBody, async (req, res) => {
    // (No reflective CORS any more: a browser sendBeacon cannot carry the
    // service token, so browser-direct calls are not a supported caller.)
    try {
      const arn = decodeURIComponent(req.params.id);
      const body = (req.body && typeof req.body === 'object') ? req.body : {};
      const { participantId, hard } = body;

      // Ending the session for everyone is a service decision.
      if ((hard || !participantId) && !req.serviceCaller) {
        return res.status(403).json({ error: 'hard end requires the service token' });
      }

      const channel = await channelStore.get(arn);
      if (!channel) {
        // Idempotent — already ended / never existed
        const endedAt = new Date().toISOString();
        return res.json({ sessionId: arn, endedAt, durationMs: 0 });
      }

      // On the owner pod, so the decrement below happens exactly once.
      if (await relayToOwner(deps, arn, req, res, log)) return undefined;

      const createdAt = channel.createdAt ? new Date(channel.createdAt).getTime() : Date.now();

      // Soft-end path: participant departing, not last → just decrement.
      if (participantId && !hard && sessionStore && sessionStore.connected) {
        const remaining = await sessionStore.removeParticipant(arn, participantId);
        if (remaining > 0) {
          log.info({ sessionId: arn, participantId, remaining }, 'participant left session (soft-end)');
          return res.json({
            sessionId: arn,
            endedAt: null,
            durationMs: Date.now() - createdAt,
            participantsRemaining: remaining,
          });
        }
        // Fall through to hard-end below.
      }

      // Hard-end: session record, then the channel's teardown and its row.
      if (sessionStore && sessionStore.connected) {
        await sessionStore.end(arn).catch(() => undefined);
      }
      await teardownChannel(deps, arn, { removeRecordings: false, log });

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
