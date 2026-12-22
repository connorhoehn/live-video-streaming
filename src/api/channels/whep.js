const log = require('../../log').child({ subsystem: 'api-channels' });
// Wave 8.9 — OTLP tracing scaffold.
const tracing = require('../../observability/tracing');
// POST /api/channels/:arn/whep   Content-Type: application/sdp
// Body = SDP offer (recvonly). Returns 201 with SDP answer body and Location header.
// V1: consumes the first available producer of each kind in the channel.
// Multi-stream consumption = open multiple WHEP sessions (one per producer).

const crypto = require('crypto');
const { parseOffer, buildAnswer } = require('../../whip/sdpUtils');
const lifecycle = require('../../cluster/lifecycle');
const { proxySignalingRequest } = require('../../services/signaling-proxy');
const flags = require('../../config/flags');
const clusterMetrics = require('../../observability/cluster-metrics');
const metrics = require('../../observability/metrics');
const { computeFanoutSnapshot, computePipeOrphanTargets } = require('../../observability/fanoutSnapshot');
const {
  tryClaimIdempotency,
  completeIdempotency,
  releaseIdempotency,
  writeReplay,
  hashBody,
  DEFAULT_TTL_MS: IDEMPOTENCY_TTL_MS,
} = require('../../middleware/idempotency');
const pickoff = require('./pickoff');
const interPodHop = require('../../cluster/interPodHop');
const { playbackViewerOf } = require('../../services/viewerRevocations');

/**
 * Find a producer of `kind` for the channel, optionally restricted to a
 * specific publisher's `participantId`.
 *
 * Without participantId: returns the newest matching producer (the most
 *   recent publisher session) — right for single-publisher channels, where an
 *   older session is a dead one, and ambiguous for IVS Stages multi-publisher
 *   scenarios, which name the publisher.
 *
 * With participantId: returns only that participant's producer. This is what
 *   IVS Stages auto-subscribe flows need — Stage SDK shim consumers WHEP
 *   one specific publisher at a time, not "anyone in the channel". Without
 *   this filter, WHEP could return the requester's OWN producer (causing
 *   mediasoup's canConsume() to refuse and the m-line to drop, eventually
 *   resulting in a 409 if every m-line drops).
 *
 * DTLS state: accepts both 'connected' AND 'connecting'. Mediasoup's
 *   consume() internally waits for DTLS to complete before forwarding RTP,
 *   so admitting a producer mid-handshake is safe. Skipping 'connecting'
 *   producers caused a race window where a freshly-WHIP'd producer was
 *   invisible to immediate WHEPs (Stage SDK shim auto-subscribe race).
 */
// Returns { producerId, participantId } so the WHEP answer can stamp
// the msid line — without participantId the subscriber's MediaStream
// id defaults to "default" and per-publisher tile routing breaks.
// Kept the original signature for back-compat (callers can destructure).
//
// `opts.exclude` skips producers belonging to the given participantId —
// callers pass their own pid so a multi-publisher channel doesn't
// hand the requester their own tracks back (which the client would
// drop and the WHEP would effectively return zero remote producers).
// True when `pid` is the same participant as `exclude`, OR a sub-pid (e.g. a
// screen-share track published as `${base}:screen`). Without the prefix check,
// a WHEP from `hank` with excludeParticipantId=hank would still be handed
// back the requester's own `hank:screen` producer — exactly the self-tracks
// foot-gun the exclude param exists to prevent.
/**
 * Compute the sustained-PLI interval for a WHEP transport, scaled down
 * by the number of video consumers it carries.
 *
 * Live-stream (one publisher → many subscribers) puts ONE video consumer
 * on each WHEP transport → returns `baseIntervalMs` (default 2000ms),
 * so PLI cadence is unchanged for 1:N broadcast.
 *
 * Hangout (N publishers ↔ N subscribers) puts (N-1) video consumers on
 * each WHEP transport. Without scaling, the in-channel PLI rate goes
 * O(N²) — at N=5 that's 4 transports × 4 consumers × 0.5/s = 8 PLI/s
 * per arn. Mediasoup's encoder PLI-throttle is ~1 keyframe/s anyway,
 * so the extra PLIs are wasted RTCP packets + forced bitrate spikes
 * with no recovery benefit. Linear backoff with consumer count keeps
 * the per-transport PLI rate bounded.
 *
 * Schedule:
 *   videoConsumers ≤ 1  → baseIntervalMs (2000ms default)
 *   videoConsumers   2  → baseIntervalMs + 1000ms (3000ms)
 *   videoConsumers   4  → baseIntervalMs + 3000ms (5000ms)   [N=5 hangout]
 *   videoConsumers   8  → baseIntervalMs + 7000ms (9000ms)
 *
 * Exported on `module.exports.computeSustainedPliInterval` for unit
 * tests; consumers should not import this from outside the WHEP path.
 */
/**
 * Wave 6 Stream C Wall 1b — parse a WHEP `Prefer-Layer` header.
 *
 * Accepts: `Prefer-Layer: spatial=<int>[,temporal=<int>]`. Both `spatial`
 * and `temporal` are optional individually; either or both may be present.
 * Whitespace tolerated. Order is not enforced.
 *
 * Returns:
 *   - `null` if the header is absent, empty, or fully malformed.
 *   - `{ spatialLayer?, temporalLayer? }` with the parsed integer fields
 *     (`undefined` for whichever wasn't present / wasn't a valid int).
 *
 * Layer integers are clamped to [0, 31]. mediasoup's setPreferredLayers
 * will reject negatives or non-integers anyway, but we filter early so a
 * `spatial=foo` field doesn't poison the rest of the parse.
 *
 * Exported on `module.exports.parsePreferLayer` for unit tests.
 */
function parsePreferLayer(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const raw = headerValue.trim();
  if (!raw) return null;
  const out = {};
  for (const part of raw.split(',')) {
    const kv = part.trim();
    if (!kv) continue;
    const eq = kv.indexOf('=');
    if (eq <= 0) continue;
    const key = kv.slice(0, eq).trim().toLowerCase();
    const val = kv.slice(eq + 1).trim();
    if (key !== 'spatial' && key !== 'temporal') continue;
    if (val === '') continue;
    // Strict integer match — rejects "foo", "1.5", "1px", "" etc.
    if (!/^\d+$/.test(val)) continue;
    const n = Number(val);
    if (!Number.isInteger(n) || n < 0 || n > 31) continue;
    if (key === 'spatial') out.spatialLayer = n;
    else out.temporalLayer = n;
  }
  if (Object.keys(out).length === 0) return null;
  return out;
}

function computeSustainedPliInterval(baseIntervalMs, videoConsumerCount) {
  if (!Number.isFinite(baseIntervalMs) || baseIntervalMs <= 0) baseIntervalMs = 2000;
  if (!Number.isFinite(videoConsumerCount) || videoConsumerCount < 1) return baseIntervalMs;
  if (videoConsumerCount <= 1) return baseIntervalMs;
  return baseIntervalMs + (videoConsumerCount - 1) * 1000;
}

function _matchesExcluded(pid, exclude) {
  if (!exclude) return false;
  if (pid === exclude) return true;
  if (typeof pid === 'string' && pid.startsWith(exclude + ':')) return true;
  return false;
}

// True when meshPipeManager carries at least one piped producer for `arn`.
// Used by the WHEP ownership gate: if we're NOT the owner but ARE part of
// the mesh fan-out for the channel, serving locally is correct and
// strictly cheaper than proxying. The pipe was set up by the publishing
// pod via MeshPipeManager.fanOutProducer; until the pipe drops there is
// at least one producer here we can consume from.
function _hasMeshPipedProducerForArn(deps, arn) {
  if (!deps || !deps.meshPipeManager) return false;
  // Fast path: O(1) on the secondary arn index added in Wave 6 Stream A6.
  if (typeof deps.meshPipeManager.hasPipedProducerForArn === 'function') {
    return deps.meshPipeManager.hasPipedProducerForArn(arn);
  }
  // Back-compat fallback: older test mocks without the index expose only
  // the raw pipedProducers Map. O(N) scan over all piped producers.
  if (!deps.meshPipeManager.pipedProducers) return false;
  for (const info of deps.meshPipeManager.pipedProducers.values()) {
    if (info && info.roomId === arn) return true;
  }
  return false;
}

/**
 * Find a producer matching kind + optional participantId filter. Returns:
 *   - `{ producerId, participantId }` when a ready producer is found
 *   - `null` with diagnostics on the second return (so the caller can
 *     distinguish "channel empty" / "filtered out" / "not ready yet")
 *
 * Diagnostics shape:
 *   { foundButNotReady: bool,  // a producer exists for the target kind
 *                              // but its transport isn't DTLS-ready
 *     dtlsStatesSeen: string[],// the actual dtlsState values we walked past
 *     filteredByExclude: bool, // we skipped at least one by exclude
 *     filteredByTarget: bool   // targetParticipantId was set, did NOT match
 *   }
 *
 * Callers should use the foundButNotReady flag to emit 425 "Too Early"
 * (the target's PeerConnection hasn't completed handshake) vs 409 "no
 * producers" (the channel really is empty for this filter).
 */

/**
 * Adapt the router's RtpCapabilities to the SUBSCRIBER's offer (2026-08-21).
 *
 * mediasoup stamps outgoing RTP with the header-extension IDs and payload
 * types from the RtpCapabilities passed to consume(). Passing the raw router
 * caps meant consumers emitted mediasoup's canonical IDs (mid=1, twcc=5, …)
 * and RTX PT 100, while the answer SDP echoed the BROWSER's offer IDs
 * (mid=4, twcc=3, …, rtx=97) as RFC 8285/3264 require. On audio+video
 * BUNDLE subscriptions Chrome maps ext id 1 to ssrc-audio-level, so every
 * video packet carrying mediasoup's mid@1 was misparsed and dropped — the
 * "remote tile shows one frame then freezes / stays black" hangout bug.
 * Video-only subscriptions survived by SSRC-demux fallback, which is why
 * the ops-UI watch page worked while in-app calls froze.
 *
 * Remap each header extension and codec PT to the offer's negotiated values
 * (per kind); drop extensions the offer didn't include so mediasoup never
 * emits an ID Chrome would misread.
 */
function adaptRtpCapabilitiesToOffer(routerCaps, parsedMedia) {
  const extIdByKindUri = { audio: new Map(), video: new Map() };
  const ptByKindMime = { audio: new Map(), video: new Map() };
  for (const m of parsedMedia || []) {
    if (m.type !== 'audio' && m.type !== 'video') continue;
    for (const e of m.ext || []) {
      if (!extIdByKindUri[m.type].has(e.uri)) extIdByKindUri[m.type].set(e.uri, e.value);
    }
    for (const r of m.rtp || []) {
      const mime = (m.type + '/' + r.codec).toLowerCase();
      if (!ptByKindMime[m.type].has(mime)) ptByKindMime[m.type].set(mime, r.payload);
    }
  }
  const headerExtensions = [];
  for (const he of routerCaps.headerExtensions || []) {
    // NEVER negotiate the sdes:mid extension on WHEP consumers
    // (2026-08-22). mediasoup stamps the RTP MID ext with the
    // CONSUMER's own mid (per-transport counter starting at 0), while
    // the answer SDP must echo the OFFER's a=mid values. Whenever those
    // diverge — a screen-only WHEP is video mid=1 after the rejected
    // audio line, but its single consumer sends MID '0' — Chrome's
    // MID-first demux silently drops every packet and the track sits
    // W3C-muted at videoWidth 0 forever, RTP flowing the whole time.
    // Camera WHEPs only ever worked because their consumer mids (0,1)
    // happened to line up with the offer's. Dropping the ext forces
    // SSRC demux, which the answer stamps correctly for every m-line.
    if (he.uri === 'urn:ietf:params:rtp-hdrext:sdes:mid') continue;
    const ids = extIdByKindUri[he.kind];
    const id = ids && ids.get(he.uri);
    if (id != null) headerExtensions.push({ ...he, preferredId: id });
  }
  const codecs = (routerCaps.codecs || []).map((c) => {
    const pts = ptByKindMime[c.kind];
    const pt = pts && pts.get(String(c.mimeType).toLowerCase());
    return pt != null ? { ...c, preferredPayloadType: pt } : c;
  });
  return { ...routerCaps, codecs, headerExtensions };
}

// When a producer's publisher session started: the creation time of its
// WebRTC transport (one transport per WHIP), else when the producer was
// registered in the room. 0 when neither is known.
function _sessionStartMs(tInfo, roomProducer) {
  const at = tInfo && tInfo.createdAt;
  if (at instanceof Date) return at.getTime();
  if (typeof at === 'number') return at;
  const ts = roomProducer && roomProducer.timestamp;
  if (ts instanceof Date) return ts.getTime();
  if (typeof ts === 'number') return ts;
  return 0;
}

/**
 * Every live, DTLS-usable local producer of `kind` for the channel that
 * passes the target / exclude filters, NEWEST publisher session first.
 * Each entry: { producerId, participantId, sessionId } where sessionId is the
 * publisher's transport id (null when unknown).
 *
 * Newest first because an encoder or browser that reconnects publishes a new
 * session while the old one can linger until ICE consent expires (or until
 * supersedePublisher.js retires it); the old one is the dead one.
 */
function _localProducerCandidates(deps, arn, kind, participantId, exclude, diag) {
  const room = deps.roomManager.getRoom(arn);
  if (!room) return [];
  const out = [];
  let seq = 0;
  for (const [pid, part] of room.participants) {
    if (participantId && pid !== participantId) {
      diag.filteredByTarget = true;
      continue;
    }
    if (_matchesExcluded(pid, exclude)) {
      diag.filteredByExclude = true;
      continue;
    }
    for (const p of part.producers.values()) {
      if (p.kind !== kind) continue;
      const live = deps.transportManager && deps.transportManager.getProducer(p.id);
      if (!live || live.closed) continue;
      // Skip producers whose transport hasn't started DTLS yet ('new').
      // Accept 'connecting' — mediasoup's consume() waits for DTLS to
      // complete before forwarding RTP, so we don't need to gate here.
      const tInfo = deps.transportManager.getTransportForProducer(p.id);
      const dtlsState = tInfo && tInfo.transport ? tInfo.transport.dtlsState : null;
      if (dtlsState) diag.dtlsStatesSeen.push(dtlsState);
      if (dtlsState && dtlsState !== 'connected' && dtlsState !== 'connecting') {
        // Producer present for the requested target+kind but its
        // PeerConnection is `new` (or `closed`/`failed`). The CALLER
        // should differentiate: if `participantId` was set and we saw
        // a `new` dtlsState here, this is a transient race not a
        // missing producer.
        diag.foundButNotReady = true;
        continue;
      }
      out.push({
        producerId: p.id,
        participantId: pid,
        sessionId: (tInfo && tInfo.transport && tInfo.transport.id) || null,
        _at: _sessionStartMs(tInfo, p),
        _seq: seq++,
      });
    }
  }
  // Newest session first; among equal start times, the later-registered one.
  out.sort((a, b) => (b._at - a._at) || (b._seq - a._seq));
  return out;
}

function findProducerOfKind(deps, arn, kind, participantId, opts) {
  const exclude = opts && opts.exclude;
  const preferSessionId = opts && opts.preferSessionId;
  const diag = {
    foundButNotReady: false,
    dtlsStatesSeen: [],
    filteredByExclude: false,
    filteredByTarget: false,
  };
  const candidates = _localProducerCandidates(deps, arn, kind, participantId, exclude, diag);
  if (candidates.length) {
    const pick = (preferSessionId && candidates.find((c) => c.sessionId === preferSessionId)) || candidates[0];
    return [{ producerId: pick.producerId, participantId: pick.participantId }, diag];
  }
  // Fallback: piped producers from other nodes (registered in meshPipeManager),
  // newest pipe first (pipes are registered in arrival order).
  // Fast path: O(per-arn pipes) via the Wave 6 Stream A6 secondary arn index.
  if (deps.meshPipeManager) {
    const mpm = deps.meshPipeManager;
    let newest = null;
    if (typeof mpm.pipedProducersForArn === 'function') {
      for (const { producerId: id, info } of mpm.pipedProducersForArn(arn)) {
        if (info.kind !== kind) continue;
        if (participantId && info.participantId !== participantId) continue;
        if (_matchesExcluded(info.participantId, exclude)) continue;
        newest = { producerId: id, participantId: info.participantId };
      }
    } else if (mpm.pipedProducers) {
      // Back-compat fallback for older test mocks.
      for (const [id, info] of mpm.pipedProducers) {
        if (info.roomId !== arn || info.kind !== kind) continue;
        if (participantId && info.participantId !== participantId) continue;
        if (_matchesExcluded(info.participantId, exclude)) continue;
        newest = { producerId: id, participantId: info.participantId };
      }
    }
    if (newest) return [newest, diag];
  }
  return [null, diag];
}

/**
 * The publisher session a WHEP should take all of its kinds from: the newest
 * local session that has a usable producer for EVERY kind in `kinds`, so a
 * viewer never gets audio from one session and video from another while a
 * consistent pair exists. Null when no single session covers every kind
 * (each kind then falls back to its own newest producer).
 */
function choosePublisherSession(deps, arn, kinds, participantId, opts) {
  const exclude = opts && opts.exclude;
  const wanted = [...new Set(kinds)].filter((k) => k === 'audio' || k === 'video');
  if (wanted.length === 0) return null;
  const scratch = { foundButNotReady: false, dtlsStatesSeen: [], filteredByExclude: false, filteredByTarget: false };
  const perKind = wanted.map((k) => _localProducerCandidates(deps, arn, k, participantId, exclude, scratch));
  // Sessions in newest-first order, as seen for the first kind.
  for (const c of perKind[0]) {
    if (!c.sessionId) continue;
    if (perKind.every((list) => list.some((o) => o.sessionId === c.sessionId))) return c.sessionId;
  }
  return null;
}

// Close the consumer transport of a WHEP that did not answer 201. Closing it
// fires the transport-manager's close observer (map entry + arn index) and,
// once wired, the handler's own observer (cleanupSession: consumers, viewer
// count, membership mark). cleanupSession is idempotent, so it is also run
// directly in case the transport was closed before that observer existed.
function abandonWhepTransport(deps, tInfo, reqLog) {
  try {
    const tm = deps.transportManager;
    if (tm && typeof tm.closeTransport === 'function' && tm.transports && tm.transports.has && tm.transports.has(tInfo.id)) {
      Promise.resolve(tm.closeTransport(tInfo.id)).catch(() => {});
    } else if (tInfo.transport && typeof tInfo.transport.close === 'function' && !tInfo.transport.closed) {
      tInfo.transport.close();
    }
  } catch (err) {
    (reqLog || log).warn({ err: err && err.message, transportId: tInfo.id }, 'WHEP: closing abandoned transport failed');
  }
  if (typeof tInfo._cleanupSession === 'function') {
    try { tInfo._cleanupSession(); } catch (_) { /* best-effort */ }
  }
}

module.exports = (deps) => {
  const requireAuth = flags.WHEP_REQUIRE_AUTH;
  // Any credential for the arn: hangout peers watch each other holding
  // publisher tokens, and playback tokens are the viewer credential.
  const auth = requireAuth
    ? require('../../auth/channelAuth').channelAuth(deps.channelStore, { playback: true })
    : (req, res, next) => next();
  return [auth, async (req, res) => {
  const whepStart = Date.now();
  // Exactly one sfu_whep_duration_seconds observation per request. An
  // explicit outcome wins; otherwise it is derived from the response status
  // in the finally block (see metrics.outcomeForStatus).
  let whepRecorded = false;
  const recordWhep = (outcome) => {
    if (whepRecorded) return;
    whepRecorded = true;
    metrics.observeWhep(outcome || metrics.outcomeForStatus(res.statusCode), (Date.now() - whepStart) / 1000);
  };
  // hub#1233 — module-log fallback for tests that bypass the app's
  // traceContext mount. Once we have arn / transportId / participantId
  // we re-child req.log so every downstream record carries them.
  if (!req.log) req.log = log;
  // Drain guard: don't bind new viewers to a pod that's about to exit —
  // the WHEP session would die seconds later. 503 + Retry-After bumps the
  // client to whichever pod replaces this one in the StatefulSet.
  if (lifecycle.isDraining()) {
    req.log.warn('WHEP request rejected — pod draining');
    recordWhep('unavailable');
    return res.status(503)
      .set('Retry-After', '5')
      .type('application/json')
      .send(JSON.stringify({ error: 'pod draining', retryAfter: 5 }));
  }

  // Decode the URL-encoded ARN once and stash on the request — used by
  // pickoff, idempotency, admission gate, and the main handler. Prior
  // code did 4× decodeURIComponent(req.params.arn) per request, allocating
  // 4 transient strings on every WHEP. At 100K WHEPs/sec that was ~400K
  // string allocs/sec for the same value.
  const arn = decodeURIComponent(req.params.arn);
  req._arn = arn;

  // Wave 8.9 — OTLP span for the WHEP exchange. No-op when OTLP_ENABLED!=1
  // (tracing.getTracer returns a noop tracer). Span is ended on 'finish' OR
  // 'close' (end-once guard): 'finish' covers every responded exit path
  // (201, 307, 404, 409, 503, error); 'close' covers client aborts mid-ICE
  // — routine on WHEP — which never fire 'finish' and previously leaked
  // the span unexported, hiding exactly the abandoned-negotiation traces
  // worth looking at.
  let _whepSpan = null;
  try {
    const _whepCtx = tracing.applyHeadSampleOverride(req);
    _whepSpan = tracing.getTracer('lvs.whep').startSpan(
      'lvs.whep.exchange',
      { attributes: { 'sfu.arn': arn, 'http.method': 'POST' } },
      _whepCtx,
    );
    let _whepSpanEnded = false;
    const _endWhepSpan = (aborted) => {
      if (_whepSpanEnded) return;
      _whepSpanEnded = true;
      try {
        if (aborted && !res.writableFinished) {
          _whepSpan.setAttribute('sfu.whep.aborted', true);
          _whepSpan.setStatus({ code: 2 /* ERROR */, message: 'client aborted' });
        } else {
          _whepSpan.setAttribute('http.status_code', res.statusCode);
          _whepSpan.setStatus(res.statusCode >= 500 ? { code: 2 /* ERROR */ } : { code: 1 /* OK */ });
        }
        _whepSpan.end();
      } catch (_) { /* span end must never block response */ }
    };
    res.on('finish', () => _endWhepSpan(false));
    res.on('close', () => _endWhepSpan(true));
  } catch (_) { /* tracing must never block WHEP */ }

  // Admission-gate 307 pickoff (D2 v1, hub#1366) — picker-pod branch.
  //
  // If hops>0 we were 307'd here by a saturated owner. Proxy to the
  // owner with a signed pickoff token so the owner's gate.acquire()
  // is bypassed for this admission. Falls through to the regular WHEP
  // flow when proxy setup fails — better than 500.
  {
    // The raw marker is enough here: it only DISABLES the relay hop (an
    // inbound proxy hop must never be relayed again), it grants nothing.
    const alreadyProxied = req.headers['x-sfu-proxied'] === '1';
    const { hops } = pickoff.parsePickoffHeaders(req);
    if (!alreadyProxied && hops > 0) {
      try {
        const ok = await pickoff.proxyWithPickoffToken({
          scope: 'whep', arn, req, res, deps,
        });
        if (ok) { recordWhep('proxied'); return; }
        req.log.warn({ arn, hops }, 'WHEP pickoff proxy failed — falling through to local');
      } catch (err) {
        req.log.warn({ err: err && err.message }, 'WHEP pickoff proxy threw — falling through');
      }
    }
  }
  // hub#1242 — idempotency check BEFORE the admission gate. WHEP retries
  // from a network blip between `res.send(answerSdp)` and FE
  // `setRemoteDescription()` arrive with the same `Idempotency-Key` and
  // body; we replay the cached 201 (including the ETag the ICE-restart
  // PATCH path keys on) without binding a second consumer transport.
  let idempotency = null;
  const idemKey = req.headers['idempotency-key'];
  const idemRedis =
    idemKey && deps.channelRedis && deps.channelRedis.connected && deps.channelRedis.client
      ? deps.channelRedis.client : null;
  if (idemRedis) {
    try {
      const sdp = req.body;
      if (typeof sdp === 'string' && sdp.includes('v=0')) {
        const bodyHash = hashBody(sdp);
        const claim = await tryClaimIdempotency({
          redis: idemRedis, scope: 'whep', arn, key: idemKey, bodyHash,
          ttlMs: IDEMPOTENCY_TTL_MS,
        });
        switch (claim.state) {
          case 'replay':
            req.log.info({ idemKey, arn }, 'WHEP idempotent replay — returning cached 201');
            recordWhep('success');
            return writeReplay(res, claim.record);
          case 'pending':
            req.log.info({ idemKey, arn }, 'WHEP idempotent retry — first attempt in flight');
            recordWhep('client_error');
            return res.status(425)
              .set('Retry-After', '1')
              .type('text/plain')
              .send('request still in flight; retry shortly');
          case 'conflict':
            req.log.warn({ idemKey, arn }, 'WHEP idempotency-key conflict — body hash differs');
            recordWhep('client_error');
            return res.status(409).type('text/plain').send('idempotency-key conflicts with prior request');
          case 'claimed':
            idempotency = { key: idemKey, scope: 'whep', arn, bodyHash };
            break;
          case 'skipped':
          default:
            break;
        }
      }
    } catch (e) {
      req.log.warn({ err: e && e.message }, 'WHEP idempotency check failed (continuing)');
    }
  }
  let gateAcquired = false;
  if (deps.admissionGate) {
    // Pickoff token bypass (D2 v1, hub#1366) — see WHIP path comment.
    const bypass = pickoff.hasValidPickoffBypass(req, arn);
    if (!bypass && !deps.admissionGate.acquire()) {
      clusterMetrics.incAdmissionGateRejected();
      req.log.warn('WHEP rejected — admission gate saturated');
      let emitted307 = false;
      try {
        emitted307 = await pickoff.tryEmit307Pickoff({
          scope: 'whep', arn, req, res, deps,
        });
      } catch (err) {
        req.log.warn({ err: err && err.message }, 'WHEP 307 pickoff threw');
      }
      if (emitted307) { recordWhep('redirected'); return; }
      recordWhep('rejected_capacity');
      // Jitter Retry-After so synchronized rejections don't replay as a
      // synchronized thundering herd. Range [1, 3] seconds.
      const retryAfter = 1 + Math.floor(Math.random() * 3);
      return res.status(503)
        .set('Retry-After', String(retryAfter))
        .type('application/json')
        .send(JSON.stringify({ error: 'admission gate saturated', retryAfter }));
    }
    if (!bypass) gateAcquired = true;
  }
  // The consumer transport this request created, closed in the finally
  // block on every exit that does not answer 201 (MED-1).
  let whepTInfo = null;
  let whepCommitted = false;
  try {
    const clientIp = req.headers['x-forwarded-for'] || req.socket?.remoteAddress;
    req.log = req.log.child({ arn });
    req.log.info({ clientIp }, 'WHEP request received');
    const ch = await deps.channelStore.get(arn);
    if (!ch) {
      req.log.warn('WHEP channel not found');
      return res.status(404).type('text/plain').send('channel not found');
    }

    // Wave 6 #81 fix — pre-register this pod as carrying a viewer for the
    // arn BEFORE the SDP exchange. Prior placement (line ~855, after
    // consumer creation) opened a race: a WHIP publisher fanning out
    // during this ~50-200ms window saw an empty viewer set on this pod
    // and degraded to fan-to-all. The mark is idempotent + cheap (one
    // Redis SADD + SETEX), and the cleanup path checks
    // `_roomMembershipMarked` on the transport so an unmark only fires
    // after a successful mark — early-bail paths (auth fail, no producer,
    // etc.) below still trigger a tombstone-driven cleanup but never an
    // unmark of a key they never set.
    let _earlyMembershipMarked = false;
    if (deps.roomMembership && deps.nodeId) {
      try {
        await deps.roomMembership.markPodHasViewerForArn(arn, deps.nodeId);
        _earlyMembershipMarked = true;
      } catch (err) {
        req.log.warn({ err: err && err.message }, 'WHEP early roomMembership mark failed (continuing)');
      }
    }

    // ChannelRouter ownership routing (hub#2159 follow-up).
    //
    // WHEP is a subscribe. If this pod owns the channel → serve locally.
    // If this pod has a mesh-piped producer for the channel (cross-pod
    // fan-out is already active) → serve locally from the pipe. Else →
    // transparently proxy to the owner pod. The browser sees ONE
    // response and never learns about routing.
    //
    // Bypass via `X-SFU-Direct: 1` header / `?direct=1` query — local-dev
    // multi-pod test flow forces piped serving. The X-Sfu-Proxied header
    // means an in-cluster hop already happened — handle locally to avoid
    // re-proxy loops.
    //
    // Old path (clusterAdapter.roomScope.getEntity + proxySignalingRequest)
    // remains as a fallback for test rigs that don't construct a full
    // ChannelRouter. The new path is preferred.
    //
    // SEC-7: X-Sfu-Proxied counts only when a peer signed it (or it rides a
    // valid pickoff token). An unverified marker is otherwise ignored and
    // the request is routed like a fresh one — except when this pod cannot
    // sign the next hop (no LVS_PICKOFF_SECRET): then forwarding again could
    // bounce between pods, so it is served locally as before. A viewer
    // served on a non-owner pod holds no ownership state, so that fallback
    // grants nothing.
    const directMode = req.headers['x-sfu-direct'] === '1' || (req.query && req.query.direct === '1');
    const hopTrust = interPodHop.verify(req);
    const rawProxied = req.headers['x-sfu-proxied'] === '1';
    const alreadyProxied = hopTrust.proxied
      || (rawProxied && pickoff.hasValidPickoffBypass(req, arn))
      || (hopTrust.marked && !interPodHop.canSign());
    if (!directMode && !alreadyProxied) {
      const channelRouter = deps.channelRouter
        || (deps.app && typeof deps.app.getChannelRouter === 'function'
              ? deps.app.getChannelRouter() : null);
      if (channelRouter && typeof channelRouter.getOwnerNodeId === 'function') {
        let ownerNodeId = null;
        try {
          ownerNodeId = await channelRouter.getOwnerNodeId(arn);
        } catch (err) {
          req.log.warn({ err: err && err.message }, 'WHEP getOwnerNodeId failed (continuing as local)');
        }
        const isOwner = ownerNodeId && ownerNodeId === channelRouter.nodeId;
        const hasPipedProducer = !isOwner && _hasMeshPipedProducerForArn(deps, arn);
        // ADR-003 Phase 3 affinity-307 branch DELETED 2026-06-10. The
        // pre-WHIP middleware at src/api/channels/index.js:800-844 routes
        // cross-pod requests via the dcore CRDT entity registry BEFORE
        // this handler runs (memory whip_middleware_routes_first.md).
        // Wave 6 cluster test #7 confirmed all WHEP 307s come from the
        // middleware (`channel_forward_proxied_total{kind=whep}`), never
        // this code path. Transparent-proxy fallback below still serves
        // the (unreachable in practice) middleware-bypass case.
        if (!isOwner && !hasPipedProducer && ownerNodeId
            && typeof channelRouter.proxyRequestToOwner === 'function') {
          req.log.info({ ownerNodeId }, 'WHEP non-owner — proxying transparently to owner');
          if (gateAcquired) { deps.admissionGate.release(); gateAcquired = false; }
          recordWhep('proxied');
          await channelRouter.proxyRequestToOwner(arn, req, res);
          return;
        }
        if (hasPipedProducer) {
          req.log.info({ ownerNodeId }, 'WHEP non-owner — serving locally from mesh-piped producer');
        }
        // owner === local OR no known owner OR has piped producer → fall through
      } else if (deps.clusterAdapter && deps.clusterAdapter.roomScope) {
        // Back-compat: older clusterAdapter-only path. Kept so the
        // existing test rigs that construct ClusterAdapter (without
        // ChannelRouter) still proxy.
        const entity = deps.clusterAdapter.roomScope.getEntity(arn);
        if (entity && !deps.clusterAdapter.roomScope.isLocal(arn)) {
          req.log.info({ ownerNodeId: entity.ownerNodeId }, 'WHEP proxying to owner (legacy path)');
          if (gateAcquired) { deps.admissionGate.release(); gateAcquired = false; }
          recordWhep('proxied');
          return proxySignalingRequest(req, res, {
            coordination: deps.coordination,
            targetNodeId: entity.ownerNodeId,
            path: `/api/channels/${encodeURIComponent(arn)}/whep`,
          });
        }
      }
    }

    const sdp = req.body;
    if (typeof sdp !== 'string' || !sdp.includes('v=0')) {
      req.log.warn('WHEP invalid SDP body');
      return res.status(415).type('text/plain').send('expected application/sdp body');
    }

    // Wave 6 fuzzing finding: WHIP path now returns 400 on parser throw;
    // WHEP must do the same so adversarial WHEP bodies don't hit the
    // generic 500 handler either.
    let parsed, dtlsParameters;
    try {
      ({ parsed, dtlsParameters } = parseOffer(sdp));
    } catch (err) {
      req.log.warn({ err: err && err.message }, 'WHEP parseOffer rejected — 400');
      return res.status(400).type('text/plain').send('malformed SDP offer');
    }

    // Wave 6 Stream C Wall 1b — optional Prefer-Layer header that lets a
    // WHEP viewer pin to a specific simulcast layer (e.g. mobile/low-bw
    // clients can ask for spatial=0). Default (header absent / malformed)
    // is the legacy behavior: mediasoup picks the highest layer it can.
    // Header forms accepted:
    //   Prefer-Layer: spatial=0
    //   Prefer-Layer: spatial=1,temporal=2
    //   Prefer-Layer: temporal=1
    const preferLayer = parsePreferLayer(req.headers && req.headers['prefer-layer']);
    if (preferLayer) {
      req.log.info({ preferLayer }, 'WHEP Prefer-Layer header received');
    }

    // Identities of a verified participant JWT (set by playbackAuth on
    // private channels): mid, legacy participantId, sub.
    const tokenIds = [];
    if (req.token) {
      for (const id of [req.token.mid, req.token.participantId, req.token.sub]) {
        if (typeof id === 'string' && id.trim() && !tokenIds.includes(id)) tokenIds.push(id);
      }
    }
    // The WHEP requester's OWN participant identity (used to track the
    // consumer transport in the room). This is distinct from the OPTIONAL
    // ?participantId= query param that tells us which PUBLISHER they want
    // to consume from (next). A verified token's member id labels the
    // transport so admin disconnect and the denylist watcher find viewer
    // transports too; anonymous viewers keep a synthetic id.
    const participantId = (req.token && (req.token.mid || req.token.participantId)) || `whep-${Date.now()}`;
    // ?participantId=X / ?memberId=X (or JWT participantId / mid claim)
    // selects a specific publisher to consume. Wave 5 added memberId as
    // an alias — same identity, two URL names during the compat window.
    // Without either, findProducerOfKind returns the newest matching
    // producer in the room — right for single-publisher channels,
    // ambiguous for multi-publisher.
    const targetParticipantId =
      (req.query && typeof req.query.memberId === 'string' && req.query.memberId.trim())
      || (req.query && typeof req.query.participantId === 'string' && req.query.participantId.trim())
      || (req.token && (req.token.mid || req.token.participantId))
      || null;
    // ?excludeParticipantId=X / ?excludeMemberId=X tells the SFU to skip
    // the requester's own producers. (Same alias — pick whichever the
    // client passes.) The client sends this on every WHEP so a
    // multi-publisher channel doesn't hand a peer their own audio/video
    // back (which onTrack would self-filter, resulting in zero remote
    // tracks rendered).
    const excludeParticipantId =
      (req.query && typeof req.query.excludeMemberId === 'string' && req.query.excludeMemberId.trim())
      || (req.query && typeof req.query.excludeParticipantId === 'string' && req.query.excludeParticipantId.trim())
      || null;

    // hub#1249 admission-gate: reject the WHEP at entry if the requester's
    // OWN identity (JWT mid/participantId claim, or the explicit
    // excludeParticipantId hint) is on the denylist. Without this gate,
    // a revoked subscriber still gets a working transport and the
    // watcher closes it ~1 RTT later — wasted handshake.
    //
    // Note: we don't gate on `targetParticipantId` being denylisted —
    // that's the PUBLISHER being denied, which means there will be no
    // producers to consume; the request can complete cleanly with an
    // empty answer SDP. Subscribers querying a denied publisher learn
    // via the 0-producer answer rather than 403.
    //
    // A participant token is checked under every identity it carries, so a
    // re-minted token (new per-call participantId, same mid/sub) is still
    // refused.
    const requesterIdentity =
      (req.token && (req.token.mid || req.token.participantId))
      || excludeParticipantId
      || null;
    const requesterIdentities = tokenIds.length ? tokenIds.slice() : [];
    if (excludeParticipantId && !requesterIdentities.includes(excludeParticipantId)) {
      requesterIdentities.push(excludeParticipantId);
    }
    if (requesterIdentities.length && deps.denyList && deps.denyList.connected) {
      try {
        let denied = false;
        for (const id of requesterIdentities) {
          if (await deps.denyList.isDenied(arn, id)) { denied = true; break; }
        }
        if (denied) {
          req.log.warn({ arn, requesterIdentity }, 'WHEP rejected — requester denylisted');
          return res.status(403).json({
            error: 'requester denylisted',
            participantId: requesterIdentity,
            reason: 'denylist',
          });
        }
      } catch (err) {
        req.log.warn({ err: err.message }, 'denylist check failed (fail-open)');
      }
    }

    // Viewer-session revocation (IVS RevokeViewerSession): a playback token
    // whose (viewerId, version) was revoked on this channel is refused here,
    // against Redis; playbackAuth already refused it from memory when the
    // revoke had reached this pod. The viewer is recorded on the transport
    // below so a later revoke closes it (src/workers/viewerRevocationWatcher.js).
    const playbackViewer = playbackViewerOf(req.playbackToken);
    const viewerRevoked = () => res.status(403).json({
      error: 'viewer session revoked',
      code: 'VIEWER_SESSION_REVOKED',
    });
    if (playbackViewer && deps.viewerRevocations
        && await deps.viewerRevocations.isRevoked(arn, playbackViewer)) {
      req.log.warn({ viewerId: playbackViewer.viewerId }, 'WHEP rejected — viewer session revoked');
      return viewerRevoked();
    }

    // v3.1 — split 425 (target's PeerConnection not ready yet, retry) from
    // 409 (channel really has no producers, terminal). The FE's discovery
    // state machine must NOT cache 425 in `_subscribers`; the next
    // `producer.added` for the same target should re-issue the WHEP.
    // Idempotency: don't releaseIdempotency on 425 — the operation isn't a
    // failure, it's a retry signal. The pending claim TTL covers the retry
    // window.
    const sendNoProducers = (notYetReady, diag) => {
      if (notYetReady) {
        req.log.info({ targetParticipantId, notReadyDiag: diag },
                     'WHEP target producer(s) not yet DTLS-ready — returning 425 Too Early');
        return res.status(425)
          .set('Retry-After', '1')
          .type('application/json')
          .send(JSON.stringify({
            error: 'target producer not yet ready — retry',
            retryAfter: 1,
            targetParticipantId: targetParticipantId || null,
          }));
      }
      req.log.warn('WHEP no producers available — returning 409');
      return res.status(409).type('text/plain').send('no producers available in channel');
    };

    // MED-1: look the producers up BEFORE creating the consumer transport,
    // so a viewer polling a channel that is not live yet never takes a
    // transport slot (enough of them could fill the per-pod cap and block
    // the publisher's own WHIP). The consume loop below repeats the lookup
    // — a producer can close while the transport is set up — and the
    // finally block closes the transport on any exit that is not a 201.
    {
      let anyProducer = false;
      let anyNotReady = false;
      const preDiag = [];
      for (const m of parsed.media) {
        if (m.type !== 'audio' && m.type !== 'video') continue;
        if (m.port === 0 || m.direction === 'inactive') continue;
        const [found, diag] = findProducerOfKind(deps, arn, m.type, targetParticipantId, { exclude: excludeParticipantId });
        if (found) { anyProducer = true; break; }
        if (diag.foundButNotReady && targetParticipantId) {
          anyNotReady = true;
          preDiag.push({ kind: m.type, dtlsStatesSeen: diag.dtlsStatesSeen });
        }
      }
      if (!anyProducer) {
        req.log.warn({ targetParticipantId, excludeParticipantId }, 'WHEP producer lookup — none available (no transport created)');
        return sendNoProducers(anyNotReady, preDiag);
      }
    }

    const tInfo = await deps.transportManager.createConsumerTransport({
      roomId: arn, participantId
    });
    whepTInfo = tInfo;
    // Verified token identities on the transport-map entry, so a denylist
    // entry for any of them closes this viewer (src/workers/denyListWatcher.js).
    // The playback token's viewer, so a revoke of that viewer session closes
    // this transport on whichever pod holds it.
    const cEntry = deps.transportManager.transports
      && typeof deps.transportManager.transports.get === 'function'
      ? deps.transportManager.transports.get(tInfo.id) : null;
    if (cEntry && tokenIds.length) cEntry.tokenIdentities = tokenIds;
    if (cEntry && playbackViewer) cEntry.playbackViewer = playbackViewer;
    // A revoke that landed while the transport was being created found no
    // marked transport to close; refuse now instead (the finally block
    // abandons the uncommitted transport).
    if (playbackViewer && deps.viewerRevocations
        && deps.viewerRevocations.isRevokedCached(arn, playbackViewer)) {
      req.log.warn({ viewerId: playbackViewer.viewerId }, 'WHEP rejected — viewer session revoked during setup');
      return viewerRevoked();
    }
    // hub#1233 — fold transportId / sessionId / participantId into every
    // subsequent log on this request so on-call can `jq` a single set of
    // fields to follow the session through DTLS / consume / cleanup. The
    // session and transport ids are the same value on the WHEP path;
    // emitted as both names so the field reads the same across WHIP/WHEP.
    req.log = req.log.child({ transportId: tInfo.id, sessionId: tInfo.id, participantId });
    req.log.info({ targetParticipantId }, 'WHEP transport created');
    await deps.transportManager.connectTransport(tInfo.id, dtlsParameters);
    req.log.info('WHEP DTLS connect success');

    // Take every kind from one publisher session when one has them all
    // (choosePublisherSession): the newest. A reconnected publisher's old
    // session may still be live for a moment and must not supply one kind.
    const publisherSessionId = choosePublisherSession(
      deps, arn,
      parsed.media
        .filter((m) => (m.type === 'audio' || m.type === 'video') && m.port !== 0 && m.direction !== 'inactive')
        .map((m) => m.type),
      targetParticipantId, { exclude: excludeParticipantId },
    );

    // For each m-line in the offer, find a matching producer and consume.
    const consumers = [];
    const producerSurrogates = []; // shape buildAnswer expects
    const room = deps.roomManager.getRoom(arn);
    const roomParticipantCount = room ? room.participants.size : 0;
    // W5 — diagnostic snapshot of room state so a single grep can show what
    // every WHEP saw. Cheap (Set iteration over already-in-memory participants).
    if (room) {
      const roomMembers = [];
      for (const pid of room.participants.keys()) roomMembers.push(pid);
      req.log.debug({
        requesterPid: participantId, targetParticipantId,
        excludeParticipantId, roomMembers,
      }, 'WHEP request — room snapshot');
    }
    // Track whether any lookup failed because the target's transport
    // wasn't DTLS-ready (vs the channel being genuinely empty for the
    // filter). 425 is reserved for the FIRST case so the FE knows to
    // retry — Agent 2 audit: a single 409 = permanent empty tile
    // because the client's _subscribers.has(rawId) gate blocks retry.
    let anyKindNotYetReady = false;
    const notReadyDiag = [];
    // 2026-08-21 — consume with capabilities adapted to THIS offer so the
    // RTP mediasoup emits matches what the answer advertises (see
    // adaptRtpCapabilitiesToOffer).
    const subscriberRtpCapabilities = adaptRtpCapabilitiesToOffer(
      deps.router.rtpCapabilities, parsed.media,
    );
    for (const m of parsed.media) {
      if (m.type !== 'audio' && m.type !== 'video') continue;
      // RFC 3264 — a port-0 / inactive offer m-line is REJECTED: the
      // subscriber isn't asking for this kind (screen-only WHEPs offer
      // a zeroed audio section). Consuming for it made buildAnswer emit
      // an ACTIVE section where Chrome requires a rejected one →
      // setRemoteDescription threw and the whole subscribe died. Null
      // surrogate keeps the answer's m-line count aligned; buildAnswer
      // emits the mandatory port-0 section.
      if (m.port === 0 || m.direction === 'inactive') {
        producerSurrogates.push(null);
        continue;
      }
      const [found, diag] = findProducerOfKind(deps, arn, m.type, targetParticipantId, {
        exclude: excludeParticipantId, preferSessionId: publisherSessionId,
      });
      if (!found) {
        // W5 — distinguish "no producers exist" from "all producers filtered
        // by exclude" from "producer there but DTLS not ready". The
        // last case yields 425 (retry) instead of 409 (terminal).
        let producerKindsSeen = [];
        let excludedSelfWhenSet = false;
        if (room) {
          const kinds = new Set();
          for (const [pid, part] of room.participants) {
            for (const p of part.producers.values()) kinds.add(p.kind);
            if (excludeParticipantId && pid === excludeParticipantId) {
              excludedSelfWhenSet = true;
            }
          }
          producerKindsSeen = [...kinds];
        }
        req.log.warn({
          kind: m.type, targetParticipantId, excludeParticipantId,
          roomParticipantCount, producerKindsSeen, excludedSelfWhenSet,
          // v3.1 diagnostic: surface the ACTUAL dtlsState the lookup
          // walked past + whether a target-matching producer existed
          // but was DTLS-pending. Previously the log claimed "kinds
          // present" but didn't say WHY they weren't usable, leading
          // operators to chase phantom bugs.
          dtlsStatesSeen: diag.dtlsStatesSeen,
          foundButNotReady: diag.foundButNotReady,
          filteredByTarget: diag.filteredByTarget,
          filteredByExclude: diag.filteredByExclude,
        }, 'WHEP producer lookup — none available');
        if (diag.foundButNotReady && targetParticipantId) {
          anyKindNotYetReady = true;
          notReadyDiag.push({ kind: m.type, dtlsStatesSeen: diag.dtlsStatesSeen });
        }
        producerSurrogates.push(null);
        continue;
      }
      const { producerId, participantId: producerPid } = found;
      req.log.info({ producerId, producerPid, kind: m.type, roomParticipantCount }, 'WHEP producer found');
      if (!deps.transportManager.canConsume(tInfo.id, {
        producerId, rtpCapabilities: subscriberRtpCapabilities
      })) {
        req.log.warn({ producerId, kind: m.type }, 'WHEP canConsume returned false');
        producerSurrogates.push(null);
        continue;
      }
      const c = await deps.transportManager.createConsumer(tInfo.id, {
        producerId,
        rtpCapabilities: subscriberRtpCapabilities,
        paused: false
      });
      req.log.info({ consumerId: c.consumer.id, producerId, kind: m.type }, 'WHEP consumer created');
      consumers.push(c.consumer);

      // Keyframe kick for mid-stream joins. mediasoup's implicit request
      // on consumer creation is not reliably honored (RecordingManager
      // already retries manually for the same reason) — a subscriber who
      // attaches after the producer's initial keyframe decodes NOTHING
      // until the next periodic one, which low-fps sources (canvas
      // screen shares) may not emit for a long time. Immediate +
      // staggered retries; DTLS may still be settling at t=0.
      if (c.consumer.kind === 'video' && typeof c.consumer.requestKeyFrame === 'function') {
        const kick = () => { try { c.consumer.requestKeyFrame(); } catch (_) { /* closed */ } };
        kick();
        setTimeout(kick, 700);
        setTimeout(kick, 1500);
      }

      // Wave 6 Stream C Wall 1b — per-consumer simulcast layer selection.
      //
      // If the WHEP request carried a Prefer-Layer header, push it down to
      // mediasoup. Audio consumers (and non-simulcast video) throw on
      // setPreferredLayers — swallow silently so consumers without layered
      // routing degrade to the default (highest available layer).
      //
      // The layerschange listener wires the appData layers AND a Prom gauge
      // so per-consumer layer state is observable end-to-end.
      if (preferLayer && c.consumer.kind === 'video') {
        try {
          const p = c.consumer.setPreferredLayers(preferLayer);
          if (p && typeof p.catch === 'function') {
            p.catch((err) => {
              req.log.debug({
                err: err && err.message,
                consumerId: c.consumer.id,
                preferLayer,
              }, 'WHEP setPreferredLayers rejected (non-simulcast consumer?) — falling back to default');
            });
          }
        } catch (err) {
          // Synchronous throw — non-simulcast consumer, mock in tests, etc.
          // Don't fail the WHEP; the consumer just runs at the default layer.
          req.log.debug({
            err: err && err.message,
            consumerId: c.consumer.id,
            preferLayer,
          }, 'WHEP setPreferredLayers threw (non-simulcast consumer?) — falling back to default');
        }
      }

      // layerschange: mediasoup notifies us whenever the active spatial/
      // temporal layer changes (either because we called setPreferredLayers
      // or because the publisher's bitrate ladder shifted). Mirror onto
      // appData so the QoE collector can label sfu_stream_bitrate_bps with
      // the active layer, and into sfu_consumer_active_layer for direct
      // observability.
      try {
        if (typeof c.consumer.on === 'function') {
          // Initialize appData so the qoeCollector sees a consistent shape
          // even before the first layerschange event fires.
          if (!c.consumer.appData) c.consumer.appData = {};
          c.consumer.on('layerschange', (layers) => {
            const spatial = layers && Number.isFinite(layers.spatialLayer) ? layers.spatialLayer : null;
            const temporal = layers && Number.isFinite(layers.temporalLayer) ? layers.temporalLayer : null;
            if (!c.consumer.appData) c.consumer.appData = {};
            c.consumer.appData.spatialLayer = spatial;
            c.consumer.appData.temporalLayer = temporal;
            try {
              metrics.setConsumerActiveLayer({
                consumerId: c.consumer.id,
                kind: c.consumer.kind,
                spatial,
                temporal,
              });
            } catch (_) { /* metrics shouldn't crash the consumer lifecycle */ }
          });
        }
      } catch (err) {
        req.log.warn({ err: err && err.message, consumerId: c.consumer.id },
                     'WHEP layerschange listener wiring failed (continuing)');
      }
      // 2026-06-03 — fire an IMMEDIATE keyframe request the instant the
      // video consumer is created, before the answer is even built. mediasoup
      // does send an internal PLI on consume(), but only once and only when
      // its own pipeline thinks it's ready — in practice we still saw 500-
      // 1500ms first-frame latencies (b179b063 at t=1780486654260 = 1133ms
      // from consumer-create, despite the publisher having been producing
      // for ~19s). Firing here gets a PLI out the door ~104ms earlier than
      // the dtls=connected handler (which waits for the answer round-trip).
      // Cost: 1 extra RTCP packet per fresh consumer. Safe: requestKeyFrame
      // is a no-op on audio consumers and is internally rate-limited by
      // mediasoup.
      if (c.consumer.kind === 'video') {
        try { c.consumer.requestKeyFrame(); } catch (_) {}
      }
      // hub#1236 — first-frame SLI on the subscriber side. Records
      // consumer-create → first RTP delivered to the consumer. screen
      // is detected via the PRODUCER's participantId sub-pid (a viewer
      // subscribing to alice:screen records role=subscriber kind=screen).
      // Defensive: tests use synthetic consumer objects without
      // enableTraceEvent or observer; instrumentation must never throw.
      const isScreenProducer = typeof producerPid === 'string' && producerPid.endsWith(':screen');
      const firstFrameKind = m.type === 'video' && isScreenProducer ? 'screen' : m.type;
      const firstFrameStart = Date.now();
      let firstFrameSeen = false;
      const recordFirstFrame = () => {
        if (firstFrameSeen) return;
        firstFrameSeen = true;
        const latencyMs = Date.now() - firstFrameStart;
        metrics.observeFirstMedia({
          kind: firstFrameKind, role: 'subscriber', durationSec: latencyMs / 1000
        });
        req.log.info({
          msg: 'session.first_media',
          kind: firstFrameKind, role: 'subscriber', latencyMs,
          consumerId: c.consumer.id, producerId, sessionId: tInfo.id
        }, 'session.first_media');
      };
      try {
        if (c.consumer && typeof c.consumer.enableTraceEvent === 'function') {
          c.consumer.enableTraceEvent(['rtp']).catch((err) => {
            req.log.debug({ err: err && err.message, consumerId: c.consumer.id }, 'enableTraceEvent failed; falling back to score observer');
          });
          if (typeof c.consumer.on === 'function') {
            c.consumer.on('trace', (e) => {
              if (e && e.type === 'rtp') recordFirstFrame();
            });
          }
        }
        if (c.consumer && c.consumer.observer && typeof c.consumer.observer.on === 'function') {
          c.consumer.observer.on('score', () => recordFirstFrame());
        }
      } catch (e) {
        req.log.warn({ err: e && e.message, consumerId: c.consumer.id }, 'first-frame instrumentation failed (continuing)');
      }
      // Use the offer's mid so Chrome maps RTP to the correct transceiver.
      // mediasoup's consumer.rtpParameters.mid is an internal value that won't
      // match the browser's transceiver mid from the offer.
      const offerMid = m.mid != null ? String(m.mid) : String(producerSurrogates.length);
      producerSurrogates.push({
        // participantId stamps the msid in buildAnswer so subscribers
        // can route tracks to the correct publisher tile.
        participantId: producerPid,
        rtpParameters: {
          mid: offerMid,
          codecs: c.consumer.rtpParameters.codecs,
          headerExtensions: c.consumer.rtpParameters.headerExtensions,
          encodings: c.consumer.rtpParameters.encodings,
          rtcp: c.consumer.rtpParameters.rtcp
        }
      });
    }

    if (consumers.length === 0) {
      // Producers vanished (or none was consumable) while the transport was
      // being set up; the finally block closes the transport.
      return sendNoProducers(anyKindNotYetReady, notReadyDiag);
    }

    // hub#1236 — refresh per-arn fan-out gauge now that we wired N
    // new consumers. The next /metrics scrape carries the updated
    // actual count; the WHIP path keeps the expected count in sync.
    // Also refresh the per-(arn × pod × kind) gauge so cluster-wide
    // sums in Prometheus show where the viewers landed.
    try {
      const snap = computeFanoutSnapshot({
        roomManager: deps.roomManager, transportManager: deps.transportManager, arn
      });
      metrics.setFanoutCounts(arn, snap.expected, snap.actual);
      metrics.setConsumersPerPod(arn, snap.byKind);
      // Pod-scoped: re-sweep orphan-target count from the same tick site.
      // This is the receive-side complement of the per-arn fanout gauge —
      // see fanoutSnapshot.computePipeOrphanTargets for the leak shape.
      metrics.setPipeOrphanTargets(
        computePipeOrphanTargets(deps.meshPipeManager, deps.transportManager)
      );
    } catch (_) {}

    // Pass the parsed offer and producerSurrogates AS-IS (with null slots
    // preserved on both sides). RFC 8829 §5.3.1: an SDP answer MUST have
    // the same number of m= sections as the offer, in the same order.
    // Previously this site filtered nulls out of BOTH arrays before
    // calling buildAnswer — when a participant had only a camera (no
    // audio producer found, or audio still racing WHIP completion) the
    // answer had fewer m-lines than the offer and Chrome rejected with
    // "order of m-lines in answer doesn't match order in offer".
    // buildAnswer emits an `a=inactive` placeholder for null producer
    // entries so count + order stay aligned even when some kinds are
    // missing.
    let answerSdp = buildAnswer({
      transport: tInfo,
      producers: producerSurrogates,
      parsedOffer: parsed
    });
    // sdpUtils marks recvonly (it was built for WHIP); flip to sendonly for WHEP.
    answerSdp = answerSdp.replace(/a=recvonly/g, 'a=sendonly');

    // W6 — define cleanup + wire it onto tInfo BEFORE incrementViewers so a
    // DELETE arriving after a throw inside increment (or any code between
    // wire and increment) can still drain the viewer counter. Without this
    // ordering, a Redis blip during incrementViewers would leak the viewer
    // count for the lifetime of the pod.
    //
    // Session cleanup on transport disconnect/timeout (hub#1033).
    // Idempotent — the DELETE handler at api/channels/index.js also runs
    // cleanup work, and the observer may or may not fire depending on
    // close ordering; guard via a flag on the transportManager entry so
    // viewer-count never double-decrements (audit C2).
    // This session's entry in the channel's viewer set (quotaEnforcer.js).
    const viewerSlot = { viewer: tInfo.id };
    const cleanupSession = () => {
      if (tInfo._cleanedUp) return;
      tInfo._cleanedUp = true;
      // Cancel the sustained-PLI loop before closing consumers — otherwise
      // a tick that lands between `c.closed === true` and the actual close
      // logs a noisy "consumer closed" mediasoup error.
      if (tInfo._sustainedPliTimer) {
        clearInterval(tInfo._sustainedPliTimer);
        tInfo._sustainedPliTimer = null;
      }
      const consumerIds = consumers.map(c => c.id);
      req.log.info({ consumerIds, consumerCount: consumers.length }, 'WHEP session cleanup triggered — closing consumers');
      for (const c of consumers) {
        // Wave 6 Stream C Wall 1b — drop the per-consumer active-layer
        // gauge series so the registry doesn't grow unbounded across
        // session churn. Idempotent + bounded — no-op for consumers
        // that never received a layerschange event.
        try { metrics.clearConsumerActiveLayer(c.id); } catch (_) {}
        try { c.close(); } catch (_) {}
      }
      if (deps.quotaEnforcer && tInfo._viewerIncremented) {
        req.log.info('WHEP decrementing viewer count');
        deps.quotaEnforcer.decrementViewers(arn, viewerSlot).catch(() => {});
      }
      // Clear the per-pod viewer-presence mark BEFORE we drop the
      // transport entry, so MeshPipeManager's next lookup correctly
      // sees that this pod no longer hosts a viewer for the arn. The
      // unmark is idempotent — safe to fire from both the DELETE
      // handler and the transport.observer.close path.
      //
      // We do NOT gate unmark on "last viewer for arn" — the cleanup
      // path doesn't know about peer WHEPs on the same pod for the
      // same arn. That's fine: the mark side runs on every WHEP open,
      // and a remaining viewer will re-mark on its next refresh tick
      // / next session. Worst case is a single fan-out drop until the
      // next mark, which is strictly better than a stuck-mark leak.
      if (deps.roomMembership && deps.nodeId && tInfo._roomMembershipMarked) {
        try {
          deps.roomMembership.unmarkPodHasViewerForArn(arn, deps.nodeId).catch((err) => {
            req.log.warn({ err: err && err.message }, 'WHEP roomMembership unmark failed (best-effort)');
          });
        } catch (err) {
          req.log.warn({ err: err && err.message }, 'WHEP roomMembership unmark threw (best-effort)');
        }
      }
      if (deps.transportManager) {
        deps.transportManager.transports.delete(tInfo.id);
      }
      // Withdraw the realtime viewer (see the addViewer site below the 201).
      //
      // Chained onto the add rather than fired beside it: addViewer is async
      // and this cleanup can run while it is still in flight (a DTLS failure
      // during the Redis round trip). Removing first and adding second would
      // leave the viewer in ViewerTracker's LOCAL cache, which the refresh
      // loop re-asserts every tick — a count that could only ever go up, on a
      // transport that is already gone.
      //
      // Best-effort throughout: nothing here can fail the teardown.
      if (deps.viewerTracker && tInfo._viewerId) {
        const viewerId = tInfo._viewerId;
        Promise.resolve(tInfo._viewerAdd)
          .catch(() => {})
          .then(() => deps.viewerTracker.removeViewer(arn, viewerId, 'whep'))
          .catch((err) => {
            req.log.warn({ err: err && err.message }, 'WHEP viewer-tracker remove failed (best-effort)');
          });
      }
      // hub#1236 — refresh per-arn fan-out gauge to reflect dropped
      // consumers. If the room has fully drained, clear the series so
      // SfuConsumerWiringSkew doesn't latch on a closed channel. The
      // per-(arn × pod × kind) gauge follows the same drain rule so dead
      // arns disappear from /metrics.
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
        // Re-sweep orphan-target count on session teardown — a viewer
        // drop may have just turned this arn into an orphan.
        metrics.setPipeOrphanTargets(
          computePipeOrphanTargets(deps.meshPipeManager, deps.transportManager)
        );
      } catch (_) {}
    };
    // Expose cleanup on the entry so the DELETE handler can call it
    // (rather than duplicating teardown + decrement, which is what
    // caused the double-decrement bug).
    tInfo._cleanupSession = cleanupSession;

    // Atomic CHECK-AND-INCR for the per-channel viewer counter (hub#1231).
    // Replaces the prior two-step (middleware GET + handler INCR) admission
    // gate. Under concurrent WHEPs at limit-1, the old pattern overshot the
    // cap because the GET-snapshot was always under-limit at check time and
    // every concurrent INCR landed. tryIncrementViewers collapses both into
    // a single Lua round-trip with internal DECR-on-reject — at-or-below
    // limit is hard.
    //
    // Ordering vs cleanupSession (audit C2 + W6): the cleanup is wired ~20
    // lines above this and gated on `_viewerIncremented`. On reject we DO
    // NOT set the flag (the Lua rolled the counter back inside the script),
    // so cleanupSession's decrement path stays no-op on reject teardown.
    //
    // Fail-open behavior: tryIncrementViewers returns admitted:true with
    // current:0 + error:<reason> on Redis disconnect or script error,
    // matching the prior fail-open semantics so transient Redis incidents
    // don't 429-storm legitimate viewers. We still set _viewerIncremented
    // in that case: the enforcer keeps renewing this viewer's entry, so it is
    // counted once Redis is back, and the release removes only this viewer.
    if (deps.quotaEnforcer && typeof deps.quotaEnforcer.tryIncrementViewers === 'function') {
      const limit = typeof req.viewerQuotaLimit === 'number' ? req.viewerQuotaLimit : 0;
      if (limit > 0) {
        try {
          const admission = await deps.quotaEnforcer.tryIncrementViewers(arn, limit, viewerSlot);
          if (!admission.admitted) {
            // Cap-bound rejection. cleanupSession is already wired, but
            // `_viewerIncremented` is still false so it won't issue a
            // spurious decrement when we close the transport on the way out.
            req.log.info({
              account: req.quotaAccount,
              current: admission.current, limit: admission.limit
            }, 'WHEP rejected — viewer limit exceeded');
            cleanupSession();
            return res.status(429)
              .set('Retry-After', '30')
              .type('text/plain')
              .send(`Viewer limit exceeded for this channel (${admission.current}/${admission.limit})`);
          }
          tInfo._viewerIncremented = true;
          if (admission.error) {
            // Fail-open admit on Redis blip — operators can correlate with
            // Redis health metrics via the structured log.
            req.log.warn({ err: admission.error }, 'WHEP viewer admission failed-open (Redis blip)');
          }
        } catch (err) {
          // Defensive — tryIncrementViewers already catches internally and
          // returns fail-open, but if a future refactor makes it throw we
          // preserve the prior fail-open behavior here too.
          req.log.warn({ err: err && err.message }, 'WHEP viewer increment threw (continuing)');
        }
      } else {
        // limit === 0 means unlimited (no env cap + no override). We still
        // bump the counter via the older incrementViewers so the per-channel
        // gauge stays accurate for analytics, matching prior behavior.
        try {
          await deps.quotaEnforcer.incrementViewers(arn, viewerSlot);
          tInfo._viewerIncremented = true;
        } catch (err) {
          req.log.warn({ err: err && err.message }, 'WHEP viewer increment failed (continuing)');
        }
      }
    } else if (deps.quotaEnforcer) {
      // Back-compat for callers wiring an older QuotaEnforcer (test rigs).
      try {
        await deps.quotaEnforcer.incrementViewers(arn, viewerSlot);
        tInfo._viewerIncremented = true;
      } catch (err) {
        req.log.warn({ err: err && err.message }, 'WHEP viewer increment failed (continuing)');
      }
    }

    // The transport can close while the admission above is in flight; its
    // cleanup then ran before the flag was set, so release the entry here.
    if (deps.quotaEnforcer && tInfo._viewerIncremented && tInfo._cleanedUp) {
      deps.quotaEnforcer.decrementViewers(arn, viewerSlot).catch(() => {});
    }

    // The mark itself fired earlier (right after channelStore.get; see
    // Wave 6 #81 fix). Here we propagate the marked-bit onto the
    // transport so the cleanup-path unmark only fires after a successful
    // mark, avoiding stray SREM of a key we never set.
    if (_earlyMembershipMarked && tInfo) {
      tInfo._roomMembershipMarked = true;
    }

    // Listen for transport state changes (hub#1033)
    // hub#1072: also fire keyframe requests on dtls='connected' so a
    // slow DTLS handshake (busy local cluster, IPv6 fallback, MTU probe
    // retry) doesn't miss the fixed 500/1500/3000ms PLI cadence below
    // and leave the viewer's decoder waiting for the next GOP boundary
    // (manifests as transient black-frame on remote tiles).
    if (tInfo.transport && tInfo.transport.observer) {
      tInfo.transport.observer.on('dtlsstatechange', (state) => {
        if (state === 'closed' || state === 'failed') {
          req.log.info({ dtlsState: state }, 'WHEP transport closed/failed');
          cleanupSession();
          return;
        }
        if (state === 'connected') {
          const videoConsumers = consumers.filter(c => c.kind === 'video');
          if (videoConsumers.length) {
            req.log.info({ videoConsumerCount: videoConsumers.length }, 'WHEP dtls=connected — firing PLI');
            for (const c of videoConsumers) {
              try { c.requestKeyFrame(); } catch (_) {}
            }
          }
        }
      });
    }

    // Watchdog: cleanup if transport stuck in 'connecting' for >60s (hub#1033)
    const watchdogTimer = setTimeout(() => {
      if (tInfo.transport && tInfo.transport.dtlsState === 'connecting') {
        req.log.warn('WHEP transport stuck in connecting state, cleaning up');
        try { tInfo.transport.close(); } catch (_) {}
        cleanupSession();
      }
    }, 60000);

    // Clear watchdog if session closes normally. Also drive cleanupSession
    // from observer.close — not every close path transitions dtlsState to
    // 'closed'/'failed' (e.g. router shutdown closes the transport directly,
    // a client that walks away without DELETE may trigger ICE consent
    // timeout that does not flip dtlsState). cleanupSession is idempotent
    // via the `_cleanedUp` flag, so it's safe to call from both paths.
    if (tInfo.transport && tInfo.transport.observer) {
      tInfo.transport.observer.once('close', () => {
        clearTimeout(watchdogTimer);
        cleanupSession();
      });
      // Closed before the listener existed (router gone, room torn down while
      // the admission was in flight): nothing else would release the viewer.
      if (tInfo.transport.closed) {
        clearTimeout(watchdogTimer);
        cleanupSession();
        return res.status(503).type('text/plain').send('transport closed during setup, please retry');
      }
    }

    // Request keyframes after DTLS completes. mediasoup sends an initial PLI
    // on consumer creation but the transport may not be connected yet (DTLS
    // handshake happens after the browser processes the answer). Fire additional
    // PLIs to ensure the decoder starts.
    //
    // PLUS a sustained PLI loop that keeps the decoder out of frozen-frame
    // state when a transient loss lands between natural keyframes. Without
    // it a stall holds the subscriber's last decoded frame until the
    // publisher's next GOP boundary (10s+, sometimes never).
    //
    // 2026-08-23 — that loop used to run for the LIFETIME of the consumer,
    // and it was the cause of the long-standing "first 10-15 seconds are
    // 2s smooth / 2s frozen" complaint. A forced keyframe is a large burst
    // of packets; on a connection whose jitter buffer and bandwidth
    // estimate have not yet settled the burst overruns and 20-25% of it is
    // lost (measured on loopback, where there is no real network). Nothing
    // then decodes until the NEXT forced keyframe 2s later — which arrives
    // into the same unsettled path and is lost again. The cadence of the
    // symptom was precisely the cadence of this timer. It "healed" after
    // 10-15s only because the path finally absorbed a burst intact.
    //
    // So the loop is now a RESCUE, not a tax: each tick asks mediasoup
    // whether that consumer has actually delivered bytes since the last
    // tick, and only starves get a PLI. Once every video consumer is
    // flowing the timer clears itself. It also gives up entirely after
    // WHEP_SUSTAINED_PLI_MAX_MS (default 30s) — a tile still black after
    // that long is not going to be rescued by more keyframe requests, and
    // the requests themselves are what keeps it broken.
    const videoConsumers = consumers.filter(c => c.kind === 'video');
    if (videoConsumers.length) {
      req.log.info({ videoConsumerCount: videoConsumers.length }, 'WHEP scheduling keyframe requests');
      const requestKeyFrames = () => {
        for (const c of videoConsumers) {
          if (c.closed) continue;
          try { c.requestKeyFrame(); } catch (_) {}
        }
      };
      // 2026-06-03 — tightened initial-burst cadence from 500/1500/3000ms
      // to 100/300/700/1500ms. Empirical: WHEP `b179b063` showed video
      // first_media at 1133ms while audio first_media was 108ms on the
      // SAME transport — the publisher's libvpx encoder took >500ms to
      // honor the PLI (publisher had been producing for 19s; this is NOT
      // a publisher-cold-start case). Tighter cadence covers the window
      // between the dtls=connected one-shot PLI (~+100ms) and the first
      // sustained-interval tick (+2s) where keyframes are otherwise gated
      // entirely on the publisher's GOP. Cost: 3 extra RTCP packets per
      // fresh consumer over 1.5s. The 1500ms entry stays as a backstop
      // in case the encoder's PLI throttle ate the earlier ones.
      setTimeout(requestKeyFrames, 100);
      setTimeout(requestKeyFrames, 300);
      setTimeout(requestKeyFrames, 700);
      setTimeout(requestKeyFrames, 1500);
      const baseIntervalMs = parseInt(process.env.WHEP_SUSTAINED_PLI_INTERVAL_MS, 10) || 2000;
      // hangout-N scaling. Per-transport PLI rate × per-channel transport
      // count scales O(N²) in a hangout (N subscribers × (N-1) video
      // consumers each). At N=5 with the flat 2s cadence that's
      // 20 PLI / 2s = 10 PLI/s in-channel — wasted RTCP packets and
      // forced keyframe pressure, no actual recovery benefit (mediasoup's
      // encoder throttles to ≤1 keyframe/s anyway). Back off cadence
      // linearly with per-transport video consumer count so the
      // in-channel PLI rate stays bounded regardless of N. Live-stream
      // (1 publisher → many subscribers) keeps the 2s cadence — only
      // the multi-publisher hangout topology widens the window.
      const intervalMs = computeSustainedPliInterval(baseIntervalMs, videoConsumers.length);
      // Recovery cadence. Measured 2026-08-23 with per-500ms inbound-rtp
      // sampling on both peers of a 2-person call:
      //
      //   a loss event lands (10-24 packets gone in one 500ms window),
      //   the subscriber then NACKs for 1.5-2s straight while the SFU
      //   ships 50-110KB of retransmissions that decode to ZERO frames,
      //   and playback only resumes on the next KEYFRAME.
      //
      // Recovery is always keyframe-shaped, never NACK-shaped, so the
      // useful thing to do on loss is ask for a keyframe FAST rather
      // than wait out the browser's retransmission phase. The old flat
      // 2s timer was the only thing ending these episodes, which is why
      // the symptom read as "2s frozen, 2s fine" for the first 10-15s
      // of every call.
      //
      // So: poll 4x faster than the old cadence, and request a keyframe
      // only for a consumer that is actually in trouble — its loss
      // counter moved, or nothing arrived at all. A healthy consumer
      // costs one stats read and no RTCP.
      //
      // Do NOT use "bytes moved" as the health signal: during these
      // episodes bytes move plenty — they are the retransmissions.
      const pollMs = Math.max(250, Math.round(intervalMs / 4));
      const lastLoss = new Map();
      const lastBytes = new Map();
      const startedAt = Date.now();
      const maxMs = parseInt(process.env.WHEP_SUSTAINED_PLI_MAX_MS, 10) || 30000;

      const stopSustainedPli = (reason) => {
        if (!tInfo._sustainedPliTimer) return;
        clearInterval(tInfo._sustainedPliTimer);
        tInfo._sustainedPliTimer = null;
        req.log.info({ reason, elapsedMs: Date.now() - startedAt }, 'WHEP sustained PLI loop stopped');
      };

      const rescueStarvedConsumers = async () => {
        if (Date.now() - startedAt > maxMs) {
          stopSustainedPli('max-duration');
          return;
        }
        for (const c of videoConsumers) {
          if (c.closed) continue;
          let loss = null;
          let bytes = null;
          try {
            const stats = await c.getStats();
            for (const st of stats) {
              if (typeof st.packetsLost === 'number') loss = (loss ?? 0) + st.packetsLost;
              if (typeof st.byteCount === 'number') bytes = (bytes ?? 0) + st.byteCount;
            }
          } catch (_) { /* stats unavailable — treat as unhealthy */ }

          const prevLoss = lastLoss.get(c.id);
          const prevBytes = lastBytes.get(c.id);
          if (loss !== null) lastLoss.set(c.id, loss);
          if (bytes !== null) lastBytes.set(c.id, bytes);

          const lostMore = loss !== null && prevLoss !== undefined && loss > prevLoss;
          const starved = bytes !== null && prevBytes !== undefined && bytes === prevBytes;
          if (!lostMore && !starved) continue;

          try { c.requestKeyFrame(); } catch (_) { /* closed */ }
        }
      };

      tInfo._sustainedPliTimer = setInterval(() => { void rescueStarvedConsumers(); }, pollMs);
      if (tInfo._sustainedPliTimer.unref) tInfo._sustainedPliTimer.unref();
    }

    // WHEP §4.4.1: strong entity-tag identifying the ICE session. Required for
    // the ICE-restart PATCH handler to validate If-Match preconditions. Stored
    // on the transport-manager entry so the PATCH side can read it back.
    const etag = '"' + crypto.randomBytes(8).toString('hex') + '"';
    const entry = deps.transportManager.transports.get(tInfo.id);
    if (entry) entry.etag = etag;

    req.log.info({ consumerCount: consumers.length }, 'WHEP response sent — 201');
    const whepHeaders = {
      'Content-Type': 'application/sdp',
      'Location': `/api/channels/${encodeURIComponent(arn)}/whep/${tInfo.id}`,
      'X-SFU-Node': process.env.NODE_ID || 'unknown',
      'ETag': etag,
    };
    res.status(201)
      .set('Content-Type', whepHeaders['Content-Type'])
      .set('Location', whepHeaders['Location'])
      .set('X-SFU-Node', whepHeaders['X-SFU-Node'])
      .set('ETag', whepHeaders['ETag'])
      .send(answerSdp);
    whepCommitted = true;
    recordWhep('success');

    // Count the realtime viewer.
    //
    // `addViewer` had exactly one caller — the HLS manifest poll — so a WHEP
    // audience was structurally uncounted and a viewer surface on
    // mode="realtime" reported the HLS number, which for a pure-WHEP
    // broadcast is zero. Same failure class as the confident zero this
    // module's viewer endpoint just stopped returning: a number that looks
    // measured and is not.
    //
    // Identity is the transport id, not the playback token: one live consumer
    // transport IS one realtime viewer, and it is unique per pod, so two tabs
    // sharing a token count twice (they are two streams) and a reconnect's
    // abandoned transport still decrements on its own reap rather than
    // withdrawing the session that replaced it.
    //
    // Announced AFTER the answer is on the wire, deliberately. Everything
    // that can throw in this handler has already run; a throw before this
    // point takes the 500 path, which does NOT call cleanupSession — a viewer
    // added earlier would then never be withdrawn and, being connection-
    // backed, would be re-asserted by the refresh loop for the life of the
    // pod. Counting costs the response nothing here.
    //
    // The `_cleanedUp` check closes the other end of that race: a transport
    // that already died during negotiation must not be announced at all.
    // The cluster viewer count (src/services/viewerCounts.js) counts committed
    // WHEP transports from the transport map each tick, one per viewer key:
    // the token identity when there is one (several tabs of one member count
    // once), else the playback token's viewer, else the transport itself.
    if (cEntry && !tInfo._cleanedUp) {
      cEntry.whepViewer = {
        key: tokenIds[0] || (playbackViewer && `viewer:${playbackViewer.viewerId}`) || `transport:${tInfo.id}`,
      };
    }
    if (deps.viewerTracker && typeof deps.viewerTracker.addViewer === 'function' && !tInfo._cleanedUp) {
      tInfo._viewerId = tInfo.id;
      tInfo._viewerAdd = Promise.resolve(
        deps.viewerTracker.addViewer(arn, tInfo._viewerId, 'whep')
      ).catch((err) => {
        req.log.warn({ err: err && err.message }, 'WHEP viewer-tracker add failed (best-effort)');
      });
    }

    // hub#1242 — promote the pending claim to a completed cache entry. A
    // retry arriving inside the TTL window replays this exact response —
    // including the ETag so the ICE-restart PATCH stays addressable —
    // without binding a second consumer transport.
    if (idempotency) {
      completeIdempotency({
        redis: idemRedis,
        scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key,
        bodyHash: idempotency.bodyHash,
        response: { status: 201, headers: whepHeaders, body: answerSdp },
        ttlMs: IDEMPOTENCY_TTL_MS,
      }).catch(() => {});
    }
  } catch (err) {
    // Admission control: pod is at MAX_TRANSPORTS_PER_POD. Bounce the viewer
    // with 503 + Retry-After so the LB binds them to a less-saturated pod.
    if (err && err.code === 'POD_AT_CAPACITY') {
      req.log.warn({ err: err.message }, 'WHEP rejected — pod at capacity');
      recordWhep('rejected_capacity');
      if (idempotency) {
        releaseIdempotency({ redis: idemRedis, scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key }).catch(() => {});
      }
      return res.status(503)
        .set('Retry-After', '5')
        .type('application/json')
        .send(JSON.stringify({ error: 'pod at capacity', retryAfter: 5 }));
    }
    recordWhep('server_error');
    req.log.error({ err: err.message, stack: err.stack }, 'WHEP failed — 500');
    if (!res.headersSent) res.status(500).type('text/plain').send(err.message);
    // hub#1242 — drop the pending marker so a legitimate retry isn't
    // blocked by 425 for the full TTL after a transient failure.
    if (idempotency) {
      releaseIdempotency({ redis: idemRedis, scope: idempotency.scope, arn: idempotency.arn, key: idempotency.key }).catch(() => {});
    }
  } finally {
    if (gateAcquired) deps.admissionGate.release();
    if (whepTInfo && !whepCommitted) abandonWhepTransport(deps, whepTInfo, req.log);
    recordWhep();
  }
  }];
};

module.exports.computeSustainedPliInterval = computeSustainedPliInterval;
module.exports.parsePreferLayer = parsePreferLayer;
module.exports.findProducerOfKind = findProducerOfKind;
module.exports.choosePublisherSession = choosePublisherSession;
