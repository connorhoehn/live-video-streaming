const { safeEqual } = require('../../auth/safeEqual');
const log = require('../../log').child({ subsystem: 'api-channels' });
// Wave 8.9 — OTLP tracing. Lazy-required so the module loads without error
// when OTLP_ENABLED=0.
const tracing = require('../../observability/tracing');
const express = require('express');
const fs = require('fs');
const path = require('path');
const whepHandler = require('./whep');
const { patchProducerState, defaultState: defaultProducerState } = require('./producerState');
const participantTokensHandler = require('./participantTokens');
const playbackTokensHandler = require('./playbackTokens');
const { playlist: hlsPlaylist, segment: hlsSegment, countViewer: hlsCountViewer } = require('./hls');
const { post: timedMetadataPost } = require('./timedMetadata');
const { post: chatTokensPost } = require('./chatTokens');
const { postChatEvent } = require('./chat-events');
const playbackAuthMiddleware = require('../../auth/playbackAuth');
const { createClip, listClips, getClip, downloadClip, deleteClip } = require('./clips');
const { synthesizeDvr, sendDvrSegment } = require('./dvr');
const { classifyComposeSources } = require('../../recording/composeSources');
const { applyThumbnailConfiguration, thumbnailConfigurationError } = require('../../recording/thumbnailConfiguration');
const { validatePlaybackRestrictionPolicy } = require('../../auth/playbackRestriction');
const { viewerCountFields } = require('../../services/viewerCounts');
const { parseOffer, buildAnswer } = require('../../whip/sdpUtils');
const { supersedeStalePublishers } = require('./supersedePublisher');
const bearerAuthFactory = require('../../auth/bearerAuth');
const adminAuth = require('../../auth/adminAuth');
const recordingAuth = require('../../auth/recordingAuth');
const { channelAuth, opsOrAdmin } = require('../../auth/channelAuth');
const { validateWebhookTarget } = require('../../utils/webhookTarget');
const { podCredentialBucketError } = require('../../storage/bucketPolicy');
const { timingSafeEqual } = require('crypto');

/** True when the request carries the admin bearer token (the same check adminAuth makes, without answering). */
function presentsAdminToken(req) {
  const expected = process.env.ADMIN_TOKEN;
  const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/i);
  if (!expected || !m) return false;
  const a = Buffer.from(m[1].trim()); const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** A channel as anyone may read it: every field but its stream key. */
function withoutStreamKey(ch) {
  const { streamKey: _streamKey, stream_key: _streamKeySnake, ...rest } = ch;
  return rest;
}

// Credential fields a storage backend config may carry. The recording
// pipeline reads them from the stored row; no API response returns them.
// The destinations createBackend() in src/storage can build a backend for.
const RECORDING_DESTINATIONS = ['local', 's3'];

const STORAGE_SECRET_FIELDS = [
  'accessKey', 'secretKey', 'accessKeyId', 'secretAccessKey', 'sessionToken',
  'credentials', 'privateKey', 'accountKey', 'connectionString', 'sasToken',
];

function withoutStorageSecrets(cfg) {
  if (!cfg || typeof cfg !== 'object') return cfg;
  const out = { ...cfg };
  for (const backend of ['s3', 'gcs', 'azure']) {
    if (!out[backend] || typeof out[backend] !== 'object') continue;
    const b = { ...out[backend] };
    for (const f of STORAGE_SECRET_FIELDS) delete b[f];
    out[backend] = b;
  }
  return out;
}

/** A channel row as its owner (stream key or admin token) may read it: no storage credentials. */
function withoutSecrets(ch) {
  if (!ch || typeof ch !== 'object' || !ch.recordingConfiguration) return ch;
  return { ...ch, recordingConfiguration: withoutStorageSecrets(ch.recordingConfiguration) };
}

/**
 * A channel as a participant or playback-token holder may read it: identity,
 * endpoints and whether it records — not its webhook target, recording
 * destination or storage config.
 */
function viewerChannelView(ch) {
  const out = {};
  for (const k of ['arn', 'name', 'type', 'authorized', 'createdAt', 'ingestEndpoint', 'playbackUrl', 'thumbnailConfig']) {
    if (ch[k] !== undefined) out[k] = ch[k];
  }
  const rc = ch.recordingConfiguration;
  if (rc && typeof rc === 'object') {
    out.recordingConfiguration = { enabled: Boolean(rc.enabled) };
    if (rc.recordingProfile !== undefined) out.recordingConfiguration.recordingProfile = rc.recordingProfile;
  }
  return out;
}
const opsAuth = require('../../auth/opsAuth');
const metrics = require('../../observability/metrics');
const clusterMetrics = require('../../observability/cluster-metrics');
const { computeFanoutSnapshot, computePipeOrphanTargets } = require('../../observability/fanoutSnapshot');
const { checkStreamQuota, checkViewerQuota } = require('../../middleware/quotaMiddleware');
const { streamSlot } = require('../../services/quotaEnforcer');
const { createRouteLimiter } = require('../../middleware/rateLimit');
const {
  tryClaimIdempotency,
  completeIdempotency,
  releaseIdempotency,
  writeReplay,
  hashBody,
  DEFAULT_TTL_MS: IDEMPOTENCY_TTL_MS,
} = require('../../middleware/idempotency');
const { createWithRetry } = require('./createRetry');
const { validateTags: validateChannelTags } = require('../../services/channelStore');
const pagination = require('./pagination');
const { streamSessionsFor } = require('../../services/streamSessionStore');
const { listStreamSessions, getStreamSession } = require('./streamSessions');
const {
  participantsFor, profileFromClaims, participantKeyFromClaims, clientInfo,
} = require('../../services/participantStore');
const participantRoutes = require('./participants');
const pickoff = require('./pickoff');
const interPodHop = require('../../cluster/interPodHop');
const lifecycle = require('../../cluster/lifecycle');

// Tear down the producer transport of a WHIP that did not answer 201:
// closing it closes its producers (whose observers remove them from the
// room), the transport's close observer releases the stream quota, and the
// explicit release below covers a close observer that fires late — the
// release is idempotent, so the quota is returned exactly once. A
// participant this request added to the room, and that holds no producer,
// leaves again.
async function abandonWhipTransport(deps, { tInfo, arn, participantId, joinedRoom, releaseStreamQuota }, reqLog) {
  try {
    const tm = deps.transportManager;
    if (tm && typeof tm.closeTransport === 'function' && tm.transports && tm.transports.has && tm.transports.has(tInfo.id)) {
      await tm.closeTransport(tInfo.id);
    } else if (tInfo.transport && typeof tInfo.transport.close === 'function') {
      tInfo.transport.close();
    }
  } catch (err) {
    (reqLog || log).warn({ err: err && err.message, transportId: tInfo.id }, 'WHIP: closing abandoned transport failed');
  }
  if (typeof releaseStreamQuota === 'function') {
    try {
      const released = releaseStreamQuota();
      if (released && typeof released.catch === 'function') released.catch(() => {});
    } catch (_) { /* best-effort */ }
  }
  if (joinedRoom && deps.roomManager) {
    const part = deps.roomManager.getParticipant && deps.roomManager.getParticipant(arn, participantId);
    if (part && (!part.producers || part.producers.size === 0)) {
      await deps.roomManager.leaveRoom(participantId, arn).catch(() => {});
    }
  }
}

// WHIP POST handler — inlined so admin-token bypass + producer auto-cleanup survive pod restarts
// without needing a separate kubectl cp for whip.js.
function makeWhipHandler(deps) {
  const streamSessions = streamSessionsFor(deps);
  const participants = participantsFor(deps);
  // A publish revocation (src/services/publishControl.js) naming any of the
  // publisher's identities refuses the WHIP. Fail-open on a store error, as
  // the denylist check does. Returns the blocking entry or null.
  const publishRevokedFor = async (arn, identities, reqLog) => {
    const pc = deps.publishControl;
    if (!pc || !pc.connected) return null;
    try {
      return await pc.revokedFor(arn, identities);
    } catch (err) {
      reqLog.warn({ err: err && err.message }, 'publish control check failed (fail-open)');
      return null;
    }
  };
  const streamKeyAuth = bearerAuthFactory(deps.channelStore)({ allowStreamKey: true, allowJwt: true, requireRole: 'publisher' });
  const whipAuth = async (req, res, next) => {
    // Admin-token bypass: only honored when ADMIN_TOKEN is configured. When
    // unset we fall straight through to streamKey auth — never accept a
    // hardcoded default like 'admin' in this path either.
    const adminToken = process.env.ADMIN_TOKEN;
    if (adminToken) {
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      if (m && safeEqual(m[1].trim(), adminToken)) {
        const arn = decodeURIComponent(req.params.arn);
        req.channel = await deps.channelStore.get(arn);
        req.authMode = 'admin';
        return next();
      }
    }
    return streamKeyAuth(req, res, next);
  };
  const whipPost = async (req, res) => {
    const whipStart = Date.now();
    // Exactly one sfu_whip_duration_seconds observation per request. An
    // explicit outcome wins; otherwise it is derived from the response
    // status when the request finishes (see metrics.outcomeForStatus).
    let whipOutcome = null;
    let whipRecorded = false;
    const recordWhip = (outcome) => {
      if (whipRecorded) return;
      whipRecorded = true;
      whipOutcome = outcome || whipOutcome || metrics.outcomeForStatus(res.statusCode);
      metrics.observeWhip(whipOutcome, (Date.now() - whipStart) / 1000);
    };
    // A producer transport created by this request is closed on every exit
    // that does not answer 201 (see the finally block), so a failed publish
    // never holds a transport slot until the reaper finds it.
    let whipTransport = null;
    let whipTransportCommitted = false;
    let gateAcquired = false;
    let idempotency = null;
    // Fencing token from channelRouter.claim() (lane V1); null when this
    // request is a proxy hop, leases are off, or the claim fell through.
    let whipFenceToken = null;
    // hub#1233 — fall back to module log if upstream middleware didn't run
    // (older test rigs mount the router without the app's traceContext).
    if (!req.log) req.log = log;

    // Wave 8.9 — lvs.whip.exchange span. Covers the full WHIP handler from
    // entry (SDP offer received) to produce/201 (media path established).
    // No-op when OTLP_ENABLED != "1" — noop tracer returns a noop span.
    const _whipCtx = tracing.applyHeadSampleOverride(req);
    const _whipSpan = tracing.getTracer('lvs.whip').startSpan(
      'lvs.whip.exchange',
      { attributes: { 'sfu.node_id': process.env.NODE_ID || 'unknown' } },
      _whipCtx
    );
    // Drain guard: mirrors WHEP (whep.js:262-267). Don't accept new publishers
    // on a pod that is about to exit — the WHIP session and its producers would
    // be torn down seconds later anyway. 503 + Retry-After lets the client
    // (or the upstream 307 pickoff path) retry against the replacement pod.
    if (lifecycle.isDraining()) {
      req.log.warn('WHIP request rejected — pod draining');
      recordWhip('unavailable');
      return res.status(503)
        .set('Retry-After', '15')
        .type('application/json')
        .send(JSON.stringify({ error: 'pod draining', retryAfter: 15 }));
    }

    // ChannelRouter ownership gate (hub#2159 / SERVER-CORE handoff).
    //
    // WHIP is a publish — exactly one pod can own a channel's producer state
    // at a time. Try to atomically claim ownership; if another pod already
    // owns this ARN, transparently PROXY the request to the owner pod via
    // ChannelRouter.proxyRequestToOwner. The browser sees ONE response —
    // never a 421 redirect, never a Location header it has to follow. The
    // owner pod's response (status, headers, body — including Location for
    // subsequent PATCH/DELETE) is streamed back unchanged.
    //
    // Loop protection: the X-Sfu-Proxied header on the inbound request
    // means we're already a proxy hop; in that case we do NOT re-proxy
    // (a second hop means cluster ownership state is inconsistent and the
    // safest action is to handle locally).
    //
    // Wired via deps.channelRouter (set on app.dependencies in app.js),
    // with fallback to deps.app.getChannelRouter() for older test rigs.
    // We tolerate both being absent so test rigs that don't construct an
    // Application instance keep working.
    // Admission-gate 307 pickoff (D2 v1, hub#1366) — picker-pod branch.
    //
    // If we received this request with `X-SFU-Pickoff-Hops > 0`, the
    // saturated owner just 307'd us. We're NOT the owner; we're a
    // relay. Proxy to the owner with a signed pickoff token so the
    // owner's gate.acquire() is bypassed for this admission. Falls
    // through to the regular ChannelRouter.claim() path when the
    // pickoff proxy can't be set up (no router / no owner / no
    // secret) — better than 500-ing.
    {
      const arn = decodeURIComponent(req.params.arn);
      // The raw marker is enough here: it only DISABLES the relay hop (an
      // inbound proxy hop must never be relayed again), it grants nothing.
      const alreadyProxied = req.headers['x-sfu-proxied'] === '1';
      const { hops } = pickoff.parsePickoffHeaders(req);
      if (!alreadyProxied && hops > 0) {
        try {
          const ok = await pickoff.proxyWithPickoffToken({
            scope: 'whip', arn, req, res, deps,
          });
          if (ok) {
            recordWhip('proxied');
            return;
          }
          req.log.warn({ arn, hops }, 'WHIP pickoff proxy failed — falling through to local');
        } catch (err) {
          req.log.warn({ err: err && err.message }, 'WHIP pickoff proxy threw — falling through');
        }
      }
    }

    try {
      const channelRouter = deps.channelRouter
        || (deps.app && typeof deps.app.getChannelRouter === 'function'
              ? deps.app.getChannelRouter() : null);
      const arnForClaim = decodeURIComponent(req.params.arn);
      // Inter-pod hop markers (X-Sfu-Proxied, X-Sfu-Placement-Hop) skip the
      // ownership claim, so they are honoured only when a peer signed them
      // (src/cluster/interPodHop.js) or carry a valid pickoff token. A
      // client-set or unsigned marker is ignored: the request claims like
      // any fresh publish and gets a fencing token, or is routed to the
      // owner. See interPodHop for the mixed-version behaviour.
      const hopTrust = interPodHop.verify(req);
      const alreadyProxied = hopTrust.proxied
        || (req.headers['x-sfu-proxied'] === '1' && pickoff.hasValidPickoffBypass(req, arnForClaim));
      // hub#1365 — placement-aware claim. A verified placement hop count
      // forces a local claim (no second redirect); claim() applies the
      // hop-cap internally and any proxy hop we originate stamps hop + 1.
      const { PLACEMENT_HOP_HEADER, MAX_PLACEMENT_HOPS } = require('../../utils/constants');
      const hopCount = hopTrust.placementHop;
      // Loop guard for unverified markers: a request that arrived marked as
      // a hop we could not verify may be forwarded again only if we can
      // sign that next hop (the signed hop is terminal on the receiver).
      // Without a secret, an unsigned hop is answered here: claimed locally
      // or refused with 503, never bounced back into the cluster.
      const mayForward = !hopTrust.marked || hopTrust.verified || interPodHop.canSign();
      if (channelRouter && typeof channelRouter.claim === 'function' && !alreadyProxied) {
        // claim() internally handles both the "real peer owns it" path
        // (returns ownerNodeId so we proxy) AND the "our own previous
        // incarnation's zombie lease" path (releaseIfOwner + retry).
        // Single-call contract — no caller-side retry needed.
        //
        // When hopCount === 0, claim() may ALSO short-circuit with
        // `redirect:<peerNodeId>` — we forward to that peer (NOT the
        // entity-registry owner) and stamp the incremented hop header so
        // the peer's own claim() skips the placement step and goes
        // straight to local claim.
        let claimResult = await channelRouter.claim(arnForClaim, { hopCount, req });
        if (claimResult && claimResult.owned === false && claimResult.redirect && !mayForward) {
          // Cannot sign the placement hop: claim here instead.
          claimResult = await channelRouter.claim(arnForClaim, { hopCount: MAX_PLACEMENT_HOPS, req });
        }
        if (claimResult && claimResult.owned === true && claimResult.fencingToken != null) {
          whipFenceToken = claimResult.fencingToken;
        }
        if (claimResult && claimResult.owned === false && !mayForward) {
          req.log.warn({ arn: arnForClaim, ownerNodeId: claimResult.ownerNodeId || null, hopReason: hopTrust.reason },
            'WHIP unverified proxy hop on a non-owner — refusing to forward again (503)');
          recordWhip('unavailable');
          if (!res.headersSent) {
            res.status(503).set('Retry-After', '1')
              .type('application/json')
              .send(JSON.stringify({ error: 'channel owned by another node — retry', retryAfter: 1 }));
          }
          return;
        }
        if (claimResult && claimResult.owned === false) {
          const redirectTarget = claimResult.redirect || null;
          const ownerNodeId = claimResult.ownerNodeId || null;
          req.log.info(
            { arn: arnForClaim, ownerNodeId, redirect: redirectTarget, hopCount },
            redirectTarget
              ? 'WHIP placement redirect — proxying to less-loaded peer'
              : 'WHIP non-owner — proxying transparently to owner'
          );
          recordWhip('proxied');
          if (typeof channelRouter.proxyRequestToOwner === 'function') {
            const proxyOpts = {};
            if (redirectTarget) {
              proxyOpts.overrideTarget = redirectTarget;
              proxyOpts.extraHeaders = {
                [PLACEMENT_HOP_HEADER]: String(hopCount + 1),
              };
            }
            await channelRouter.proxyRequestToOwner(arnForClaim, req, res, proxyOpts);
          } else {
            // ChannelRouter on this pod doesn't expose the proxy method
            // (older build / dep injection without it). Fall back to a
            // 503 so the FE retries — strictly better than a 421 that
            // bypasses the "no browser sees routing" contract.
            req.log.warn({ arn: arnForClaim, ownerNodeId },
              'WHIP: ChannelRouter has no proxyRequestToOwner — returning 503');
            if (!res.headersSent) {
              res.status(503).set('Retry-After', '1')
                .type('application/json')
                .send(JSON.stringify({ error: 'transient routing — retry', retryAfter: 1 }));
            }
          }
          return;
        }
      }
    } catch (err) {
      // Routing-layer failure must NEVER 5xx a WHIP — fall through and
      // serve locally. Operators see this via the log + the absence of
      // the proxy counter ticking.
      req.log.warn({ err: err && err.message }, 'ChannelRouter.claim failed (continuing as local owner)');
    }

    // hub#1242 — idempotency check BEFORE the admission gate so cache hits
    // don't consume a gate slot. A retry from a network blip between
    // `res.send(answerSdp)` and FE `setRemoteDescription()` arrives with the
    // same `Idempotency-Key` and the same SDP body; we replay the cached 201
    // without creating a second transport (the primary leak source under
    // WiFi/4G handoff). Wrapped in try/catch separate from the main handler
    // so a redis blip never 5xx's the WHIP path.
    const idemKey = req.headers['idempotency-key'];
    const idemRedis =
      idemKey && deps.channelRedis && deps.channelRedis.connected && deps.channelRedis.client
        ? deps.channelRedis.client : null;
    if (idemRedis) {
      try {
        const arn = decodeURIComponent(req.params.arn);
        const sdp = req.body;
        if (typeof sdp === 'string' && sdp.includes('v=0')) {
          const bodyHash = hashBody(sdp);
          const claim = await tryClaimIdempotency({
            redis: idemRedis, scope: 'whip', arn, key: idemKey, bodyHash,
            ttlMs: IDEMPOTENCY_TTL_MS,
          });
          switch (claim.state) {
            case 'replay':
              req.log.info({ idemKey, arn }, 'WHIP idempotent replay — returning cached 201');
              recordWhip('success');
              return writeReplay(res, claim.record);
            case 'pending':
              req.log.info({ idemKey, arn }, 'WHIP idempotent retry — first attempt in flight');
              recordWhip('client_error');
              return res.status(425)
                .set('Retry-After', '1')
                .type('text/plain')
                .send('request still in flight; retry shortly');
            case 'conflict':
              req.log.warn({ idemKey, arn }, 'WHIP idempotency-key conflict — body hash differs');
              recordWhip('client_error');
              return res.status(409).type('text/plain').send('idempotency-key conflicts with prior request');
            case 'claimed':
              idempotency = { key: idemKey, scope: 'whip', arn, bodyHash };
              break;
            case 'skipped':
            default:
              break;
          }
        }
      } catch (e) {
        req.log.warn({ err: e && e.message }, 'WHIP idempotency check failed (continuing)');
      }
    }
    if (deps.admissionGate) {
      const arnForGate = decodeURIComponent(req.params.arn);
      // Pickoff token bypass (D2 v1, hub#1366): an inbound proxy hop
      // from a picker pod carries an HMAC of (arn, requestId). When
      // valid we skip gate.acquire() — the saturated owner admits
      // without consuming one of its own gate slots, which is the
      // whole point of the 307 path.
      const bypass = pickoff.hasValidPickoffBypass(req, arnForGate);
      if (!bypass && !deps.admissionGate.acquire()) {
        clusterMetrics.incAdmissionGateRejected();
        // Try 307 pickoff before falling through to 503. The helper
        // returns true iff it wrote a 307 to `res`; otherwise we use
        // the existing 503 + jittered Retry-After path.
        let emitted307 = false;
        try {
          emitted307 = await pickoff.tryEmit307Pickoff({
            scope: 'whip', arn: arnForGate, req, res, deps,
          });
        } catch (err) {
          req.log.warn({ err: err && err.message }, 'WHIP 307 pickoff threw');
        }
        if (emitted307) {
          recordWhip('redirected');
          if (idempotency) {
            releaseIdempotency({ redis: idemRedis, scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key }).catch(() => {});
          }
          return;
        }
        recordWhip('rejected_capacity');
        if (idempotency) {
          releaseIdempotency({ redis: idemRedis, scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key }).catch(() => {});
        }
        // Jitter Retry-After so synchronized rejections don't replay as
        // a synchronized thundering herd. Range [1, 3] seconds keeps the
        // user-visible recovery window tight while spreading the burst
        // load across ≥2× the original window.
        const retryAfter = 1 + Math.floor(Math.random() * 3);
        return res.status(503)
          .set('Retry-After', String(retryAfter))
          .type('application/json')
          .send(JSON.stringify({ error: 'admission gate saturated', retryAfter }));
      }
      // Only mark gateAcquired if we actually acquired (not bypass).
      if (!bypass) gateAcquired = true;
    }
    try {
      const arn = decodeURIComponent(req.params.arn);
      // Wave 8.9 — stamp ARN on the span now that it's decoded.
      try { _whipSpan.setAttribute('sfu.arn', arn); } catch (_) {}
      const sdp = req.body;
      if (typeof sdp !== 'string' || !sdp.includes('v=0')) {
        recordWhip('client_error');
        return res.status(415).type('text/plain').send('expected application/sdp body');
      }

      // W6 — defer incrementStreams until AFTER connectTransport succeeds
      // and the observer.close listener is wired. Any throw between increment
      // and listener-attach previously leaked the counter (DTLS handshake
      // failed → no listener wired → 429 forever until pod restart).
      const quotaAccount = req.quotaAccount || 'default';
      req.log = req.log.child({ arn, account: quotaAccount });
      // Phase 3: claim ownership BEFORE parsing/creating transport so any
      // concurrent request on another pod resolves the redirect target.
      // Prefer the coordination façade when wired; fall back to direct
      // channelOwnership for backwards compat with older test rigs.
      if (deps.coordination) {
        deps.coordination.claimChannel(arn).catch(() => {});
      } else if (deps.channelOwnership) {
        deps.channelOwnership.claim(arn).catch(() => {});
      }
      // Wave 6 fuzzing finding: adversarial SDPs throw from parseOffer.
      // Wrap explicitly so the WHIP responds 400 (client error: malformed
      // body) instead of letting it bubble to the generic 500 handler.
      // Parser-throw is the contract for unparseable input; 400 is the
      // correct response code.
      let parsed, dtlsParameters, mediaPlans;
      try {
        ({ parsed, dtlsParameters, mediaPlans } = parseOffer(sdp));
      } catch (err) {
        req.log.warn({ err: err && err.message }, 'WHIP parseOffer rejected — 400');
        recordWhip('client_error');
        return res.status(400).type('text/plain').send('malformed SDP offer');
      }
      // Wave 5: accept `?memberId=` as an alias for `?participantId=`.
      // Either resolves to the same identity in roomManager; new clients
      // pass memberId, legacy clients pass participantId. The two never
      // need to coexist on the same request — first non-empty wins.
      //
      // A participant JWT fixes the identity (SEC-6): the query may only
      // repeat the token's own id (or its `:screen` sub-publisher), so a
      // guest cannot publish as — and supersede — the host, and a kicked
      // publisher cannot come back under a new id. Stream-key and admin
      // callers (encoders, operators) choose the id as before.
      let participantId;
      if (req.authMode === 'jwt') {
        const resolved = whipParticipantFromToken(req.token, req.query);
        if (!resolved.ok) {
          req.log.warn({ arn, error: resolved.error }, 'WHIP rejected — participant identity');
          recordWhip('client_error');
          if (idempotency) {
            releaseIdempotency({ redis: idemRedis, scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key }).catch(() => {});
          }
          return res.status(403).json({ error: resolved.error });
        }
        participantId = resolved.participantId;
      } else {
        // Stream-key and admin callers name their own id. Without one, a
        // single-publisher channel (see isSinglePublisherChannel) keys its
        // encoder under one stable id, so an encoder that drops and
        // reconnects supersedes its previous session at once instead of
        // leaving it live until ICE consent expires. Other channels may
        // carry several stream-key publishers at once, so each anonymous
        // publish stays its own participant there.
        const requested = req.query.memberId || req.query.participantId;
        if (requested) {
          participantId = requested;
        } else {
          let channelForId = req.channel || null;
          if (!channelForId && deps.channelStore) {
            try { channelForId = await deps.channelStore.get(arn); } catch (_) { channelForId = null; }
          }
          participantId = isSinglePublisherChannel(channelForId)
            ? STREAM_KEY_PUBLISHER_ID
            : `whip-${Date.now()}`;
        }
      }
      // F4 (2026-08-21): the JWT claim is the ONLY server-side hop that
      // knows the human name — surface it on producer.added so SDKs can
      // label remote tiles instead of rendering raw memberId UUIDs.
      const displayName = (req.token && typeof req.token.displayName === 'string' && req.token.displayName)
        || undefined;
      // 2026-08-24 — the APP user id (`sub`), threaded exactly like the F4
      // displayName above. Without it there is NO way for a consumer to map
      // an application-level identity (`dev-carol`) back to a rendered tile:
      // the roster keys on memberId (a uuidv5 of `${arn}#${userId}`), so the
      // two namespaces never compare equal. The gateway's call service knows
      // a peer is gone within ~1s, but could not say WHICH tile to drop —
      // so tiles sat frozen until the SFU's own ICE consent timeout (~45s
      // measured locally). This claim is the mapping.
      const tokenUserId = (req.token && typeof req.token.sub === 'string' && req.token.sub)
        || undefined;
      // The token's attributes (IVS participant attributes, bounded at mint)
      // ride producer.added so peers can render them on the tile.
      const tokenAttributes = req.authMode === 'jwt' && req.token && req.token.attributes
        && typeof req.token.attributes === 'object' && !Array.isArray(req.token.attributes)
        && Object.keys(req.token.attributes).length ? req.token.attributes : undefined;
      // Media routing ids (including :screen) are caller-controlled. Keep the
      // verified token's exact seat separately so recording can bind each leg
      // to accepted attendance without interpreting a query id or memberId.
      const tokenParticipantId = req.authMode === 'jwt'
        && req.token && req.token.arn === arn && tokenUserId && tokenUserId.trim()
        && typeof req.token.participantId === 'string' && req.token.participantId.trim()
        ? req.token.participantId : undefined;
      // hub#1249 admission-gate: reject the WHIP at entry if the
      // (arn, participantId) is denylisted. Without this gate, the
      // transport gets created and the watcher closes it ~1 RTT later —
      // wasted handshake. Reject upfront is cleaner.
      //
      // Checked ids: the publish id, its camera id when this is a `:screen`
      // sub-publisher (kicking the person covers their screen share), and
      // for a participant JWT every identity the token carries (mid,
      // participantId, sub), so a re-minted token is still refused.
      const publisherIdentities = [participantId];
      if (typeof participantId === 'string' && participantId.endsWith(':screen')) publisherIdentities.push(participantId.slice(0, -':screen'.length));
      if (req.authMode === 'jwt') {
        for (const id of tokenIdentities(req.token)) {
          if (!publisherIdentities.includes(id)) publisherIdentities.push(id);
        }
      }
      if (deps.denyList && deps.denyList.connected) {
        try {
          let denied = false;
          for (const id of publisherIdentities) {
            if (await deps.denyList.isDenied(arn, id)) { denied = true; break; }
          }
          if (denied) {
            req.log.warn({ arn, participantId }, 'WHIP rejected — participant denylisted');
            recordWhip('client_error');
            if (idempotency) {
              releaseIdempotency({ redis: idemRedis, scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key }).catch(() => {});
            }
            return res.status(403).json({
              error: 'participant denylisted',
              participantId,
              reason: 'denylist',
            });
          }
        } catch (err) {
          // Fail-open: don't block legitimate publishes if Redis blips
          req.log.warn({ err: err.message }, 'denylist check failed (fail-open)');
        }
      }
      // Publishing revoked without a kick (POST /:arn/participants/:id/
      // revoke-publish): same identities as the denylist, so a token naming
      // the participant under any of them cannot publish.
      if (await publishRevokedFor(arn, publisherIdentities, req.log)) {
        req.log.warn({ arn, participantId }, 'WHIP rejected — publishing revoked');
        recordWhip('client_error');
        if (idempotency) {
          releaseIdempotency({ redis: idemRedis, scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key }).catch(() => {});
        }
        return res.status(403).json({
          error: 'publishing revoked',
          participantId,
          reason: 'publish_revoked',
        });
      }
      // Fencing (lane V1): router/producer creation is an ownership-guarded
      // write. Refuse it when this pod's channel lease has fenced since the
      // claim above (or the token it handed us is no longer the live one) —
      // the client retries and lands on the current owner.
      {
        const fenceRouter = deps.channelRouter
          || (deps.app && typeof deps.app.getChannelRouter === 'function' ? deps.app.getChannelRouter() : null);
        const fence = fenceRouter && typeof fenceRouter.checkWrite === 'function'
          ? fenceRouter.checkWrite(arn, whipFenceToken)
          : { ok: true };
        if (!fence.ok) {
          req.log.warn({ arn, reason: fence.reason, whipFenceToken }, 'WHIP refused: channel lease fenced on this pod');
          recordWhip('unavailable');
          if (idempotency) {
            releaseIdempotency({ redis: idemRedis, scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key }).catch(() => {});
          }
          return res.status(503).set('Retry-After', '1')
            .type('application/json')
            .send(JSON.stringify({ error: 'channel ownership moved — retry', retryAfter: 1 }));
        }
      }
      const room = deps.roomManager.getRoom(arn) || await deps.roomManager.createRoom({ roomId: arn });
      // W7 — register the WHIP publisher through roomManager.joinRoom() rather
      // than poking room.participants directly. The bare Map.set bypassed
      // participantRooms index, so RoomManager.leaveRoom() (called from both the
      // per-producer auto-cleanup and the WHIP DELETE handler) silently
      // bailed at the participantToRoom.get(participantId) lookup and the
      // participant entry was NEVER removed from room.participants. Each
      // WHIP publish left a permanent zombie entry, padding
      // roomParticipantCount and starving findProducersForChannel — which
      // walks ALL participants looking for a usable producer and gives up
      // after the first zombie if none of them carry one. Result:
      // RecordingManager logged NO_PRODUCERS even though the most recent
      // publish created one.
      let joinedRoom = false;
      if (!room.participants.has(participantId)) {
        await deps.roomManager.joinRoom(arn, participantId, {
          metadata: { isPiped: false }
        });
        joinedRoom = true;
      }
      const tInfo = await deps.transportManager.createProducerTransport({ roomId: arn, participantId });
      whipTransport = { tInfo, arn, participantId, joinedRoom, releaseStreamQuota: null };
      await deps.transportManager.connectTransport(tInfo.id, dtlsParameters);
      const sessionId = tInfo.id;
      const sessionStart = Date.now();
      // hub#1233 — once transportId/sessionId/participantId are known, fold
      // them into every subsequent log on this request. Captured req.log is
      // referenced by the producer/transport observer closures below so
      // even post-response teardown logs carry the same correlation set.
      req.log = req.log.child({ transportId: tInfo.id, sessionId, participantId });
      if (deps.webhookDispatcher) {
        deps.webhookDispatcher.emit(arn, 'session.created', { sessionId, participantId }).catch(() => {});
      }
      // Stream quota: the publish is charged as a publisher slot
      // (src/services/quotaEnforcer.js) — one per (channel, publisher
      // identity), owned by this session, expiring unless this pod keeps
      // refreshing it. So a reconnect re-takes the slot its previous session
      // holds instead of charging a second unit, the superseded session's
      // later release leaves the slot to its successor, and a pod that dies
      // frees its streams within the slot TTL.
      //
      // Release: the account and slot this publish charged, at most once,
      // after the charge has landed. Hung on the transport-map entry (the
      // object WHIP DELETE reads — `tInfo` is a different object) and called
      // by both DELETE and the close observer below, so whichever runs first
      // releases and the other is a no-op.
      const quotaSlot = streamSlot(arn, participantId);
      const streamQuota = { charge: null, released: false };
      const releaseStreamQuota = () => {
        if (!streamQuota.charge || streamQuota.released || !deps.quotaEnforcer) return null;
        streamQuota.released = true;
        return streamQuota.charge.then((charged) => (charged
          ? deps.quotaEnforcer.decrementStreams(quotaAccount, { slot: quotaSlot, owner: sessionId })
          : null));
      };
      whipTransport.releaseStreamQuota = releaseStreamQuota;
      {
        const tEntry = deps.transportManager.transports && typeof deps.transportManager.transports.get === 'function'
          ? deps.transportManager.transports.get(tInfo.id) : null;
        if (tEntry) {
          tEntry.releaseStreamQuota = releaseStreamQuota;
          // Charged as a slot: the quota middleware leaves it to the
          // enforcer's held-slot check instead of discounting it as a
          // superseded session.
          tEntry.streamQuotaSlot = quotaSlot;
          // Verified token identities, so a denylist entry for any of them
          // (see src/workers/denyListWatcher.js) closes this transport and
          // extends the kick to the others.
          if (req.authMode === 'jwt') tEntry.tokenIdentities = tokenIdentities(req.token);
        }
      }

      // The charge starts, then the close observer is wired, with no await
      // between them: a transport that closes while the charge is in flight
      // still releases (the release waits for the charge). A slot left
      // charged for a closed transport would be refreshed for the life of
      // this pod.
      if (deps.quotaEnforcer) {
        streamQuota.charge = Promise.resolve()
          .then(() => deps.quotaEnforcer.incrementStreams(quotaAccount, { slot: quotaSlot, owner: sessionId }))
          .then(() => true, (err) => {
            req.log.warn({ err: err && err.message }, 'WHIP stream increment failed (continuing)');
            return false;
          });
      }
      if (tInfo.transport && tInfo.transport.observer) {
        tInfo.transport.observer.once('close', () => {
          if (deps.webhookDispatcher) {
            deps.webhookDispatcher.emit(arn, 'session.ended', {
              sessionId, participantId, durationMs: Date.now() - sessionStart
            }).catch(() => {});
          }
          // Auto-decrement stream quota on any transport close (DTLS
          // timeout, browser tab close, ICE failure). Without this the
          // counter only fell on a clean DELETE — every dropped tab
          // leaked a slot until pod restart (root cause of WHIP 429
          // "Concurrent stream limit exceeded"). Idempotent via
          // releaseStreamQuota, shared with WHIP DELETE.
          const released = releaseStreamQuota();
          if (released) {
            released.catch((e) => {
              req.log.warn({ err: e && e.message }, 'WHIP auto-decrement failed');
            });
          }
          // Ownership intentionally NOT released here. Releasing on every
          // transport-close caused a race: the auto-reconnect path's
          // retry WHIP would arrive before claim() finished its async
          // rebuild, hitting "channel has no owner yet — retry" 503s and
          // looking like a stuck-on-join bug. ChannelReaper runs on its
          // own timer and reaps idle channels lazily, which is the
          // right primitive for releasing ownership of truly-empty
          // channels — without the race.
        });
      }
      if (streamQuota.charge) {
        // Closed before the observer was wired: nothing else will release.
        if (tInfo.transport && tInfo.transport.closed) {
          const released = releaseStreamQuota();
          if (released) released.catch(() => {});
        }
        await streamQuota.charge;
      }
      const producers = [];
      // hub#1236 — distinguish camera video from screen-share for the
      // first-media SLI. The publisher uses a separate WHIP with a
      // `:screen` sub-pid for screen-share (see hub#1073), so the
      // suffix on the WHIP's participantId is the canonical signal.
      const isScreenPublisher = typeof participantId === 'string' && participantId.endsWith(':screen');
      // Bump the per-pod active-screen-share gauge once per WHIP, not
      // per producer (a single :screen WHIP creates one producer in
      // the typical case; bumping per producer would double-count if
      // a future SDP carries both audio + video on the screen WHIP).
      // Decremented per-producer on close — clamped to 0 so the
      // bookkeeping mismatch (1 inc + N decs) won't push the gauge
      // negative. Net effect: the gauge counts active WHIPs, with the
      // last-producer-close marking the WHIP gone.
      let screenIncRecorded = false;
      if (isScreenPublisher) {
        try { metrics.incScreenSharePublishers(); screenIncRecorded = true; }
        catch (_) { /* */ }
      }
      for (const plan of mediaPlans) {
        if (plan.rejected) {
          // Rejected/inactive offer m-line (camera-off republish) — no
          // producer; the null slot keeps buildAnswer's index alignment
          // so it emits the mandatory port-0 answer section.
          producers.push(null);
          continue;
        }
        // Wave 6 cluster-fuzz follow-up: mediasoup `transport.produce()`
        // throws `UnsupportedError` on unrecognized codecs (e.g. H264
        // when only VP8 is in the router config) and `TypeError: missing
        // codec.payloadType` when the SDP omits payloadType. These are
        // CLIENT errors (malformed/unsupported offer), not server errors.
        // Catch + return 406 Not Acceptable so adversarial WHIPs don't
        // bubble to the generic 500 handler.
        let p;
        try {
          p = await deps.transportManager.createProducer(tInfo.id, {
            kind: plan.kind,
            rtpParameters: plan.rtpParameters,
            // Producer-state envelope (extensible). Initial state lives on
            // appData.state and is mutated via the PATCH endpoint. Tag the
            // owner here so the endpoint's authz check has a direct hop
            // instead of walking roomManager (still walks today; keeping
            // the tag is forward-cheap and lets us tighten later).
            appData: {
              participantId, kind: plan.kind, state: defaultProducerState(),
              ...(tokenParticipantId ? { tokenParticipantId, userId: tokenUserId } : {}),
            },
          });
        } catch (produceErr) {
          const msg = (produceErr && produceErr.message) || 'producer rejected';
          const isClientError = produceErr && (
            produceErr.name === 'UnsupportedError' ||
            produceErr.name === 'TypeError' ||
            /unsupported codec|missing codec\.payloadType|invalid /i.test(msg)
          );
          if (isClientError) {
            req.log.warn({ err: msg, kind: plan.kind }, 'WHIP producer rejected — 406');
            recordWhip('client_error');
            return res.status(406).type('text/plain').send(`unsupported or malformed offer: ${msg}`);
          }
          throw produceErr;
        }
        const live = deps.transportManager.getProducer(p.id);
        producers.push(live);
        await deps.roomManager.addProducerToParticipant(arn, participantId, p.id, {
          kind: plan.kind,
          ...(displayName ? { displayName } : {}),
          ...(tokenUserId ? { userId: tokenUserId } : {}),
          ...(tokenParticipantId ? { tokenParticipantId } : {}),
          ...(tokenAttributes ? { attributes: tokenAttributes } : {}),
        });
        // hub#1236 — first-media SLI on the publisher side. Records
        // transport-create → first RTP via the producer trace event.
        // Falls back to the producer `score` observer for older mediasoup
        // versions or test mocks. Defensive throughout — instrumentation
        // must never crash the WHIP path.
        const firstMediaKind = plan.kind === 'video' && isScreenPublisher ? 'screen' : plan.kind;
        const firstMediaStart = Date.now();
        let firstMediaSeen = false;
        const recordFirstMedia = () => {
          if (firstMediaSeen) return;
          firstMediaSeen = true;
          const latencyMs = Date.now() - firstMediaStart;
          metrics.observeFirstMedia({
            kind: firstMediaKind, role: 'publisher', durationSec: latencyMs / 1000
          });
          req.log.info({
            msg: 'session.first_media',
            kind: firstMediaKind, role: 'publisher', latencyMs,
            producerId: p.id, transportId: tInfo.id, sessionId: tInfo.id
          }, 'session.first_media');
        };
        try {
          if (live && typeof live.enableTraceEvent === 'function') {
            live.enableTraceEvent(['rtp']).catch((err) => {
              req.log.debug({ err: err && err.message, producerId: p.id }, 'enableTraceEvent failed; falling back to score observer');
            });
            if (typeof live.on === 'function') {
              live.on('trace', (e) => {
                if (e && e.type === 'rtp') recordFirstMedia();
              });
            }
          }
          if (live && live.observer && typeof live.observer.on === 'function') {
            // Score observer is a belt-and-suspenders fallback; mediasoup
            // fires it on the first RTCP report (close enough to first
            // RTP for SLI purposes when trace events are unavailable).
            live.observer.on('score', () => recordFirstMedia());
          }
        } catch (e) {
          req.log.warn({ err: e && e.message, producerId: p.id }, 'first-media instrumentation failed (continuing)');
        }
        // Auto-cleanup when mediasoup closes the transport (ICE timeout / disconnect)
        if (live && live.observer) {
          live.observer.once('close', () => {
            deps.roomManager.removeProducer(arn, participantId, p.id);
            const r2 = deps.roomManager.getRoom(arn);
            if (r2) {
              const pt = r2.participants.get(participantId);
              if (pt && pt.producers.size === 0) {
                deps.roomManager.leaveRoom(participantId, arn).catch(() => {});
                // The last producer for the :screen sub-pid participant
                // closed → the WHIP is fully gone. Decrement the per-pod
                // active-screen-share gauge to match the inc above.
                if (isScreenPublisher && screenIncRecorded) {
                  screenIncRecorded = false; // idempotent: subsequent producer closes from this WHIP don't double-dec
                  try { metrics.decScreenSharePublishers(); } catch (_) { /* */ }
                }
              }
            }
            // hub#1236 — fan-out snapshot: refresh after producer close so
            // the gauge reflects the shrunken room. If the room is gone,
            // clear the series so the alert doesn't latch. Same drain
            // semantics for the per-(arn × pod × kind) gauge.
            try {
              const snap = computeFanoutSnapshot({
                roomManager: deps.roomManager, transportManager: deps.transportManager, arn
              });
              if (snap.participants === 0) {
                metrics.clearFanoutCounts(arn);
                metrics.clearConsumersPerPod(arn);
              } else {
                metrics.setFanoutCounts(arn, snap.expected, snap.actual);
                metrics.setConsumersPerPod(arn, snap.byKind);
              }
              // Pod-scoped orphan sweep — see computePipeOrphanTargets.
              metrics.setPipeOrphanTargets(
                computePipeOrphanTargets(deps.meshPipeManager, deps.transportManager)
              );
            } catch (_) {}
          });
        }
        if (deps.meshPipeManager) {
          deps.meshPipeManager.fanOutProducer({ producer: live, roomId: arn, participantId })
            .catch(err => req.log.error({ err: err.message, producerId: p.id, kind: plan.kind }, 'WHIP fan-out failed'));
        }
        if (deps.streamEventsHub) {
          // `state` carries the producer-state envelope so late-joiners
          // and replay consumers reconstruct the same UI without waiting
          // for a fresh `producer.state-changed`.
          deps.streamEventsHub.emit(arn, 'producer.added', {
            producerId: p.id, kind: plan.kind, participantId, displayName,
            userId: tokenUserId, isPiped: false,
            ...(tokenParticipantId ? { tokenParticipantId } : {}),
            ...(tokenAttributes ? { attributes: tokenAttributes } : {}),
            state: (live && live.appData && live.appData.state) || defaultProducerState(),
          });
          if (live && live.observer) {
            live.observer.once('close', () => {
              deps.streamEventsHub.emit(arn, 'producer.removed', { producerId: p.id, kind: plan.kind, participantId });
            });
          }
        }
        if (deps.thumbnailManager && plan.kind === 'video') {
          deps.thumbnailManager.ensureChannel(arn)
            .catch(err => {
              if (err && err.code === 'NO_PRODUCERS') return;
              // The publisher left (DELETE right after POST, ICE timeout) or
              // its worker closed while the thumbnail consumer was being set
              // up: an expected race, not an error.
              if (live && live.closed) {
                req.log.info({ err: err && err.message }, 'WHIP thumbnail start abandoned — producer closed');
                return;
              }
              req.log.error({ err: err && err.message }, 'WHIP thumbnail start failed');
            });
        }
        // K11: register intent with hlsMuxer so the tick loop starts the
        // session as soon as DTLS connects. Calling ensureChannel() inline
        // here would race with the publisher's DTLS handshake (producer
        // exists but tInfo.transport.dtlsState !== 'connected' → NO_PRODUCERS
        // → never recovers). requestChannel() is non-blocking and idempotent.
        if (deps.hlsMuxer && plan.kind === 'video') {
          deps.hlsMuxer.requestChannel(arn);
        }
        // Stream started / ended: one hook for the stream.started /
        // stream.ended webhooks and the stream session record
        // (src/services/streamSessionStore.js), which opens on the
        // channel's first publisher track and closes on its last.
        streamSessions.trackStarted({
          arn, participantId, authMode: req.authMode, producer: live, producerId: p.id, kind: plan.kind,
        });
        if (deps.webhookDispatcher) {
          deps.webhookDispatcher.emit(arn, 'stream.started', { participantId, kind: plan.kind, producerId: p.id }).catch(() => {});
        }
        if (live && live.observer) {
          live.observer.once('close', () => {
            if (deps.webhookDispatcher) {
              deps.webhookDispatcher.emit(arn, 'stream.ended', { participantId, kind: plan.kind, producerId: p.id }).catch(() => {});
            }
            streamSessions.trackEnded({ arn, producerId: p.id });
          });
        }
      }
      // A revocation that landed while this publish was being set up: its
      // announcement can reach this pod before the transport is registered,
      // so the watcher would not have found it. Refuse here; the finally
      // block closes the transport and its producers.
      if (await publishRevokedFor(arn, publisherIdentities, req.log)) {
        req.log.warn({ arn, participantId }, 'WHIP rejected — publishing revoked during setup');
        recordWhip('client_error');
        if (idempotency) {
          releaseIdempotency({ redis: idemRedis, scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key }).catch(() => {});
        }
        return res.status(403).json({ error: 'publishing revoked', participantId, reason: 'publish_revoked' });
      }
      // One member, one publisher: a republish by this participant retires
      // its previous publisher on this channel (a tab killed without DELETE
      // lingers until ICE consent expires, and WHEP would keep handing new
      // subscribers its dead producer). After the loop, so the participant
      // always holds the new producers and never leaves the room.
      supersedeStalePublishers({
        transportManager: deps.transportManager, arn, participantId,
        keepTransportId: tInfo.id, log: req.log,
      });
      // Start recording AFTER all producers are registered so both video and audio
      // are visible to findProducersForChannel in a single call.
      // K14: also requestChannel so the recording tick loop retries if
      // the inline startRecording races against DTLS handshake and
      // gets NO_PRODUCERS.
      if (deps.recordingManager) {
        deps.recordingManager.requestChannel(arn);
        deps.recordingManager.startRecording(arn)
          .catch(err => {
            // Expected, self-resolving: DTLS still handshaking, or a
            // conversation channel waiting for its second participant. The
            // K14 tick re-drives both.
            // LOCK_UNAVAILABLE: the coordination lock's Redis is down;
            // RecordingManager already logged it and the tick retries.
            const expected = err && (err.code === 'NO_PRODUCERS' || err.code === 'AWAITING_PARTICIPANTS'
              || err.code === 'LOCK_UNAVAILABLE');
            if (!expected) req.log.error({ err: err.message }, 'WHIP recording start failed');
          });
      }
      // hub#1236 — refresh per-arn fan-out gauge now that the producer
      // count has grown. WHEP-side refresh (after consumer-create) lands
      // the matching "actual" delta — together they give
      // SfuConsumerWiringSkew a coherent expected/actual ratio within
      // ~one scrape interval. Also refresh the per-(arn × pod × kind)
      // gauge.
      try {
        const snap = computeFanoutSnapshot({
          roomManager: deps.roomManager, transportManager: deps.transportManager, arn
        });
        metrics.setFanoutCounts(arn, snap.expected, snap.actual);
        metrics.setConsumersPerPod(arn, snap.byKind);
        // Pod-scoped orphan sweep — see computePipeOrphanTargets.
        metrics.setPipeOrphanTargets(
          computePipeOrphanTargets(deps.meshPipeManager, deps.transportManager)
        );
      } catch (_) {}
      const answerSdp = buildAnswer({ transport: tInfo, producers, parsedOffer: parsed });
      const whipHeaders = {
        'Content-Type': 'application/sdp',
        'Location': `/api/channels/${encodeURIComponent(arn)}/whip/${tInfo.id}`,
        'X-SFU-Node': process.env.NODE_ID || 'unknown',
      };
      res.status(201)
        .set('Content-Type', whipHeaders['Content-Type'])
        .set('Location', whipHeaders['Location'])
        .set('X-SFU-Node', whipHeaders['X-SFU-Node'])
        .send(answerSdp);
      whipTransportCommitted = true;
      whipOutcome = 'success';
      // Participant resource (src/services/participantStore.js): this
      // publisher connection and its tracks, under the token's participant
      // (a stream-key or admin publisher: its publish id without the screen
      // suffix), with the token's identity and attributes and the client
      // information of this request.
      {
        const publishBase = isScreenPublisher ? participantId.slice(0, -':screen'.length) : participantId;
        const participantKey = (req.authMode === 'jwt' && participantKeyFromClaims(req.token)) || publishBase;
        const profile = req.authMode === 'jwt'
          ? profileFromClaims(req.token)
          : { credential: req.authMode === 'admin' ? 'admin' : 'streamKey', role: 'publisher', identities: [participantKey] };
        Object.assign(profile, clientInfo(req.headers, req.query));
        const transport = tInfo.transport;
        if (!transport || !transport.closed) {
          const connId = `whip-${tInfo.id}`;
          participants.connectionOpened({ arn, participantId: participantKey, connId, kind: 'whip', profile });
          for (const live of producers) {
            if (!live || live.closed) continue;
            participants.trackStarted({
              arn, participantId: participantKey, producerId: live.id, kind: live.kind,
              source: isScreenPublisher ? 'screen' : 'camera',
              muted: live.appData && live.appData.state ? live.appData.state.muted : undefined,
            });
            if (live.observer) live.observer.once('close', () => participants.trackEnded(live.id));
          }
          if (transport && transport.observer) {
            transport.observer.once('close', () => participants.connectionClosed({ arn, participantId: participantKey, connId }));
          }
        }
      }
      // hub#1242 — promote the pending claim to a completed cache entry so
      // any in-flight retry (or one arriving within the TTL window) replays
      // this exact response without touching mediasoup state. Fire-and-forget;
      // a redis blip here just means the next retry creates a fresh transport.
      if (idempotency) {
        completeIdempotency({
          redis: idemRedis,
          scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key,
          bodyHash: idempotency.bodyHash,
          response: { status: 201, headers: whipHeaders, body: answerSdp },
          ttlMs: IDEMPOTENCY_TTL_MS,
        }).catch(() => {});
      }
    } catch (err) {
      if (err && err.code === 'POD_AT_CAPACITY') {
        // Admission control: the pod is at MAX_TRANSPORTS_PER_POD. Same
        // answer as WHEP — 503 + Retry-After so the client lands elsewhere.
        req.log.warn({ err: err.message }, 'WHIP rejected — pod at capacity');
        whipOutcome = 'rejected_capacity';
        if (!res.headersSent) {
          res.status(503)
            .set('Retry-After', '5')
            .type('application/json')
            .send(JSON.stringify({ error: 'pod at capacity', retryAfter: 5 }));
        }
      } else {
        req.log.error({ err: err.message, stack: err.stack }, 'WHIP failed');
        whipOutcome = 'server_error';
        if (!res.headersSent) res.status(500).type('text/plain').send(err.message);
      }
      // hub#1242 — drop the pending marker so a legitimate retry isn't
      // blocked by a 425 for the full TTL after a transient failure.
      if (idempotency) {
        releaseIdempotency({
          redis: idemRedis,
          scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key,
        }).catch(() => {});
      }
    } finally {
      if (gateAcquired) deps.admissionGate.release();
      if (whipTransport && !whipTransportCommitted) {
        await abandonWhipTransport(deps, whipTransport, req.log);
      }
      recordWhip();
      // Wave 8.9 — end the WHIP span with outcome.
      try {
        _whipSpan.setAttribute('sfu.whip.outcome', whipOutcome);
        _whipSpan.setStatus(
          whipOutcome === 'success'
            ? { code: 1 /* OK */ }
            : { code: 2 /* ERROR */, message: whipOutcome }
        );
        _whipSpan.end();
      } catch (_) { /* spans must never crash the request path */ }
    }
  };
  return [whipAuth, whipPost];
}

// Returns the channel if the Bearer token is either a valid stream key for the
// given ARN or matches the admin token. Returns null if auth fails. The
// admin-token branch is silently skipped when ADMIN_TOKEN is unset — we never
// accept a hardcoded default like 'admin'.
async function resolveChannelAuth(channelStore, arn, authHeader) {
  const m = (authHeader || '').match(/^Bearer\s+(.+)$/);
  if (!m) return null;
  const tok = m[1].trim();
  const adminToken = process.env.ADMIN_TOKEN;
  if (adminToken && safeEqual(tok, adminToken)) {
    return channelStore.get(arn);
  }
  const ch = await channelStore.resolveByKey(tok);
  return (ch && ch.arn === arn) ? ch : null;
}

// True when the Bearer credential is ADMIN_TOKEN (the operator), as opposed
// to a channel's stream key. Same rule as resolveChannelAuth's admin branch.
function isAdminBearer(authHeader) {
  const m = (authHeader || '').match(/^Bearer\s+(.+)$/);
  const adminToken = process.env.ADMIN_TOKEN;
  return Boolean(m && adminToken && safeEqual(m[1].trim(), adminToken));
}

// RecordingManager mints recording ids as the start time's ISO string with
// ':' and '.' replaced by '-', then '-' and 8 hex chars, e.g.
// 2026-11-09T10-00-00-000Z-0a1b2c3d.
const RECORDING_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/;

function isRecordingId(id) {
  return typeof id === 'string' && RECORDING_ID_RE.test(id);
}

// channelRecordingPath(root, arn, ...segments): `<root>/<arn's directory>/...`
// or null when it would leave the channel's directory (./teardown.js).
const { channelRecordingPath, teardownChannel } = require('./teardown');

// PUT /:arn/recording-config waits this long for the recording start it
// triggers, so a start the coordination lock refused can be reported.
const RECORDING_CONFIG_START_WAIT_MS = 3000;

function dvrCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
}

// Range-aware file streamer for DVR segment serving. Supports a single
// `bytes=start-end` range (sufficient for HLS players + curl).
function serveFileRange(req, res, filePath, contentType) {
  let stat;
  try { stat = fs.statSync(filePath); } catch (_) {
    return res.status(404).type('text/plain').send('segment not found');
  }
  // Without this guard, fs.createReadStream() on a directory throws
  // EISDIR asynchronously on the stream and the unhandled error takes
  // the whole process down via uncaughtException.
  if (!stat.isFile()) {
    return res.status(404).type('text/plain').send('segment not a file');
  }
  const total = stat.size;
  const range = req.headers.range;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'public, max-age=600');
  const pipeWithErrorGuard = (opts) => {
    const stream = opts ? fs.createReadStream(filePath, opts) : fs.createReadStream(filePath);
    stream.on('error', (err) => {
      try {
        if (!res.headersSent) {
          res.status(500).type('text/plain').send(`segment read failed: ${err.code || err.message}`);
        } else {
          res.destroy(err);
        }
      } catch (_) { /* swallow — response already torn down */ }
    });
    stream.pipe(res);
    return stream;
  };
  if (!range) {
    res.setHeader('Content-Length', total);
    return pipeWithErrorGuard(null);
  }
  const m = /^bytes=(\d*)-(\d*)$/.exec(range);
  if (!m) {
    res.setHeader('Content-Length', total);
    return pipeWithErrorGuard(null);
  }
  let start = m[1] === '' ? null : parseInt(m[1], 10);
  let end = m[2] === '' ? null : parseInt(m[2], 10);
  if (start == null && end != null) { start = total - end; end = total - 1; }
  if (start == null) start = 0;
  if (end == null) end = total - 1;
  if (start >= total || end >= total || start > end) {
    res.status(416).setHeader('Content-Range', `bytes */${total}`);
    return res.end();
  }
  res.status(206);
  res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
  res.setHeader('Content-Length', end - start + 1);
  pipeWithErrorGuard({ start, end });
}

/**
 * Decide whether a WHIP DELETE handler should release this arn's
 * ChannelOwnership claim. Releasing too eagerly creates a split-ownership
 * window where another pod could claim the arn while sibling transports
 * (camera while screen tears down, or co-publishers) are still active on
 * this pod.
 *
 * Returns true (= release) iff no participant in the room still owns at
 * least one producer. `room == null` (auto-closed empty room) also
 * returns true. The caller has already invoked `roomManager.leaveRoom`
 * on the participant tied to the DELETE'd transport, so this room view
 * already excludes the DELETE'd participant.
 *
 * Exported on module.exports for unit tests; not part of the public API.
 */
/**
 * Whether a verified participant JWT names the participant a publisher
 * transport was created for. WHIP clients publish under the token's memberId
 * (`mid`) or its legacy `participantId` claim, and screen-share under
 * `<that id>:screen`, so the transport's participant id with any `:screen`
 * suffix removed must equal one of those two claims.
 */
function tokenOwnsParticipant(token, participantId) {
  if (!token || typeof participantId !== 'string' || !participantId) return false;
  const base = participantId.endsWith(':screen') ? participantId.slice(0, -':screen'.length) : participantId;
  return [token.mid, token.participantId].some((id) => typeof id === 'string' && id !== '' && id === base);
}

/**
 * Every identity a verified participant JWT carries: memberId (`mid`), the
 * legacy `participantId` claim and the app user id (`sub`). The denylist is
 * keyed by participant id, so a kick is checked against all of them — a
 * fresh token for the same user keeps `mid` and `sub` even when its
 * per-call `participantId` changes.
 */
function tokenIdentities(token) {
  if (!token) return [];
  const out = [];
  for (const id of [token.mid, token.participantId, token.sub]) {
    if (typeof id === 'string' && id.trim() && !out.includes(id)) out.push(id);
  }
  return out;
}

/**
 * The participant id a WHIP publish is keyed under when the caller holds a
 * participant JWT. The identity comes from the token: `?memberId=` /
 * `?participantId=` (first non-empty wins, as for other callers) may only
 * name the token's `mid` or `participantId` claim, optionally with the
 * `:screen` suffix the screen-share sub-publisher uses. Without a query id
 * the token's `participantId` claim (else `mid`) is used.
 *
 * @returns {{ ok: true, participantId: string } | { ok: false, error: string }}
 */
function whipParticipantFromToken(token, query) {
  const claimed = [token && token.participantId, token && token.mid]
    .find((id) => typeof id === 'string' && id.trim());
  if (!claimed) return { ok: false, error: 'participant token carries no participant identity' };
  const q = query || {};
  const requested = q.memberId || q.participantId;
  if (requested === undefined || requested === '') return { ok: true, participantId: claimed };
  if (typeof requested !== 'string' || !tokenOwnsParticipant(token, requested)) {
    return { ok: false, error: 'participant identity does not match token' };
  }
  return { ok: true, participantId: requested };
}

/**
 * The participant id an anonymous stream-key (or admin) WHIP is keyed under on
 * a single-publisher channel. One stable id per channel is what lets a
 * reconnecting encoder supersede its previous session (supersedePublisher.js).
 */
const STREAM_KEY_PUBLISHER_ID = 'whip-publisher';

/**
 * Whether a channel is single-publisher by its own configuration: its
 * recording profile resolves to `broadcast` (one publisher, one recorded
 * leg; set explicitly, or synthesized from the legacy
 * `composePerPeer: false, transcribe: false` flags). Channels with the
 * `hangout` or `dm` profile, stages (`POST /api/stages`) and channels with
 * no profile (`none`) are treated as possibly multi-publisher.
 */
function isSinglePublisherChannel(channel) {
  const rc = channel && channel.recordingConfiguration;
  if (!rc || typeof rc !== 'object') return false;
  const profile = (rc.resolved && rc.resolved.profile) || rc.recordingProfile;
  return profile === 'broadcast';
}

function shouldReleaseArnOnDelete(room) {
  if (!room) return true;
  for (const p of room.participants.values()) {
    if (p && p.producers && p.producers.size > 0) return false;
  }
  return true;
}

module.exports = (deps) => {
  const { channelStore, recordingManager, thumbnailManager, tapManager, recordingDir, channelOwnership, nodeId } = deps;
  const r = express.Router();

  // Route rate limiters from the active profile (RATE_LIMIT_PROFILE:
  // production by default, hangout-dev, legacy-ip; limits and the reasoning
  // behind each are in src/middleware/rateLimitProfiles/profiles.js). Each is
  // mounted as the FIRST middleware of its route, before body parsing and
  // auth: the limiter verifies the credential itself, keys verified callers
  // on their identity and charges everything else (no credential, or one
  // that fails) to the client address, so failed auth is limited too.
  // Server credentials (admin / ops / service token) are exempt.
  // createRouteLimiter throws on an unknown route name, so a typo fails at
  // boot. WHIP gets cold + warm gates in sequence: cold skips verified
  // callers, so each request passes exactly one. Teardown routes (WHIP,
  // WHEP and tap DELETE) are deliberately ungated.
  const whipRateLimit = [
    createRouteLimiter(deps, 'whip.cold'),
    createRouteLimiter(deps, 'whip.warm'),
  ];
  const whepRateLimit = createRouteLimiter(deps, 'whep.create');
  const whepPatchRateLimit = createRouteLimiter(deps, 'whep.patch');
  const chatTokenRateLimit = createRouteLimiter(deps, 'token.chat');
  const channelCreateRateLimit = createRouteLimiter(deps, 'channel.create');
  const channelDeleteRateLimit = createRouteLimiter(deps, 'channel.delete');
  const composeRateLimit = createRouteLimiter(deps, 'recording.compose');
  const participantTokenRateLimit = createRouteLimiter(deps, 'token.participant');
  const playbackTokenRateLimit = createRouteLimiter(deps, 'token.playback');
  const keyRotateRateLimit = createRouteLimiter(deps, 'key.rotate');
  const tapCreateRateLimit = createRouteLimiter(deps, 'tap.create');
  const chatBanRateLimit = createRouteLimiter(deps, 'chat.ban');
  const chatEventRateLimit = createRouteLimiter(deps, 'chat.event');
  const timedMetadataRateLimit = createRouteLimiter(deps, 'timed.metadata');
  const clipCreateRateLimit = createRouteLimiter(deps, 'clip.create');
  const participantReadRateLimit = createRouteLimiter(deps, 'participant.read');
  const participantControlRateLimit = createRouteLimiter(deps, 'participant.control');

  // Phase 3: redirect ARN-scoped requests to the owning pod if different.
  // Applies ONLY to routes that reach live producer/recording/thumbnail
  // state; channel create/list/get are safe on any pod since they only hit
  // Redis, while channel DELETE tears down the owner's live state and is
  // routed (OWNED_METHOD_PATTERNS). Skip when the request is already a
  // signed proxy hop to prevent redirect loops between pods.
  //
  // A routed request gets 307 to /api/proxy/<owner>/<original path>; the
  // client re-sends method and body there (307 preserves both) and that
  // pod relays it to the owner with the raw body (express.raw on the proxy
  // route, src/handlers/api/index.js), so JSON bodies survive the hop. The
  // relaying pod signs the hop only when its own view agrees the target
  // owns the channel; an unsigned hop arriving at the owner is routed
  // again, resolves to the owner itself, and is served there.
  //
  // WHIP POST redirects only when an existing owner already holds the channel.
  // If the ownership key is absent (resolve → null), the POST falls through
  // and claim() inside the handler acquires ownership on this pod. That way
  // fresh publishes take ownership on whichever pod the browser picked, while
  // duplicate publishes to a live channel are steered to the owning pod.
  //
  // Non-matching paths fall through untouched.
  const OWNED_PATTERNS = [
    /^\/[^/]+\/whip$/,                  // WHIP POST
    /^\/[^/]+\/whip\/[^/]+$/,          // WHIP DELETE (resource URL)
    /^\/[^/]+\/whep$/,                  // WHEP POST
    /^\/[^/]+\/whep\/[^/]+$/,          // WHEP resource URL (PATCH/DELETE for trickle ICE + teardown)
    /^\/[^/]+\/recordings$/,            // GET recordings list
    /^\/[^/]+\/recording$/,             // GET live recording state
    /^\/[^/]+\/recording-config$/,      // PUT recording config
    // Interval thumbnails of a running recording are read on the pod recording it.
    /^\/[^/]+\/recordings\/[^/]+\/(thumbnails|media\/(thumbnails\/thumb\d+|latest_thumbnail\/thumb)\.jpg)$/,
    /^\/[^/]+\/thumbnail\.jpg$/,        // GET thumbnail
    /^\/[^/]+\/thumbnail-config$/,      // PUT thumbnail config
    /^\/[^/]+\/taps$/,                  // POST/GET taps
    /^\/[^/]+\/taps\/[^/]+$/,          // DELETE tap
    // DVR playback: the synthesized playlist + segments must be served
    // by the pod that actually wrote the local recording files. Without
    // these patterns, a multi-replica deployment serves 404s from the
    // wrong pod (segments live on the recording pod's local FS / PVC).
    /^\/[^/]+\/dvr\/playlist\.m3u8$/,   // GET DVR HLS playlist
    /^\/[^/]+\/dvr\/segments\/[^/]+$/, // GET DVR segment by index
    // compose-grid (on-demand): the leg files live on the pod that
    // wrote the recording; route both POST and GET to that pod so the
    // job's local FS reads succeed.
    /^\/[^/]+\/recordings\/[^/]+\/compose$/,
    /^\/[^/]+\/recordings\/[^/]+\/compose\/[^/]+$/,
    // Timed metadata is queued in the memory of the pod that runs the
    // channel's HLS muxer, i.e. the owner.
    /^\/[^/]+\/timed-metadata$/,
    // StopStream (POST /api/channels/:arn/stream/stop, mounted after this
    // router in src/handlers/api/index.js but still passing through this
    // middleware): the producers and transports it closes live on the owner.
    /^\/[^/]+\/stream\/stop$/,
    // GetStream (GET /api/channels/:arn/stream, mounted the same way): the
    // live session id and ingest health exist only on the owner, so a
    // non-owner would report its own partial view.
    /^\/[^/]+\/stream$/,
  ];
  // Method-specific owner routes: the path alone also names a route that is
  // safe on any pod. DELETE /:arn tears down the channel's live state, which
  // only the owner holds (GET /:arn reads Redis and stays local).
  const OWNED_METHOD_PATTERNS = [
    { method: 'DELETE', re: /^\/[^/]+\/?$/ },
    // Explicit participant reap closes the owner's transports. GET on the
    // same path (GetParticipant, ./participants.js) reads Redis and is
    // answered by any pod, as are the list and revoke / grant (those reach
    // every pod over pub/sub).
    { method: 'DELETE', re: /^\/[^/]+\/participants\/[^/]+$/ },
    // PATCH /:arn may disable thumbnails, whose pipeline runs on the owner.
    { method: 'PATCH', re: /^\/[^/]+\/?$/ },
  ];
  const isOwnedRoute = (req) => OWNED_PATTERNS.some((re) => re.test(req.path))
    || OWNED_METHOD_PATTERNS.some((p) => p.method === req.method && p.re.test(req.path));
  r.use(async (req, res, next) => {
    try {
      if (!channelOwnership || !deps.redisMesh || !deps.redisMesh.connected) return next();
      // A peer's signed proxy hop is already routed (SEC-7: an unsigned or
      // client-set X-Sfu-Proxied is ignored and the request is routed like
      // any other; see src/cluster/interPodHop.js).
      if (interPodHop.verify(req).proxied) return next();
      // Local-dev direct-mode escape hatch (mirrors the WHEP-side bypass in
      // src/api/channels/whep.js). When the operator opens
      // http://localhost:39N1/.../whep with `X-SFU-Direct: 1`, they want
      // pod sfu-N to handle the request locally from its piped producer
      // — not 307 them to the channel owner. This is how the per-pod
      // port-forwards expose real cross-pod consumer placement in the UI.
      if (req.headers['x-sfu-direct'] === '1' || (req.query && req.query.direct === '1')) return next();
      if (!isOwnedRoute(req)) return next();
      // First segment of the path is the ARN (URL-encoded).
      const firstSeg = req.path.split('/').filter(Boolean)[0];
      if (!firstSeg) return next();
      let arn;
      try { arn = decodeURIComponent(firstSeg); } catch (_) { return next(); }
      // A pickoff relay hop carries its own HMAC (pickoff.js) instead.
      if (req.headers['x-sfu-proxied'] === '1' && pickoff.hasValidPickoffBypass(req, arn)) return next();
      // Prefer the coordination façade if wired; otherwise fall back to the
      // direct channelOwnership service (return shape is identical today).
      const owner = deps.coordination
        ? await deps.coordination.routeChannel(arn).catch(() => null)
        : await channelOwnership.resolve(arn);
      if (!owner || !owner.nodeId || owner.nodeId === nodeId) return next();

      // K10: don't 307 to a corpse. distributed-core's ResourceRouter.route()
      // returns the owner from the entity registry whether or not that owner
      // is still ALIVE. During the ~6.5s window between a pod kill and
      // AutoReclaim re-routing ownership, we'd otherwise 307 → /api/proxy/
      // <dead-pod>/... → proxy returns 503/502 → wcli loops on the redirect
      // until the validator's TTR budget expires. Instead: if the owner is
      // NOT in the alive-set, fall through and let this pod handle the WHIP.
      // ResourceRouter's claim() is consensus-backed (it rejects duplicate
      // claims), so the worst case is two pods both accepting a WHIP for
      // ~1ms while the conflict resolves — strictly better than 6.5s of
      // guaranteed failures. See K10 research design doc 2026-05-13.
      if (deps._clusterAdapter && typeof deps._clusterAdapter.aliveIdSet === 'function') {
        // Memoized Set<nodeId>; co-invalidated with the getAliveNodes
        // cache on membership delta events. O(1) lookup replaces the
        // per-request `.map(...).includes(...)` linear scan + alloc.
        if (!deps._clusterAdapter.aliveIdSet().has(owner.nodeId)) {
          (req.log || log).info(
            { arn, deadOwner: owner.nodeId },
            'redirect-skipped — owner not in alive-set, falling through to local handler'
          );
          return next();
        }
      } else if (deps._clusterAdapter && typeof deps._clusterAdapter.getAliveNodes === 'function') {
        // Back-compat fallback when aliveIdSet isn't wired (e.g. test rigs
        // using a stale ClusterAdapter mock). Build a Set for O(1) lookup —
        // the old .map(...).includes(...) was O(N) per request
        // (AUDIT-PERFORMANCE-2026-06-13 win-2; removed linear scan).
        const aliveIdSet = new Set(deps._clusterAdapter.getAliveNodes().map((n) => n.id || n.nodeId));
        if (!aliveIdSet.has(owner.nodeId)) {
          (req.log || log).info(
            { arn, deadOwner: owner.nodeId },
            'redirect-skipped — owner not in alive-set, falling through to local handler'
          );
          return next();
        }
      }
      // Build proxy URL: /api/proxy/<nodeId>/api/channels/<encodedArn>/<rest>
      const originalUrl = req.originalUrl || req.url;
      const location = `/api/proxy/${encodeURIComponent(owner.nodeId)}${originalUrl}`;
      res.setHeader('Location', location);
      res.setHeader('X-Sfu-Owner', owner.nodeId);
      // Wave 8.9 — lvs.placement.redirect span: records placement decisions
      // (307s) so Tempo traces show the picker-pod → owner-pod hop.
      try {
        const _redirectCtx = tracing.applyHeadSampleOverride(req);
        const _redirectSpan = tracing.getTracer('lvs.placement').startSpan(
          'lvs.placement.redirect',
          {
            attributes: {
              'sfu.node_id': process.env.NODE_ID || 'unknown',
              'sfu.arn': arn,
              'sfu.owner_node_id': owner.nodeId,
              'http.status_code': 307,
            },
          },
          _redirectCtx
        );
        _redirectSpan.end();
      } catch (_) { /* tracing must never block 307 */ }
      return res.status(307).type('text/plain').send(`owner is ${owner.nodeId}`);
    } catch (err) {
      (req.log || log).warn({ err: err.message }, 'redirect middleware failed');
      return next();
    }
  });

  // Channel-scoped auth tiers (src/auth/channelAuth.js). Every route below
  // that did not already check a credential uses one of these (security
  // review round 2, 2026-11-07).
  //   readAuth      — any credential for the arn, incl. a playback token
  //   mediaReadAuth — readAuth, plus a playback token in ?token= (media URLs)
  //   publisherAuth — stream key, publisher JWT for the arn, or admin
  const readAuth = channelAuth(channelStore, { playback: true });
  // Webhook targets: refuse internal addresses (deps.webhookTargetLookup
  // overrides DNS in tests).
  const webhookTargetCheck = (url) => validateWebhookTarget(url,
    deps.webhookTargetLookup ? { lookup: deps.webhookTargetLookup } : {});
  // Recording-config input checks shared by channel create and PUT
  // /recording-config. Returns an error message, or null when acceptable.
  // An s3.endpoint is a URL the recording pipeline uploads to (with the
  // channel's or the pod's credentials), so it gets the webhook-target rule;
  // LVS_WEBHOOK_ALLOWED_HOSTS admits an in-cluster object store.
  async function recordingConfigInputError({ destination, s3 } = {}) {
    if (destination !== undefined && !RECORDING_DESTINATIONS.includes(destination)) {
      return `destination must be one of: ${RECORDING_DESTINATIONS.join(', ')}`;
    }
    if (s3 !== undefined && s3 !== null && (typeof s3 !== 'object' || Array.isArray(s3))) {
      return 's3 must be an object';
    }
    if (s3 && s3.endpoint !== undefined && s3.endpoint !== null && s3.endpoint !== '') {
      if (typeof s3.endpoint !== 'string') return 's3.endpoint must be a URL';
      const target = await webhookTargetCheck(s3.endpoint);
      if (!target.ok) return `s3.endpoint: ${target.reason}`;
    }
    return null;
  }
  // Channel field validators, shared by the piecemeal PUT routes and
  // PATCH /:arn so their rules cannot diverge. Each returns an error
  // message, or null when the value is acceptable.
  const channelFieldErrors = {
    playbackRestrictionPolicy: validatePlaybackRestrictionPolicy,
    name(v) {
      if (typeof v !== 'string' || !v.trim()) return 'name must be a non-empty string';
      if (v.length > 128) return 'name must be at most 128 characters';
      return null;
    },
    type(v) {
      return v === 'STANDARD' || v === 'PRIVATE' ? null : 'type must be STANDARD or PRIVATE';
    },
    authorized(v) {
      return typeof v === 'boolean' ? null : 'authorized (boolean) required';
    },
    tags(v) {
      return validateChannelTags(v);
    },
    // { enabled: boolean, intervalSeconds: positive integer }
    thumbnailConfig(v) {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return 'thumbnailConfig must be an object';
      if (typeof v.enabled !== 'boolean') return 'enabled (boolean) required';
      const interval = parseInt(v.intervalSeconds, 10);
      if (!Number.isFinite(interval) || interval < 1) return 'intervalSeconds (positive integer) required';
      return null;
    },
    // A string; '' clears the webhook, anything else must be a public
    // http(s) target (see utils/webhookTarget).
    async webhookUrl(v) {
      if (typeof v !== 'string') return 'url required';
      if (v === '') return null;
      const target = await webhookTargetCheck(v);
      return target.ok ? null : target.reason;
    },
  };
  const normalizeThumbnailConfig = (v) => ({ enabled: v.enabled, intervalSeconds: parseInt(v.intervalSeconds, 10) });

  // Tap destinations: the SFU sends media to them, so the same rule as
  // webhook targets. URL destinations (webhook-pcm, whip) go through the
  // validator as-is; an RTP `host:port` target (parsed exactly as
  // TapManager._createRtpTap does) is checked as the host of an http URL,
  // which applies the identical address rule and LVS_WEBHOOK_ALLOWED_HOSTS.
  // Returns an error message, or null when acceptable.
  //
  // `operator: true` (the caller presented ADMIN_TOKEN) keeps the shape
  // checks but skips the internal-address rule: the rule stops a channel
  // owner (stream-key holder) aiming the pod at its own network, while the
  // operator legitimately points taps at in-cluster sinks — platform-api
  // creates the live-captions tap at http://localhost:3915/pcm by default.
  async function tapDestinationError(destination, { operator = false } = {}) {
    if (destination.type === 'rtp') {
      const [host, portStr] = String(destination.target || '').split(':');
      const port = Number(portStr);
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        return 'destination.target must be host:port';
      }
      // Refuse spellings the URL parser rewrites (127.1, 2130706433, …):
      // what is checked must be the host TapManager connects to.
      let parsedHost = null;
      try { parsedHost = new URL(`http://${host}/`).hostname; } catch (_) { /* invalid */ }
      if (parsedHost !== host.toLowerCase()) return 'destination.target host is not a valid hostname or IPv4 address';
      if (operator) return null;
      const target = await webhookTargetCheck(`http://${host}/`);
      return target.ok ? null : `destination.target: ${target.reason}`;
    }
    if (destination.type === 'webhook-pcm' || destination.type === 'whip') {
      if (typeof destination.url !== 'string' || !destination.url) return 'destination.url required';
      if (operator) {
        let u;
        try { u = new URL(destination.url); } catch (_) { return 'destination.url: url must be a valid URL'; }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'destination.url: url must be http or https';
        if (u.username || u.password) return 'destination.url: url must not carry credentials';
        if (!u.hostname) return 'destination.url: url has no host';
        return null;
      }
      const target = await webhookTargetCheck(destination.url);
      return target.ok ? null : `destination.url: ${target.reason}`;
    }
    return `unsupported destination.type: ${destination.type}`;
  }
  const mediaReadAuth = channelAuth(channelStore, { playback: true, queryToken: true });
  const publisherAuth = channelAuth(channelStore, { publisher: true });

  // WHIP: raw SDP body with quota check (hub#798) + rate limit (hub#1032)
  r.post('/:arn/whip', whipRateLimit, express.text({ type: ['application/sdp', 'text/plain'], limit: '128kb' }), checkStreamQuota(deps), makeWhipHandler(deps));

  // PATCH /:arn/producers/:producerId/state — owner mutates the producer-
  // state envelope (initial whitelist: { muted: boolean }). Stage-WS fans
  // out `producer.state-changed` so every subscriber re-renders.
  r.patch('/:arn/producers/:producerId/state',
    express.json({ limit: '4kb' }),
    bearerAuthFactory(deps.channelStore)({ allowJwt: true, requireRole: 'publisher' }),
    patchProducerState(deps),
  );
  // WHIP teardown — close transport + remove participant so tick loop stops recording.
  r.delete('/:arn/whip/:transportId', publisherAuth, async (req, res) => {
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);
      const { transportId } = req.params;
      req.log = req.log.child({ arn, transportId });
      const { transportManager, roomManager } = deps;
      const entry = transportManager.transports.get(transportId);
      // Idempotent DELETE: transport may have been reaped by observer.close
      // (DTLS drop) before the client's explicit teardown landed. 204 keeps
      // clients from logging cleanup-after-cleanup as a 4xx error.
      if (!entry) { req.log.info({}, 'WHIP DELETE already-gone'); return res.status(204).end(); }
      // The transport must belong to :arn — a credential for channel A must
      // not tear down a publisher in channel B (the admin wildcard included) —
      // and must be a publisher transport (viewers go through WHEP DELETE).
      if (entry.roomId !== arn || entry.type !== 'producer') {
        return res.status(404).type('text/plain').send('transport not found');
      }
      const { participantId } = entry;
      // A participant JWT may only tear down its own publisher; the stream key
      // and the admin token act for the channel owner.
      if (req.authMode !== 'streamKey' && req.authMode !== 'admin'
          && !tokenOwnsParticipant(req.token, participantId)) {
        return res.status(403).json({ error: 'transport belongs to another participant' });
      }
      // Close only the producers on THIS transport. The participant may have
      // republished on a newer transport (a DELETE for the old one can land
      // after the new WHIP), and that session must survive.
      const ownProducers = (entry.transport && entry.transport.appData && entry.transport.appData.producers) || new Map();
      for (const [prodId, prod] of Array.from(ownProducers.entries())) {
        try { prod.close(); } catch (_) {}
        if (participantId && typeof roomManager.removeProducer === 'function') {
          try { roomManager.removeProducer(arn, participantId, prodId); } catch (_) {}
        }
      }
      if (participantId) {
        const room = roomManager.getRoom(arn);
        const part = room && room.participants.get(participantId);
        if (part && (!part.producers || part.producers.size === 0)) {
          await roomManager.leaveRoom(participantId, arn).catch(() => {});
        }
      }
      try { entry.transport.close(); } catch (_) {}
      transportManager.transports.delete(transportId);
      // Phase 3: release ownership so another pod can claim on next publish.
      //
      // Only release when no publisher transports remain on this pod for this
      // arn — otherwise we'd hand ownership away while sibling transports
      // (camera while screen tears down, or co-publishers) are still active.
      // This race was masked pre-c8a0c22 because camera+screen shared one
      // transport (`memberId` collapsed the screen pid). Post-fix they're
      // independent, so stopping screen-share would otherwise unclaim the
      // arn while the camera keeps publishing — a sibling pod could then
      // claim the same arn and split ownership, breaking new-joiner WHEPs
      // and routed recording-status polls. See screen-share-fanout sweep
      // 2026-06-04.
      if (shouldReleaseArnOnDelete(roomManager.getRoom(arn))) {
        if (deps.coordination) {
          deps.coordination.releaseChannel(arn).catch(() => {});
        } else if (deps.channelOwnership) {
          deps.channelOwnership.release(arn).catch(() => {});
        }
      }

      // Decrement stream counter on teardown (hub#798) through the release
      // the WHIP POST hung on this entry: it targets the account that was
      // incremented and runs at most once, so the close observer (which may
      // fire on the close above, or later) cannot decrement again.
      // Transports not created by WHIP POST carry no release and were never
      // counted.
      if (typeof entry.releaseStreamQuota === 'function') {
        const released = entry.releaseStreamQuota();
        if (released) await released;
      }

      req.log.info({ participantId }, 'WHIP DELETE');
      res.status(200).end();
    } catch (err) {
      req.log.error({ err: err.message }, 'WHIP DELETE failed');
      res.status(500).type('text/plain').send(err.message);
    }
  });
  // Explicit participant reap — fast-path "leave call" hook for platform-api.
  //
  // DELETE /:arn/participants/:participantId
  //
  // When the FE clicks "leave call", websocket-gateway forwards the intent to
  // platform-api, which calls this endpoint instead of waiting ~10-30s for
  // ICE/DTLS to time out the participant's transports. We look up the room
  // by ARN, then ask RoomManager.leaveRoom() to evict the participant; that
  // cascades into producer cleanup via the observer.close listeners installed
  // in the WHIP POST handler (W6/W7).
  //
  // Auth: Bearer streamKey (channel-scoped) OR ADMIN_TOKEN. Never unauthenticated.
  //
  // Screen-share sibling: a publisher with id "xxx" may also have spawned a
  // screen-share pid "xxx:screen" via a second WHIP. Reap that too in the same
  // call so the FE only needs one round-trip.
  //
  // Idempotent: a second call after a successful reap returns 204 (NOT 500).
  r.delete('/:arn/participants/:participantId', async (req, res) => {
    let outcome = 'error';
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);
      const participantId = decodeURIComponent(req.params.participantId);
      req.log = req.log.child({ arn, participantId });
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) {
        return res.status(401).json({ error: 'missing bearer token' });
      }
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });

      const { roomManager, transportManager } = deps;
      const room = roomManager && roomManager.getRoom(arn);
      if (!room) {
        outcome = 'not_found';
        return res.status(204).end();
      }

      // Candidate pids: primary + optional screen-share sibling. Only include
      // the sibling if it's actually present in the room — keeps the
      // idempotent "second call → 404" contract intact when only the primary
      // existed.
      const candidates = [participantId];
      const screenPid = `${participantId}:screen`;
      if (room.participants.has(screenPid)) candidates.push(screenPid);

      // If the primary pid is also absent, treat as 204 (idempotent re-reap).
      if (!room.participants.has(participantId) && !room.participants.has(screenPid)) {
        outcome = 'not_found';
        return res.status(204).end();
      }

      let reaped = 0;
      for (const pid of candidates) {
        const part = room.participants.get(pid);
        if (!part) continue;
        // Proactively close every producer on this participant so the
        // observer.close listeners (W6) fire and DTLS state tears down
        // immediately, rather than waiting on leaveRoom() to cascade.
        if (transportManager && part.producers) {
          for (const [prodId] of part.producers) {
            const prod = transportManager.getProducer && transportManager.getProducer(prodId);
            if (prod) { try { prod.close(); } catch (_) { /* best-effort */ } }
          }
        }
        // leaveRoom() returns null when the participant is unknown; treat as
        // benign (idempotent — another reap or DTLS-timeout cleanup beat us
        // to it). Throws are caught by the outer try/catch → 500.
        const left = await roomManager.leaveRoom(pid, arn).catch(() => null);
        if (left) reaped += 1;
      }

      if (reaped === 0) {
        outcome = 'not_found';
        return res.status(204).end();
      }

      outcome = 'reaped';
      req.log.info({ reaped }, 'participant reap');
      return res.status(204).end();
    } catch (err) {
      req.log.error({ err: err.message, arn: req.params.arn, participantId: req.params.participantId },
        'participant reap failed');
      // Don't echo internal err.message; mirrors WHEP DELETE.
      return res.status(500).json({ error: 'internal error' });
    } finally {
      if (typeof metrics.observeParticipantReap === 'function') {
        metrics.observeParticipantReap(outcome);
      }
    }
  });

  // WHEP: raw SDP body (with playback auth + quota check + rate limit, hub#798, hub#1032)
  r.post('/:arn/whep', whepRateLimit, express.text({ type: ['application/sdp', 'text/plain'], limit: '128kb' }), playbackAuthMiddleware(deps), checkViewerQuota(deps), whepHandler(deps));

  // WHEP PATCH — trickle ICE candidate updates on the consumer transport.
  // Factory lives in ./whep-patch (sibling); shape mirrors ./whep —
  // require('./whep-patch')(deps) → [authMiddleware, handler].
  const [whepPatchAuth, whepPatchHandler] = require('./whep-patch')(deps);
  r.patch('/:arn/whep/:transportId',
    whepPatchRateLimit,
    express.text({ type: ['application/trickle-ice-sdpfrag'], limit: '32kb' }),
    playbackAuthMiddleware(deps),
    whepPatchAuth,
    whepPatchHandler);

  // WHEP layers — change the simulcast layer a live subscription receives
  // (B5): a shelf tile asks for the lowest layer, a large window for the
  // top one, with no re-subscribe. Same auth as PATCH / DELETE.
  r.post('/:arn/whep/:transportId/layers',
    whepPatchRateLimit,
    express.json({ limit: '1kb' }),
    playbackAuthMiddleware(deps),
    whepPatchAuth,
    require('./whep-layers')(deps));

  // WHEP teardown — close consumer transport. Mirrors WHIP DELETE but only
  // permits teardown of consumer-side transports (type === 'consumer'); a WHEP
  // DELETE must not be able to close a WHIP (producer) transport.
  //
  // Audit fixes:
  //   - #2 (asymmetric auth): now gated by the SAME whepPatchAuth used
  //     by PATCH (WHEP_REQUIRE_AUTH-gated bearer). Without this, anyone
  //     who knows a transportId could DELETE someone else's consumer.
  //   - #3 (quota leak): the POST handler increments viewer count, but
  //     the WHEP cleanupSession() is local to the POST closure — it
  //     does NOT fire from observer.close() in the path we trigger by
  //     calling entry.transport.close() here. Decrement explicitly.
  //   - #4 (500 leak): err.message echoed to client could expose
  //     internal state. Use a static "internal error" string.
  r.delete('/:arn/whep/:transportId',
    playbackAuthMiddleware(deps),
    whepPatchAuth,
    async (req, res) => {
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);
      const { transportId } = req.params;
      req.log = req.log.child({ arn, transportId });
      const { transportManager } = deps;
      const entry = transportManager.transports.get(transportId);
      // Idempotent DELETE: transport may have been reaped server-side (DTLS
      // drop → observer.close) before the client's teardown landed. 204 keeps
      // browsers from logging cleanup-after-cleanup as a 4xx error.
      if (!entry) { req.log.info({}, 'WHEP DELETE already-gone'); return res.status(204).end(); }
      // Security guard: refuse to close a publisher transport via a WHEP
      // resource URL. Keep as 404 — semantically "no WHEP consumer here".
      // ...and refuse a transport that belongs to another channel.
      if (entry.type !== 'consumer' || entry.roomId !== arn) return res.status(404).type('text/plain').send('transport not found');
      // Run the WHEP POST-installed cleanup (idempotent — won't double-
      // decrement viewers if the transport's observer already fired).
      // Falls back to manual close + decrement when cleanup wasn't
      // installed (older entries / racing setup).
      if (typeof entry._cleanupSession === 'function') {
        entry._cleanupSession();
      } else {
        try { entry.transport.close(); } catch (_) {}
        transportManager.transports.delete(transportId);
        if (deps.quotaEnforcer) {
          deps.quotaEnforcer.decrementViewers(arn).catch(() => { /* best effort */ });
        }
      }
      req.log.info({}, 'WHEP DELETE');
      res.status(204).end();
    } catch (err) {
      req.log.error({ err: err.message, transportId: req.params.transportId }, 'WHEP DELETE failed');
      res.status(500).type('text/plain').send('internal error');
    }
  });

  // HLS playback (per-channel ffmpeg muxer; idempotent ensure on first playlist hit)
  // Apply playback auth + viewer quota (hub#798) to protect authorized channels
  r.get('/:arn/hls/playlist.m3u8', playbackAuthMiddleware(deps), checkViewerQuota(deps), hlsCountViewer(deps), hlsPlaylist(deps));
  // master.m3u8 is the ABR entry point every HLS client asks for first, and it
  // has to go through the SAME handler: only the playlist handler calls
  // hlsMuxer.ensureChannel, which is what starts the muxer that writes the
  // playlist in the first place.
  //
  // hls.js documents this route in its header comment but it was never
  // registered, so the request fell through to the ':segment' catch-all below
  // — a static file read that never bootstraps anything. The file therefore
  // never existed, and every viewer of a live channel got a permanent
  // "segment not found" 404. Verified end to end: a call running in a room,
  // the channel present in LVS, and the watch modal reporting "Nothing is
  // being broadcast right now" for as long as anyone cared to wait.
  r.get('/:arn/hls/master.m3u8', playbackAuthMiddleware(deps), checkViewerQuota(deps), hlsCountViewer(deps), hlsPlaylist(deps));
  // Also counted: with ABR the player's ongoing poll is a rendition
  // playlist, and it arrives here rather than on either named route.
  r.get('/:arn/hls/:segment', playbackAuthMiddleware(deps), hlsCountViewer(deps), hlsSegment(deps));

  // (GET /:arn/hls/debug was removed: it was registered after
  // /:arn/hls/:segment, so it never ran, and it exposed transport tuples
  // with no auth. /api/debug/* covers that for operators.)

  // Timed-metadata injection (hub#141): payload appears as #EXT-X-DATERANGE on
  // the next playlist serve. Admin-token gated.
  r.post('/:arn/timed-metadata', timedMetadataRateLimit, express.json({ limit: '4kb' }), timedMetadataPost(deps));

  // Chat tokens (hub#140): mints short-lived RS256 JWTs with chat capabilities
  // (SEND_MESSAGE/DELETE_MESSAGE/DISCONNECT_USER). Admin-token gated.
  r.post('/:arn/chat-tokens', chatTokenRateLimit, express.json({ limit: '4kb' }), chatTokensPost(deps));

  // DVR / time-shifted playback (Phase F6) — synthesize HLS m3u8 from past
  // recordings overlapping [from, to]. Defaults: from = now-1h, to = now.
  r.get('/:arn/dvr/playlist.m3u8', mediaReadAuth, async (req, res) => {
    if (!req.log) req.log = log;
    dvrCors(res);
    try {
      const arn = decodeURIComponent(req.params.arn);
      req.log = req.log.child({ arn });
      const ch = await channelStore.get(arn);
      if (!ch) return res.status(404).type('text/plain').send('channel not found');
      const now = new Date();
      const fromIso = req.query.from || new Date(now.getTime() - 3600 * 1000).toISOString();
      const toIso = req.query.to || now.toISOString();
      let result;
      try {
        result = await synthesizeDvr({
          arn, fromIso, toIso, channelStore,
          recordingDir: recordingDir || (recordingManager && recordingManager.outputDir)
        });
      } catch (err) {
        if (err.code === 'NO_SEGMENTS') {
          return res.status(404).type('text/plain').send('no recordings overlap [from, to]');
        }
        if (err.code === 'BAD_RANGE' || err.code === 'BAD_ARN') {
          return res.status(400).type('text/plain').send(err.message);
        }
        throw err;
      }
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Cache-Control', 'no-cache');
      res.send(result.body);
    } catch (e) {
      req.log.error({ err: e.message }, 'DVR playlist failed');
      res.status(500).type('text/plain').send(e.message);
    }
  });

  // DVR segment by index — re-synthesizes (cheap) to map idx -> path, then streams.
  r.get('/:arn/dvr/segments/:idx', mediaReadAuth, async (req, res) => {
    if (!req.log) req.log = log;
    dvrCors(res);
    try {
      const arn = decodeURIComponent(req.params.arn);
      req.log = req.log.child({ arn, segmentIdx: req.params.idx });
      const idx = parseInt(req.params.idx, 10);
      if (!Number.isInteger(idx) || idx < 0) {
        return res.status(400).type('text/plain').send('bad segment index');
      }
      const now = new Date();
      const fromIso = req.query.from || new Date(now.getTime() - 3600 * 1000).toISOString();
      const toIso = req.query.to || now.toISOString();
      let result;
      try {
        result = await synthesizeDvr({
          arn, fromIso, toIso, channelStore,
          recordingDir: recordingDir || (recordingManager && recordingManager.outputDir)
        });
      } catch (err) {
        if (err.code === 'NO_SEGMENTS') return res.status(404).type('text/plain').send('no segments');
        if (err.code === 'BAD_ARN') return res.status(400).type('text/plain').send(err.message);
        throw err;
      }
      const seg = result.segments[idx];
      if (!seg) return res.status(404).type('text/plain').send('segment index out of range');
      // A stored segment is answered with a presigned redirect (503 while
      // its upload is pending); a local one is range-streamed from disk.
      return await sendDvrSegment(req, res, { arn, seg, recordingManager, serveFile: serveFileRange });
    } catch (e) {
      req.log.error({ err: e.message }, 'DVR segment failed');
      res.status(500).type('text/plain').send(e.message);
    }
  });

  // Channel create — admin-gated. GET endpoints (list / get-by-arn) remain
  // open for discovery; only the bare POST changes.
  //
  // hub#997: 3/10 channel-creates failed under concurrent harness load
  // (`docs/load-baseline.md`, Run 1 follow-up #3). createWithRetry
  // absorbs transient Redis socket churn without changing the success
  // path; on the first attempt it runs exactly once and returns. Total
  // worst-case wall time across all retries is ~350ms (50+100+200 base
  // + ±20% jitter), well under the harness's --max-time budget (10s).
  // The harness-side flakiness (no curl --max-time, `2>/dev/null ||
  // true` swallowing errors) is fixed separately in
  // `scripts/validate-sustained-load.sh`.
  // POST / — channel creation is a write mutation; requires OPS_TOKEN (or ADMIN_TOKEN fallback).
  r.post('/', channelCreateRateLimit, opsAuth, express.json({ limit: '16kb' }), async (req, res) => {
    const body = req.body || {};
    try {
      if (body.webhookUrl) {
        const target = await webhookTargetCheck(body.webhookUrl);
        if (!target.ok) return res.status(400).json({ error: target.reason });
      }
      if (body.recordingConfiguration !== undefined && body.recordingConfiguration !== null) {
        if (typeof body.recordingConfiguration !== 'object' || Array.isArray(body.recordingConfiguration)) {
          return res.status(400).json({ error: 'recordingConfiguration must be an object' });
        }
        const inputError = await recordingConfigInputError(body.recordingConfiguration);
        if (inputError) return res.status(400).json({ error: inputError });
        if (body.recordingConfiguration.destination === 's3') {
          const bucketError = podCredentialBucketError(body.recordingConfiguration.s3);
          if (bucketError) return res.status(403).json({ error: bucketError, code: 'BUCKET_NOT_ALLOWED' });
        }
        const thumbnailError = thumbnailConfigurationError(body.recordingConfiguration.thumbnailConfiguration);
        if (thumbnailError) return res.status(400).json({ error: thumbnailError });
      }
      if (body.tags !== undefined) {
        const tagsError = channelFieldErrors.tags(body.tags);
        if (tagsError) return res.status(400).json({ error: tagsError });
      }
      const channel = await createWithRetry(channelStore, {
        name: body.name,
        webhookUrl: body.webhookUrl,
        recordingConfiguration: body.recordingConfiguration,
        thumbnailConfig: body.thumbnailConfig,
        authorized: body.authorized,
        type: body.type,
        tags: body.tags,
      }, {
        onRetry: (attempt, retryAfterMs, err) => log.warn({
          attempt, retryAfterMs, err: err && err.message
        }, 'channel-create transient error — retrying')
      });
      if (deps.webhookDispatcher) {
        deps.webhookDispatcher.emit(channel.arn, 'channel.created', {
          name: channel.name, type: channel.type || 'STANDARD'
        }).catch(() => {});
      }
      // Pre-claim ownership on the originating pod so the very first
      // WHIP/WHEP doesn't race against the lazy claim path (which has a
      // ~hundreds-of-ms window where claim() is in flight but
      // getOwnerNodeId() still returns null — visible as 503
      // "channel has no owner yet — retry"). Best-effort: a failure
      // here just means we fall back to the lazy-claim path on first
      // WHIP, which is the prior behavior.
      if (deps.channelRouter && typeof deps.channelRouter.claim === 'function') {
        deps.channelRouter.claim(channel.arn).then(
          (r) => {
            if (r && r.owned) {
              log.info({ arn: channel.arn }, 'channel-create pre-claimed ownership');
            }
          },
          (err) => log.warn({ arn: channel.arn, err: err && err.message }, 'channel-create pre-claim failed (lazy claim will retry)'),
        );
      }
      res.status(201).json(withoutSecrets(channel));
    } catch (e) {
      res.status(500).json({ error: e && e.message });
    }
  });

  // GET /:arn/thumbnail.jpg — stream the most recent JPEG. Auto-starts pipeline.
  r.get('/:arn/thumbnail.jpg', mediaReadAuth, async (req, res) => {
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);
      req.log = req.log.child({ arn });
      const ch = await channelStore.get(arn);
      if (!ch) return res.status(404).type('text/plain').send('channel not found');
      if (!thumbnailManager) return res.status(503).type('text/plain').send('thumbnails disabled');
      if (ch.thumbnailConfig && ch.thumbnailConfig.enabled === false) {
        return res.status(404).type('text/plain').send('thumbnails disabled for channel');
      }
      if (!thumbnailManager.isRunning(arn)) {
        try {
          await thumbnailManager.ensureChannel(arn);
        } catch (err) {
          if (err && err.code === 'NO_PRODUCERS') {
            return res.status(503).type('text/plain').send('no active producers in channel');
          }
          throw err;
        }
      }
      const p = thumbnailManager.thumbnailPath(arn);
      if (!fs.existsSync(p) || fs.statSync(p).size === 0) {
        return res.status(503).type('text/plain').send('thumbnail not ready yet');
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, max-age=2');
      fs.createReadStream(p).pipe(res);
    } catch (e) {
      req.log.error({ err: e.message }, 'thumbnail serve failed');
      res.status(500).type('text/plain').send(e.message);
    }
  });

  // Recording artifacts need a credential scoped to the arn (security review
  // 2026-11-06: they were public with `Access-Control-Allow-Origin: *`).
  // Media routes also take a playback token in ?token= because <video src>
  // and <img src> cannot send headers; the list takes Bearer only.
  const recordingMediaAuth = recordingAuth(channelStore, { allowQueryToken: true });
  const recordingListAuth = recordingAuth(channelStore);
  r.use(require('./recordingThumbnails')(deps));

  // GET /:arn/recordings/:recordingId/thumbnail.jpg — recording-specific
  // thumbnail (the first-frame poster generated post-recording). Different
  // from the live thumbnail above. Served from this pod's disk when the file
  // is here; otherwise, for a recording stored in S3, a 302 to a presigned
  // URL for the record's thumbnailKey (src/api/recordings/storedPlayback.js).
  r.get('/:arn/recordings/:recordingId/thumbnail.jpg', recordingMediaAuth, async (req, res) => {
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);
      const recordingId = req.params.recordingId;
      req.log = req.log.child({ arn, recordingId });
      if (!isRecordingId(recordingId)) return res.status(400).type('text/plain').send('invalid recording id');
      const dir = recordingDir || (recordingManager && recordingManager.outputDir);
      if (!dir) return res.status(503).type('text/plain').send('recording-dir not configured');
      const p = channelRecordingPath(dir, arn, recordingId, 'thumbnail.jpg');
      if (!p) return res.status(400).type('text/plain').send('invalid recording path');
      if (!fs.existsSync(p)) {
        const { sendStoredPlayback } = require('../recordings/storedPlayback');
        return await sendStoredPlayback(res, { recordingManager, arn, recordingId, filename: 'thumbnail.jpg' }, 'thumbnail not found');
      }
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'private, no-store');
      fs.createReadStream(p).pipe(res);
    } catch (e) {
      req.log.error({ err: e.message }, 'recording thumbnail serve failed');
      res.status(500).type('text/plain').send('internal error');
    }
  });

  // GET /:arn/recordings/:recordingId/segments/:filename — stream a recorded
  // MP4 segment or the transcript from this pod's disk, or redirect to its
  // presigned S3 URL when it is not here. Range-aware so the browser can seek.
  // Auth: recordingAuth scoped to :arn (admin / stream key / participant JWT
  // as Bearer, or a playback token in ?token= for <video src>). Responses are
  // private and carry no wildcard CORS.
  //
  // Filename must match recording_NNNNN.mp4 exactly — guards against path
  // traversal (e.g. ../../../etc/passwd).
  r.get('/:arn/recordings/:recordingId/segments/:filename', recordingMediaAuth, async (req, res) => {
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);
      const recordingId = req.params.recordingId;
      const filename = req.params.filename;
      req.log = req.log.child({ arn, recordingId, filename });

      // recording_NNNNN.mp4 = legacy single-producer segments + composed grid.
      // peer_leg-NNN.mp4   = per-peer recording legs (one file per participant).
      // transcript.json    = merged transcript written by transcription-worker.
      // Both patterns are validated to prevent path traversal.
      if (!/^(recording_\d{5}|peer_leg-\d{3}|composed)\.mp4$|^transcript\.json$/.test(filename)) {
        return res.status(400).type('text/plain').send('invalid segment filename');
      }
      if (!isRecordingId(recordingId)) return res.status(400).type('text/plain').send('invalid recording id');
      const dir = recordingDir || (recordingManager && recordingManager.outputDir);
      if (!dir) return res.status(503).type('text/plain').send('recording-dir not configured');
      const p = channelRecordingPath(dir, arn, recordingId, filename);
      if (!p) return res.status(400).type('text/plain').send('invalid recording path');
      // Not on this pod's disk (recorded elsewhere, released after upload,
      // or the pod restarted): a recording in S3 is redirected to a
      // presigned URL for the record's key — the client range-requests
      // storage directly.
      if (!fs.existsSync(p)) {
        const { sendStoredPlayback } = require('../recordings/storedPlayback');
        return await sendStoredPlayback(res, { recordingManager, arn, recordingId, filename }, 'segment not found');
      }

      const stat = fs.statSync(p);
      const total = stat.size;
      const range = req.headers.range;

      // Content-Type by extension. mp4 is the bulk case; transcript.json
      // is the transcription-worker output served back to platform-api +
      // the FE for the transcript panel.
      const contentType = filename.endsWith('.json') ? 'application/json' : 'video/mp4';
      res.setHeader('Content-Type', contentType);
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Cache-Control', 'private, no-store');

      if (range) {
        // Parse `bytes=START-END` — END is optional.
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (!m) return res.status(416).type('text/plain').send('invalid range');
        const start = parseInt(m[1], 10);
        const end = m[2] ? parseInt(m[2], 10) : total - 1;
        if (start >= total || end >= total || start > end) {
          res.setHeader('Content-Range', `bytes */${total}`);
          return res.status(416).type('text/plain').send('range not satisfiable');
        }
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(end - start + 1));
        fs.createReadStream(p, { start, end }).pipe(res);
      } else {
        res.setHeader('Content-Length', String(total));
        fs.createReadStream(p).pipe(res);
      }
    } catch (e) {
      req.log.error({ err: e.message }, 'recording segment serve failed');
      res.status(500).type('text/plain').send('internal error');
    }
  });

  // PUT /:arn/thumbnail-config  Bearer streamKey or admin token, body { enabled, intervalSeconds }
  r.put('/:arn/thumbnail-config', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
      const body = req.body || {};
      const fieldError = channelFieldErrors.thumbnailConfig(body);
      if (fieldError) return res.status(400).json({ error: fieldError });
      const thumbCfg = normalizeThumbnailConfig(body);
      const updated = await channelStore.setThumbnailConfig(arn, thumbCfg);
      if (!updated) return res.status(404).json({ error: 'not found' });
      // If disabled, tear down any running pipeline.
      if (!thumbCfg.enabled && thumbnailManager) {
        thumbnailManager.stop(arn).catch(() => {});
      }
      res.json(withoutSecrets(updated));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // GET /:arn/recordings — list past recordings for channel (Bearer scoped to :arn)
  r.get('/:arn/recordings', recordingListAuth, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const page = pagination.parsePageRequest(req.query, 'recordings', {
        validatePosition: (p) => typeof p.id === 'string' && p.id.length > 0,
      });
      if (!page.ok) return res.status(400).json({ error: page.error });
      if (!recordingManager) return pagination.sendPage(res, 'recordings', page, [], null);
      // Walk order is the index order: oldest finished first (the Redis
      // list `recordings:<arn>`, capped at LVS_RECORDING_LIST_MAX_ENTRIES).
      // The cursor is the last recording id returned. Recordings finished
      // during a walk are appended after it, so they are included; every
      // recording present for the whole walk is returned once. If the
      // cursor's own recording is removed meanwhile (retention GC or the
      // list cap, both of which remove the oldest entries), the walk resumes
      // at the first recording that started after it.
      const all = await recordingManager.listRecordings(arn);
      let rest = all;
      if (page.position) {
        const after = page.position.id;
        let idx = all.findIndex((r) => r && r.recordingId === after);
        if (idx < 0) {
          const resume = all.findIndex((r) => r && typeof r.recordingId === 'string' && r.recordingId > after);
          idx = resume < 0 ? all.length : resume - 1;
        }
        rest = all.slice(idx + 1);
      }
      const items = rest.slice(0, page.maxResults);
      const last = items[items.length - 1];
      const next = rest.length > page.maxResults && last && last.recordingId ? { id: last.recordingId } : null;
      pagination.sendPage(res, 'recordings', page, items, next);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // GET /recordings/events — cross-channel recording lifecycle SSE.
  //
  // Used by the dashboard Recordings page to flip card badges in real
  // time as compose jobs progress: 'queued' → 'started' → 'progress' →
  // 'completed' | 'failed'. One connection per browser tab; events from
  // every channel ARN reach this stream via streamEventsHub's wildcard
  // subscriber set (cluster-wide if the hub has a cluster adapter wired).
  //
  // Wire shape: standard SSE, `data: { type, channelArn, data: {...} }`.
  // Only events whose `type` starts with `recording.` are forwarded;
  // producer.added / participant.left etc are filtered out so dashboard
  // traffic stays linear in compose job count, not in producer churn.
  //
  // Auth: ADMIN_TOKEN — the stream spans every channel.
  r.get('/recordings/events', adminAuth, (req, res) => {
    if (!deps.streamEventsHub || typeof deps.streamEventsHub.subscribeAll !== 'function') {
      return res.status(503).type('text/plain').send('streamEventsHub unavailable');
    }
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();
    res.write(`: connected ${new Date().toISOString()}\n\n`);
    // Heartbeat every 25s — keeps proxies (nginx 60s, etc) from killing
    // an idle connection and gives the FE EventSource a liveness signal.
    const heartbeat = setInterval(() => {
      try { res.write(`: ping\n\n`); } catch (_) {}
    }, 25000);
    // Pseudo-socket adapter for the hub. The hub calls `.emit('stream-event', msg)`
    // — translate that into an SSE frame.
    const pseudoSock = {
      emit(_name, msg) {
        if (!msg || typeof msg.type !== 'string') return;
        if (!msg.type.startsWith('recording.')) return;
        try { res.write(`data: ${JSON.stringify(msg)}\n\n`); } catch (_) {}
      },
    };
    const unsub = deps.streamEventsHub.subscribeAll(pseudoSock);
    const cleanup = () => {
      clearInterval(heartbeat);
      try { unsub(); } catch (_) {}
    };
    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
  });

  // POST /:arn/recordings/:recordingId/compose
  // GET  /:arn/recordings/:recordingId/compose/:composeJobId
  //
  // Assemble a Google-Meet-style grid mp4 from the recording's per-peer
  // leg files (peer_leg-NNN.mp4). The POST returns 202 with a jobId and
  // pollUrl; the GET returns the job's current status / progressPct /
  // terminal result. The job runs in-process under a Redis lock keyed
  // on (arn, recordingId) so two pods can never race on the same
  // recording. The compose job is robust against empty / truncated /
  // mismatched legs — selectComposeInputs triages, the repair pass
  // attempts ffmpeg -c copy re-mux on probe-failed legs, and a 0.9x
  // duration check downgrades the terminal status to 'degraded'.
  //
  // Auth: Bearer streamKey for the channel, or admin token.
  // Multi-pod: routed via OWNED_PATTERNS to the pod that wrote the
  // recording; if a stale pointer sends us a recording from another
  // pod, we 409 with `recordedNodeId` so the caller can re-route.
  function _composeBuildCandidates(rec, segDir) {
    // De-dupe by file path. Recording sessions whose tracks[] grows
    // duplicate entries — same legId pushed twice when the same
    // (participantId, kind) pair fires producerAdded across a reconnect —
    // would otherwise feed the same mp4 into xstack twice, doubling tile
    // count, breaking grid math, and surfacing as "5 speakers" / 2x2 grid
    // when there are really only 2 unique legs.
    const seen = new Set();
    const candidates = [];
    for (const t of (rec.tracks || [])) {
      const fnMatch = (t.file || t.url || t.key || '').match(/(?:peer_leg-\d+|recording_\d+)\.mp4$/);
      if (!fnMatch) continue;
      const file = path.join(segDir, fnMatch[0]);
      if (seen.has(file)) continue;
      seen.add(file);
      candidates.push({
        file,
        legId: t.legId || null,
        participantId: t.participantId || null,
        integrity: t.integrity || null,
      });
    }
    for (const s of (rec.segments || [])) {
      const fnMatch = (s.url || s.key || '').match(/recording_\d+\.mp4$/);
      if (!fnMatch) continue;
      const file = path.join(segDir, fnMatch[0]);
      if (seen.has(file)) continue;
      seen.add(file);
      candidates.push({ file, legId: null, participantId: null });
    }
    return candidates;
  }

  r.post('/:arn/recordings/:recordingId/compose',
    composeRateLimit,
    express.json({ limit: '8kb' }),
    async (req, res) => {
      if (!req.log) req.log = log;
      try {
        const arn = decodeURIComponent(req.params.arn);
        const recordingId = req.params.recordingId;
        req.log = req.log.child({ arn, recordingId });

        if (!(req.headers.authorization || '').match(/^Bearer\s+/)) {
          return res.status(401).json({ error: 'missing bearer token' });
        }
        const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
        if (!ch) return res.status(403).json({ error: 'invalid credentials' });

        if (!recordingManager) {
          return res.status(503).json({ error: 'recording manager not available' });
        }
        const redis = channelStore && channelStore.redis;
        if (!redis || redis.connected === false) {
          return res.status(503).json({ error: 'redis not available' });
        }

        const all = await recordingManager.listRecordings(arn);
        const rec = (all || []).find((rr) => rr.recordingId === recordingId);
        if (!rec) return res.status(404).json({ error: 'recording not found' });

        // 409 — still in progress (endedAt missing) unless override.
        const allowInProgress = req.query && (req.query['allow-in-progress'] === '1' || req.query.allowInProgress === '1');
        if (!rec.endedAt && !allowInProgress) {
          return res.status(409).json({ error: 'recording still in progress', recordingId });
        }

        // 409 — recording's nodeId doesn't match this pod. The OWNED_PATTERNS
        // middleware should have already 307'd; this is the defensive belt.
        const myNodeId = nodeId || process.env.NODE_ID || null;
        if (rec.nodeId && myNodeId && rec.nodeId !== myNodeId) {
          return res.status(409).json({ error: 'recording files not on this pod', recordedNodeId: rec.nodeId });
        }

        const dir = recordingDir || recordingManager.outputDir;
        if (!dir) return res.status(503).json({ error: 'recording-dir not configured' });
        // recordingId matched a stored row above, but the path guard is
        // cheap and keeps every recording route on the same rule.
        const segDir = isRecordingId(recordingId) ? channelRecordingPath(dir, arn, recordingId) : null;
        if (!segDir) return res.status(400).json({ error: 'invalid recording id' });

        const body = (req.body && typeof req.body === 'object') ? req.body : {};
        const force = !!body.force;
        const minLegDurationMs = (typeof body.minLegDurationMs === 'number' && body.minLegDurationMs >= 0)
          ? body.minLegDurationMs : 500;

        let candidates = _composeBuildCandidates(rec, segDir);
        if (Array.isArray(body.include) && body.include.length > 0) {
          const wanted = new Set(body.include);
          candidates = candidates.filter((c) => wanted.has(c.legId));
        }

        if (candidates.length === 0) {
          return res.status(400).json({ error: 'no source legs resolvable for this recording' });
        }
        // A leg that is not on this pod's disk is fetched from storage by
        // the compose job. A leg that is in neither place would be dropped
        // by triage and the job would re-render, and upload over,
        // composed.mp4 without that participant — refuse instead.
        const sources = classifyComposeSources(rec, candidates);
        if (sources.unavailable.length > 0) {
          return res.status(409).json({
            error: 'recording source legs are neither on this pod nor in storage',
            code: 'SOURCE_LEGS_NOT_LOCAL',
            missing: sources.unavailable.map((c) => path.basename(c.file)),
          });
        }

        // Build the per-recording backend from the recording's destination /
        // _storage snapshot so the composed upload lands in the same bucket.
        let backend = null;
        try {
          const cfg = (ch.recordingConfiguration || {});
          const { createBackend } = require('../../storage');
          backend = createBackend({
            destination: rec.destination || cfg.destination || 'local',
            outputDir: dir,
            s3: cfg.s3, gcs: cfg.gcs, azure: cfg.azure,
          });
        } catch (err) {
          req.log.warn({ err: err.message }, 'compose backend init failed — using file:// URLs');
        }

        // v3 timeline forwarding — when the recording carries
        // tracks[].startedAtMs/endedAtMs (or a top-level timeline block),
        // pass them through so runComposeJob can use the windowed
        // pipeline (segment-and-concat). Recordings without these fields
        // fall back to the static everyone-from-t=0 grid.
        let recordingDurationMs = null;
        if (rec.timeline && typeof rec.timeline.durationMs === 'number') {
          recordingDurationMs = rec.timeline.durationMs;
        } else if (rec.startedAt && rec.endedAt) {
          const start = Date.parse(rec.startedAt);
          const end = Date.parse(rec.endedAt);
          if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
            recordingDurationMs = end - start;
          }
        }
        const tracksForCompose = Array.isArray(rec.tracks) ? rec.tracks : null;

        let kicked;
        try {
          kicked = await recordingManager.enqueueComposeJob({
            arn, recordingId, segDir, candidates,
            tracks: tracksForCompose,
            recordingDurationMs,
            force, minLegDurationMs, backend, record: rec,
          });
        } catch (err) {
          if (err.code === 'ComposeQueueFull') {
            return res.status(503).json({ error: 'compose queue full', queueDepth: err.queueDepth });
          }
          req.log.warn({ err: err.message }, 'compose enqueue failed');
          return res.status(500).json({ error: err.message });
        }

        const pollUrl = `/api/channels/${encodeURIComponent(arn)}/recordings/${encodeURIComponent(recordingId)}/compose/${kicked.composeJobId}`;
        req.log.info({ jobId: kicked.composeJobId, status: kicked.status, dedup: kicked.dedup }, 'compose accepted');
        return res.status(202).json({
          composeJobId: kicked.composeJobId,
          status: kicked.status,
          pollUrl,
        });
      } catch (e) {
        if (req.log) req.log.error({ err: e.message }, 'compose POST crashed');
        res.status(500).json({ error: e.message });
      }
    }
  );

  r.get('/:arn/recordings/:recordingId/compose/:composeJobId', async (req, res) => {
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);
      const recordingId = req.params.recordingId;
      const composeJobId = req.params.composeJobId;
      req.log = req.log.child({ arn, recordingId, composeJobId });

      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) {
        return res.status(401).json({ error: 'missing bearer token' });
      }
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });

      if (!recordingManager) {
        return res.status(503).json({ error: 'recording manager not available' });
      }

      const job = await recordingManager.getComposeJob(composeJobId);
      if (!job) return res.status(404).json({ error: 'compose job not found' });
      if (job.arn && job.arn !== arn) {
        return res.status(404).json({ error: 'compose job not found' });
      }
      const payload = {
        composeJobId,
        status: job.status,
        progressPct: job.status === 'running' ? (job.progressPct || 0) : null,
      };
      if (job.composedSegment) payload.composedSegment = job.composedSegment;
      if (job.error) payload.error = job.error;
      if (job.stderrTail) payload.stderrTail = job.stderrTail;
      if (job.report) payload.report = job.report;
      return res.status(200).json(payload);
    } catch (e) {
      if (req.log) req.log.error({ err: e.message }, 'compose GET crashed');
      res.status(500).json({ error: e.message });
    }
  });

  // GET /:arn/recording — live recording state for the channel.
  //
  // Returns { isRecording, recordingId?, startedAt? } sourced from
  // RecordingManager.activeRecordings (so the answer is authoritative
  // for the pod that's actually running ffmpeg). Steered to the owning
  // pod via OWNED_PATTERNS. Public read — payload is benign metadata
  // (no streamKey, no segment URLs), and the gateway FE polls this to
  // drive the in-call REC pill.
  r.get('/:arn/recording', readAuth, async (req, res) => {
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);
      req.log = req.log.child({ arn });
      if (!recordingManager) {
        return res.status(200).json({ isRecording: false });
      }
      const running = recordingManager.isRunning(arn);
      const session = recordingManager.activeRecordings && recordingManager.activeRecordings.get(arn);
      // Held open for the reconnect window (no publisher right now): still
      // the same recording, so report it, flagged.
      const held = !running && session && !session._stopping && session._reconnectHoldSince != null;
      if (!running && !held) {
        return res.status(200).json({ isRecording: false });
      }
      const startedAt = session?.startedAt instanceof Date
        ? session.startedAt.toISOString()
        : (session?.startedAt ?? null);
      return res.status(200).json({
        isRecording: true,
        recordingId: session?.recordingId ?? null,
        startedAt,
        ...(held ? { awaitingReconnect: true } : {}),
      });
    } catch (e) {
      req.log.error({ err: e.message }, 'GET /:arn/recording failed');
      return res.status(500).json({ error: e.message });
    }
  });

  // PUT /:arn/recording-config   Bearer streamKey or admin token
  // body { enabled, destination?: 'local'|'s3', s3? }
  // Merges onto the stored configuration: fields not in the body
  // (recordingProfile, startWhenParticipants, overrides, …) are kept, a
  // missing destination keeps the stored one, and `s3` is merged key by key
  // so an update without credentials keeps the stored ones (no response
  // returns them, so a client cannot echo them back).
  r.put('/:arn/recording-config', express.json({ limit: '8kb' }), async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
      const { enabled, destination, s3 } = req.body || {};
      if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled (boolean) required' });
      const inputError = await recordingConfigInputError({ destination, s3 });
      if (inputError) return res.status(400).json({ error: inputError });
      const { resolved: _resolved, ...current } = ch.recordingConfiguration || {};
      const cfg = { ...current, enabled };
      const thumbnailError = applyThumbnailConfiguration(cfg, (req.body || {}).thumbnailConfiguration);
      if (thumbnailError) return res.status(400).json({ error: thumbnailError });
      if (destination !== undefined) cfg.destination = destination;
      if (s3) cfg.s3 = { ...(current.s3 && typeof current.s3 === 'object' ? current.s3 : {}), ...s3 };
      if (cfg.destination === 's3' && (!cfg.s3 || !cfg.s3.bucket || !cfg.s3.region)) {
        return res.status(400).json({ error: 's3 destination requires {bucket, region}' });
      }
      if (cfg.destination === 's3') {
        const bucketError = podCredentialBucketError(cfg.s3);
        if (bucketError) return res.status(403).json({ error: bucketError, code: 'BUCKET_NOT_ALLOWED' });
      }
      const updated = await channelStore.setRecordingConfiguration(arn, cfg);
      if (!updated) return res.status(404).json({ error: 'not found' });
      if (deps.webhookDispatcher) {
        deps.webhookDispatcher.emit(arn, 'channel.updated', { field: 'recordingConfiguration' }).catch(() => {});
      }
      // If enabling while a stream is active on this pod, kick off recording now
      // instead of waiting for the next WHIP publish. Silent on NO_PRODUCERS (the
      // stream may be live on a different pod, which will pick up the config via Redis).
      //
      // A start refused because the coordination lock's Redis is down
      // (LOCK_UNAVAILABLE) is reported to the caller: 503 + Retry-After, the
      // config itself is saved. The start's outcome is awaited for at most
      // RECORDING_CONFIG_START_WAIT_MS; a start still running after that
      // (ffmpeg spawning) is left to finish and the update answers 200.
      if (enabled && recordingManager) {
        const start = recordingManager.startRecording(arn).then(() => null, (err) => err);
        const startErr = await Promise.race([
          start,
          new Promise((resolve) => {
            const t = setTimeout(() => resolve(null), RECORDING_CONFIG_START_WAIT_MS);
            if (typeof t.unref === 'function') t.unref();
          }),
        ]);
        // A start that fails after the wait is still logged.
        start.then((err) => {
          if (!err || err === startErr) return;
          const expected = err.code === 'NO_PRODUCERS' || err.code === 'AWAITING_PARTICIPANTS'
            || err.code === 'LOCK_UNAVAILABLE';
          if (!expected) log.error({ err: err.message }, 'recording config-triggered start failed');
        });
        if (startErr) {
          if (startErr.code === 'LOCK_UNAVAILABLE') {
            res.setHeader('Retry-After', '5');
            return res.status(503).json({
              error: 'recording not started: the coordination lock is unavailable; retry',
              code: 'LOCK_UNAVAILABLE',
              configSaved: true,
            });
          }
          const expected = startErr.code === 'NO_PRODUCERS' || startErr.code === 'AWAITING_PARTICIPANTS';
          if (!expected) log.error({ err: startErr.message }, 'recording config-triggered start failed');
        }
      } else if (!enabled && recordingManager) {
        recordingManager.stopRecording(arn).catch(() => {});
      }
      res.json(withoutSecrets(updated));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // PUT /:arn/webhook  Bearer streamKey or admin token, body { url }
  r.put('/:arn/webhook', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
      const url = req.body && req.body.url;
      const fieldError = await channelFieldErrors.webhookUrl(url);
      if (fieldError) return res.status(400).json({ error: fieldError });
      const updated = await channelStore.setWebhookUrl(arn, url);
      if (!updated) return res.status(404).json({ error: 'not found' });
      if (deps.webhookDispatcher) {
        deps.webhookDispatcher.emit(arn, 'channel.updated', { field: 'webhookUrl' }).catch(() => {});
      }
      res.json(withoutSecrets(updated));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // GET / — channel list (enumeration).
  // Auth: adminAuth — any unauthenticated caller could enumerate all active
  // channels including ARNs, stream keys, webhook URLs, and recording config.
  // WSG gatewayApi.ts currently calls this browser-direct; until that path
  // routes through platform-api (or presents an ADMIN_TOKEN), it will receive
  // 401.  See WSG-INTEGRATION-SCOPE-2026-06-13.md §3b + §5 Q1.
  //
  // Paginated with maxResults / nextToken (./pagination.js); without either,
  // the bare array as before, capped at pagination.UNPAGINATED_LIMIT.
  // Order and consistency: ChannelStore.listPage.
  r.get('/', adminAuth, async (req, res) => {
    try {
      const page = pagination.parsePageRequest(req.query, 'channels', {
        validatePosition: (p) => Number.isInteger(p.b) && p.b >= 0 && typeof p.a === 'string',
      });
      if (!page.ok) return res.status(400).json({ error: page.error });
      const { items, next } = await channelStore.listPage({ maxResults: page.maxResults, after: page.position });
      pagination.sendPage(res, 'channels', page, items.map(withoutSecrets), next);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // PATCH /:arn — update several mutable channel fields at once.
  //
  // Body: any of { name, type, authorized, tags, webhookUrl, thumbnailConfig }.
  // Each is validated by the same rule as its piecemeal route (PUT /type,
  // /authorized, /webhook, /thumbnail-config); `tags` replaces the whole map
  // ({} clears it). Every field is checked before anything is written, and
  // the write is one HSET. Unknown fields and recordingConfiguration (whose
  // PUT starts and stops recordings) are refused with 400.
  //
  // Auth: the channel's stream key, the admin token, or the ops token —
  // the piecemeal routes' credentials plus the channel-create credential.
  // Answered by the owner pod (OWNED_METHOD_PATTERNS) so disabling
  // thumbnails stops the pipeline where it runs.
  const PATCHABLE_CHANNEL_FIELDS = ['name', 'type', 'authorized', 'tags', 'webhookUrl', 'thumbnailConfig', 'playbackRestrictionPolicy'];
  r.patch('/:arn', channelCreateRateLimit, express.json({ limit: '16kb' }), async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const operator = presentsAdminToken(req) || opsAuth.isOpsAuthorized(req);
      if (!operator && !(await resolveChannelAuth(channelStore, arn, req.headers.authorization))) {
        return res.status(403).json({ error: 'invalid credentials' });
      }
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return res.status(400).json({ error: 'body must be a JSON object' });
      }
      const keys = Object.keys(body);
      const unknown = keys.filter((k) => !PATCHABLE_CHANNEL_FIELDS.includes(k));
      if (unknown.length) {
        return res.status(400).json({
          error: `not updatable here: ${unknown.join(', ')} (updatable: ${PATCHABLE_CHANNEL_FIELDS.join(', ')})`,
        });
      }
      if (keys.length === 0) return res.status(400).json({ error: 'no fields to update' });
      for (const k of keys) {
        const fieldError = await channelFieldErrors[k](body[k]);
        if (fieldError) return res.status(400).json({ error: `${k}: ${fieldError}` });
      }
      const fields = { ...body };
      if (fields.thumbnailConfig) fields.thumbnailConfig = normalizeThumbnailConfig(fields.thumbnailConfig);
      const updated = await channelStore.update(arn, fields);
      if (!updated) return res.status(404).json({ error: 'not found' });
      if (fields.thumbnailConfig && !fields.thumbnailConfig.enabled && thumbnailManager) {
        thumbnailManager.stop(arn).catch(() => {});
      }
      if (deps.webhookDispatcher) {
        for (const field of keys) {
          deps.webhookDispatcher.emit(arn, 'channel.updated', { field }).catch(() => {});
        }
      }
      // Same projection as GET /:arn for these credentials: the admin token
      // sees everything but storage secrets; the stream key and ops token
      // never get the stream key back.
      res.json(presentsAdminToken(req) ? withoutSecrets(updated) : withoutSecrets(withoutStreamKey(updated)));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.get('/:arn', readAuth, async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const stored = await channelStore.get(arn);
      if (!stored) return res.status(404).json({ error: 'not found' });
      // The stream key mints publisher tokens (POST /:arn/participant-tokens accepts it as a
      // bearer), so this read never returns it to a participant; only the admin token sees it.
      // The configuration (webhook target, recording destination) is the
      // owner's; anyone else gets the viewer projection. Storage credentials
      // go to nobody.
      let ch;
      if (presentsAdminToken(req)) ch = withoutSecrets(stored);
      else if (req.authMode === 'streamKey') ch = withoutSecrets(withoutStreamKey(stored));
      else ch = viewerChannelView(stored);

      // Add concurrent_viewers if viewerTracker is available (hub#800)
      if (deps.viewerTracker) {
        ch.concurrent_viewers = await deps.viewerTracker.getViewerCount(arn);
      }
      // Cluster-wide count (src/services/viewerCounts.js): viewerCount and
      // viewerCountByTransport.
      Object.assign(ch, await viewerCountFields(deps, arn));

      res.json(ch);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // GET /:arn/viewers — get concurrent viewer count (hub#800)
  r.get('/:arn/viewers', readAuth, async (req, res) => {
    try {
      if (!deps.viewerTracker) {
        return res.status(503).json({ error: 'Viewer tracker not available' });
      }
      const arn = decodeURIComponent(req.params.arn);
      // A channel nobody has heard of has no audience to report. Answering
      // 200 {concurrent_viewers: 0} for an unknown arn is a measured-looking
      // zero for something that was never measured — verified: a request for
      // "nonexistent-arn" returned a confident empty house.
      const channel = await deps.channelStore.get(arn);
      if (!channel) return res.status(404).json({ error: 'Channel not found' });
      const count = await deps.viewerTracker.getViewerCount(arn);
      // null is "could not measure", which is the same condition as the
      // tracker being absent above — and consumers already map a non-ok
      // response to an unknown count rather than to zero.
      if (count === null) {
        return res.status(503).json({ error: 'Viewer count unavailable' });
      }
      // `by_transport` is additive: the only consumer today
      // (realtime-modules' useLVSViewerCount) reads `concurrent_viewers` and
      // maps anything else to null, so nobody asks for the split yet — but a
      // surface running mode="realtime" needs to be able to tell "nobody is
      // watching" from "nobody is watching THIS WAY", and the union alone
      // cannot say which. Omitted rather than zero-filled when the breakdown
      // itself can't be read: same rule as the count above.
      const body = { concurrent_viewers: count };
      if (typeof deps.viewerTracker.getViewerCountsByKind === 'function') {
        const byKind = await deps.viewerTracker.getViewerCountsByKind(arn);
        if (byKind) body.by_transport = { whep: byKind.whep, hls: byKind.hls };
      }
      res.json(body);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // DELETE /:arn — cascade-delete a channel. Stops any in-flight recording,
  // closes producers/consumers/transports, releases the ChannelRouter lease,
  // purges recording metadata + on-disk recording files for this channel,
  // and finally removes the channelStore entry; `channel.deleted` fires
  // once the row is gone. On a multi-pod cluster the request is answered by
  // the channel's owner pod (OWNED_METHOD_PATTERNS above).
  //
  // Designed so the operator never has to chase down stranded Redis keys or
  // pod-local files when nuking a room — the demo's "delete this room and
  // all of its history" button maps cleanly to this one endpoint.
  r.delete('/:arn', channelDeleteRateLimit, opsOrAdmin, async (req, res) => {
    if (!req.log) req.log = log;
    try {
      const arn = decodeURIComponent(req.params.arn);

      // 0. Nothing is torn down or removed for a channel that does not exist.
      if (!(await channelStore.get(arn))) return res.status(404).json({ error: 'not found' });

      // Stop the recording, delete taps, close transports, tear down the
      // room, release ownership, remove the channel's recordings and chat
      // state, then the row (./teardown.js; shared with session end, which
      // keeps recordings). Runs on the owner pod: OWNED_METHOD_PATTERNS
      // routes a DELETE to it; a channel nobody owns is torn down here.
      const { deleted } = await teardownChannel(deps, arn, { removeRecordings: true, log: req.log });
      if (!deleted) return res.status(404).json({ error: 'not found' });
      if (deps.webhookDispatcher) {
        deps.webhookDispatcher.emit(arn, 'channel.deleted', {}).catch(() => {});
      }
      req.log.info({ arn }, 'channel deleted (cascade)');
      res.status(204).end();
    } catch (e) {
      if (req.log) req.log.error({ err: e.message }, 'channel delete cascade failed');
      res.status(500).json({ error: e.message });
    }
  });

  r.post('/:arn/participant-tokens', participantTokenRateLimit, express.json({ limit: '4kb' }), participantTokensHandler(deps));

  // Playback tokens for authorized channels (hub#790)
  r.post('/:arn/viewer-sessions/revoke', ...require('./viewerSessions')(deps));
  r.post('/:arn/playback-tokens', playbackTokenRateLimit, express.json({ limit: '4kb' }), playbackTokensHandler(deps));

  // PUT /:arn/authorized   Bearer streamKey or admin token, body { authorized: true|false }
  r.put('/:arn/authorized', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) {
        return res.status(401).json({ error: 'missing bearer token' });
      }
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
      const { authorized } = req.body || {};
      const fieldError = channelFieldErrors.authorized(authorized);
      if (fieldError) return res.status(400).json({ error: fieldError });
      const updated = await channelStore.setAuthorized(arn, authorized);
      if (!updated) return res.status(404).json({ error: 'not found' });
      res.json(withoutSecrets(updated));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // PUT /:arn/type   Bearer streamKey or admin token, body { type: 'STANDARD' | 'PRIVATE' }
  r.put('/:arn/type', express.json({ limit: '4kb' }), async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) {
        return res.status(401).json({ error: 'missing bearer token' });
      }
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
      const { type } = req.body || {};
      const fieldError = channelFieldErrors.type(type);
      if (fieldError) return res.status(400).json({ error: fieldError });
      const updated = await channelStore.setType(arn, type);
      if (!updated) return res.status(404).json({ error: 'not found' });
      res.json(withoutSecrets(updated));
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  });

  // Returns the new stream key, so only its current holder or an operator.
  // publisherAuth also admits a participant JWT with role=publisher (a guest
  // co-host); that credential must not be able to take over the channel.
  r.post('/:arn/keys/rotate', keyRotateRateLimit, publisherAuth, express.json({ limit: '4kb' }), async (req, res) => {
    try {
      if (req.authMode !== 'streamKey' && req.authMode !== 'admin') {
        return res.status(403).json({ error: 'stream key or admin token required' });
      }
      const ch = await channelStore.rotateKey(decodeURIComponent(req.params.arn));
      if (!ch) return res.status(404).json({ error: 'not found' });
      res.json(withoutSecrets(ch));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Tap API (Phase F3) — fan-out producers to RTP / webhook-PCM / WHIP sinks.
  // POST /:arn/taps   Bearer streamKey or admin token, body { destination, kinds?, transcode? }
  r.post('/:arn/taps', tapCreateRateLimit, express.json({ limit: '8kb' }), async (req, res) => {
    try {
      if (!tapManager) return res.status(503).json({ error: 'tap manager not available' });
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
      const { destination, kinds, transcode } = req.body || {};
      if (!destination || !destination.type) return res.status(400).json({ error: 'destination.type required' });
      const destError = await tapDestinationError(destination, { operator: isAdminBearer(req.headers.authorization) });
      if (destError) return res.status(400).json({ error: destError });
      try {
        // Record who made it: DELETE lets a stream key remove only the
        // taps a stream key made, never an operator's (captions, assistant).
        const createdBy = isAdminBearer(req.headers.authorization) ? 'operator' : 'channel';
        const tap = await tapManager.createTap({ arn, kinds, destination, transcode, createdBy });
        res.status(201).json(tap);
      } catch (err) {
        if (err && err.code === 'NO_PRODUCERS') return res.status(409).json({ error: err.message });
        throw err;
      }
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // GET /:arn/taps — list taps for this channel (in-process view). Operator
  // only: a destination is a sink address that can carry a secret in its
  // path (the agent portal's meeting assistant puts a per-call token there),
  // and taps are created by operators as well as by the channel's owner, so
  // a stream key or publisher JWT (which a guest publisher holds) must not
  // read them. Fails closed: ADMIN_TOKEN unset answers 500, no bearer 401,
  // any other bearer 403. Every caller in the stack (platform-api captions,
  // the agent portal, this repo's dashboard) presents the admin token.
  function tapListAuth(req, res, next) {
    if (!process.env.ADMIN_TOKEN) return res.status(500).json({ error: 'server misconfigured: ADMIN_TOKEN unset' });
    if (!/^Bearer\s+\S/i.test(req.headers.authorization || '')) return res.status(401).json({ error: 'missing bearer token' });
    if (!presentsAdminToken(req)) return res.status(403).json({ error: 'admin token required to list taps' });
    return next();
  }
  r.get('/:arn/taps', tapListAuth, async (req, res) => {
    try {
      if (!tapManager) return res.json([]);
      const arn = decodeURIComponent(req.params.arn);
      res.json(tapManager.listTaps(arn));
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // DELETE /:arn/taps/:id — the admin token deletes any tap; the channel's
  // stream key deletes only a tap a stream key created (createdBy
  // 'channel'). An operator's tap (platform-api live captions, the agent
  // portal's meeting assistant sink) needs the admin token, so a stream-key
  // holder cannot switch it off. A publisher JWT (guest publishers hold one)
  // is not a tap credential at all. Fails closed: no bearer 401, ADMIN_TOKEN
  // unset 500 for an operator tap, any other credential 403.
  r.delete('/:arn/taps/:id', async (req, res) => {
    try {
      if (!tapManager) return res.status(503).json({ error: 'tap manager not available' });
      const arn = decodeURIComponent(req.params.arn);
      if (!(req.headers.authorization || '').match(/^Bearer\s+/)) return res.status(401).json({ error: 'missing bearer token' });
      const ch = await resolveChannelAuth(channelStore, arn, req.headers.authorization);
      if (!ch) return res.status(403).json({ error: 'invalid credentials' });
      // POST /taps and listTaps() identify a tap by `tapId`.
      const tap = (tapManager.listTaps(arn) || []).find((t) => t && t.tapId === req.params.id);
      if (!tap) return res.status(404).json({ error: 'not found' });
      if (tap.createdBy !== 'channel' && !isAdminBearer(req.headers.authorization)) {
        if (!process.env.ADMIN_TOKEN) return res.status(500).json({ error: 'server misconfigured: ADMIN_TOKEN unset' });
        return res.status(403).json({ error: 'admin token required to delete an operator tap' });
      }
      const ok = await tapManager.deleteTap(req.params.id);
      if (!ok) return res.status(404).json({ error: 'not found' });
      res.status(204).end();
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Clips API (hub#791) — trim segments from live or recorded streams
  // Clip list pagination. listClips (./clips.js) answers with the full
  // array, newest first; this wraps its res.json to cut one page from it.
  // Walk order is newest first by (createdAt, clipId), both fixed for a
  // clip, and the cursor is the last pair returned: every clip present for
  // the whole walk is returned once, a clip deleted meanwhile is skipped,
  // and clips created during the walk are newer than the cursor and so are
  // not part of it (start a new walk to see them).
  function paginateClipList(req, res, next) {
    const page = pagination.parsePageRequest(req.query, 'clips', {
      validatePosition: (p) => typeof p.c === 'string' && typeof p.i === 'string',
    });
    if (!page.ok) return res.status(400).json({ error: page.error });
    const json = res.json.bind(res);
    res.json = (body) => {
      res.json = json;
      if (!Array.isArray(body) || res.statusCode >= 300) return json(body);
      const key = (c) => [String(c.createdAt || ''), String(c.clipId || '')];
      const desc = (x, y) => (x[0] !== y[0] ? (x[0] < y[0] ? 1 : -1) : x[1] < y[1] ? 1 : x[1] > y[1] ? -1 : 0);
      const sorted = body.slice().sort((a, b) => desc(key(a), key(b)));
      const after = page.position ? [page.position.c, page.position.i] : null;
      const { items, lastKey, more } = pagination.pageSortedByKey(sorted, key, desc, after, page.maxResults);
      return pagination.sendPage(res, 'clips', page, items, more && lastKey ? { c: lastKey[0], i: lastKey[1] } : null);
    };
    return next();
  }
  r.post('/:arn/clips', clipCreateRateLimit, publisherAuth, express.json({ limit: '4kb' }), createClip(deps));
  r.get('/:arn/clips', readAuth, paginateClipList, listClips(deps));
  r.get('/:arn/clips/:clipId', readAuth, getClip(deps));
  r.get('/:arn/clips/:clipId/download', mediaReadAuth, downloadClip(deps));
  r.delete('/:arn/clips/:clipId', publisherAuth, deleteClip(deps));

  // Chat bans API (hub#799) — ban/unban users, list bans
  const { banUser, unbanUser, listBans } = require('./chatBans');
  r.post('/:arn/chat/ban', chatBanRateLimit, publisherAuth, express.json({ limit: '4kb' }), banUser(deps));
  r.delete('/:arn/chat/ban/:userId', chatBanRateLimit, publisherAuth, unbanUser(deps));
  r.get('/:arn/chat/bans', readAuth, listBans(deps));

  // Chat slow mode. Setting it is room configuration (IVS UpdateRoom), a
  // control-plane call: stream key or admin only, so the guest-publisher JWT
  // that publisherAuth admits (and that may ban) cannot change it. Shares
  // the chat.ban budget; reading it takes any credential, like the ban list.
  const slowMode = require('./chatSlowMode');
  r.put('/:arn/chat/slow-mode', chatBanRateLimit, publisherAuth, slowMode.channelOwnerOnly,
    express.json({ limit: '1kb' }), slowMode.setSlowMode(deps));
  r.delete('/:arn/chat/slow-mode', chatBanRateLimit, publisherAuth, slowMode.channelOwnerOnly,
    slowMode.clearSlowMode(deps));
  r.get('/:arn/chat/slow-mode', readAuth, slowMode.getSlowMode(deps));

  // Chat moderation control plane (IVS Chat DeleteMessage / DisconnectUser /
  // messageReviewHandler, plus the moderation log) and the pinned message.
  // Auth lives in ./chatModeration.js: requireChannelOwner takes the admin
  // token, service token or this channel's stream key; requireChatModerator
  // also admits a moderator chat token. Writes share the chat.ban budget.
  // These act through Redis and the chat bus, so any pod can serve them —
  // they are deliberately NOT owner-routed.
  const chatModeration = require('./chatModeration');
  const chatPins = require('./chatPins');
  r.delete('/:arn/chat/messages/:messageId', chatBanRateLimit, chatModeration.requireChannelOwner(deps),
    express.json({ limit: '2kb' }), chatModeration.deleteMessage(deps));
  r.post('/:arn/chat/users/:userId/disconnect', chatBanRateLimit, chatModeration.requireChannelOwner(deps),
    express.json({ limit: '2kb' }), chatModeration.disconnectUser(deps));
  r.put('/:arn/chat/message-review-handler', chatBanRateLimit, chatModeration.requireChannelOwner(deps),
    express.json({ limit: '4kb' }), chatModeration.setReviewHandler(deps));
  r.delete('/:arn/chat/message-review-handler', chatBanRateLimit, chatModeration.requireChannelOwner(deps),
    chatModeration.clearReviewHandler(deps));
  r.get('/:arn/chat/message-review-handler', chatModeration.requireChannelOwner(deps),
    chatModeration.getReviewHandler(deps));
  r.get('/:arn/chat/moderation-log', chatModeration.requireChannelOwner(deps),
    chatModeration.getModerationLog(deps));
  r.put('/:arn/chat/pin', chatBanRateLimit, chatModeration.requireChatModerator(deps),
    express.json({ limit: '1kb' }), chatPins.pinMessage(deps));
  r.delete('/:arn/chat/pin', chatBanRateLimit, chatModeration.requireChatModerator(deps),
    chatPins.unpinMessage(deps));
  r.get('/:arn/chat/pin', readAuth, chatPins.getPinnedMessage(deps));

  // IVS SendEvent parity (G6 — Wave 7 Stream 4.2).
  // Publishes a typed `chat:event` frame to all stage-WS subscribers for the
  // channel. Admin token or channel-scoped JWT required.
  // Unblocks 33 VNL callsites for moderation/lobby/promo events — see
  // .agent/WAVE-7-AUDIT-CONSUMER.md G6.
  r.post('/:arn/chat/events', chatEventRateLimit, express.json({ limit: '4kb' }), postChatEvent(deps));

  // Stream session history (IVS ListStreamSessions / GetStreamSession):
  // owner-level reads — the stream key or the admin token, not participant
  // or playback tokens. History is read from Redis on any pod; a live
  // session's read is relayed to the owner inside the handler
  // (./streamSessions.js), so these are not in OWNED_PATTERNS.
  r.get('/:arn/stream-sessions', publisherAuth, slowMode.channelOwnerOnly, listStreamSessions(deps));
  r.get('/:arn/stream-sessions/:streamId', publisherAuth, slowMode.channelOwnerOnly, getStreamSession(deps));

  // Participants (IVS ListParticipants / GetParticipant) and publish
  // control (revoke publishing without a kick; grant / promote). Stored in
  // Redis by the pod holding each connection and announced to every pod, so
  // any pod answers; not in OWNED_PATTERNS. Auth (./participants.js): admin,
  // service token or stream key; a participant token of this channel reads
  // the reduced view and may not revoke or grant.
  r.get('/:arn/participants', participantReadRateLimit,
    participantRoutes.authorize(deps, { read: true }), participantRoutes.listParticipants(deps));
  r.get('/:arn/participants/:participantId', participantReadRateLimit,
    participantRoutes.authorize(deps, { read: true }), participantRoutes.getParticipant(deps));
  r.post('/:arn/participants/:participantId/revoke-publish', participantControlRateLimit,
    participantRoutes.authorize(deps), express.json({ limit: '2kb' }), participantRoutes.revokePublish(deps));
  r.post('/:arn/participants/:participantId/grant-publish', participantControlRateLimit,
    participantRoutes.authorize(deps), express.json({ limit: '2kb' }), participantRoutes.grantPublish(deps));

  // Producers list API (hub#1063) — enumerate active producers for multi-stream WHEP
  const producersModule = require('./producers');
  r.get('/:arn/producers', readAuth, producersModule(deps));
  // v3.1 — readiness signal. Hangout join flow gates the Join button on
  // this so users don't drop into a half-ready room (publishers present
  // but DTLS not done → WHEPs 425 → tiles flicker). See producers.js
  // buildReadiness for the state machine (empty / pending / ready).
  //
  // Auth: adminAuth — exposes per-participant DTLS state and producer
  // topology (participantIds, kinds, dtlsState). WSG gatewayApi.ts
  // currently calls this browser-direct (AUDIT-CROSS-REPO-2026-06-13 §3b);
  // it will receive 401 until that path routes through platform-api or
  // presents an ADMIN_TOKEN.  See WSG-INTEGRATION-SCOPE-2026-06-13.md §5 Q1.
  r.get('/:arn/ready', adminAuth, producersModule.readinessHandler(deps));

  return r;
};

// Exported for integration tests that exercise the WHIP handler without
// constructing the full express router (auth + rate-limit + quota stack).
module.exports.makeWhipHandler = makeWhipHandler;
module.exports.shouldReleaseArnOnDelete = shouldReleaseArnOnDelete;
module.exports.isSinglePublisherChannel = isSinglePublisherChannel;
module.exports.STREAM_KEY_PUBLISHER_ID = STREAM_KEY_PUBLISHER_ID;
