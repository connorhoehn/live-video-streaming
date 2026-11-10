// Stage discovery WebSocket endpoint (hub#146 G1 follow-up).
// Path: /api/channels/:arn/ws
//
// Consumed by @local-ivs/web-broadcast Stage SDK (web-broadcast-shim/, deprecated)
// and @connorhoehn/lvs-client (packages/lvs-client/src/discovery.js). Both open
// this socket after join() and expect producer.added / producer.removed /
// participant.left frames.
//
// Wire shape (JSON frames, one per ws.send):
//   client -> { type: 'subscribe-channel', channelArn, participantId, token,
//               lastEventId? }
//   server -> { type: 'subscribed', channelArn }
//   server -> { type: 'producer.added',  channelArn, eventId, producerId, ... }
//   server -> { type: 'producer.removed', channelArn, eventId, producerId, ... }
//   server -> { type: 'participant.left', channelArn, eventId, participantId, ... }
//   server -> { type: 'active-speaker.changed', channelArn, eventId, participantId|null, producerId|null, userId? }
//   server -> { type: 'audio.level', channelArn, eventId, levels: [{ participantId, producerId, volume, level }] }
//             (both live-only: never gap-replayed; see LIVE_ONLY_FRAME_TYPES)
//   server -> { type: 'viewer-count.changed', channelArn, occurredAt, viewerCount, approximate }
//             (live-only, pushed by this pod from src/services/viewerCounts.js
//             — at most one per channel per tick, only on change; a socket
//             is briefed with the current value right after `subscribed`)
//
// Resilience features (hub#1245):
//   - Server-side ws ping heartbeat (default 25s); clients that miss a pong
//     for the next interval are terminated, so stale browsers don't pin a
//     channel subscription forever.
//   - Per-arn ring buffer of recent fan-out frames. On `subscribe-channel`,
//     the client MAY pass its most recent observed eventId in `lastEventId`.
//     If the lastEventId was issued by THIS pod (nodeId prefix matches),
//     the server replays any buffered frames the client missed during the
//     reconnect gap. If the lastEventId came from a different pod (cross-
//     pod failover), gap-replay is skipped — the producer-state replay still
//     reconverges the discovery view.
//
// Auth: bearer JWT (RS256 via participantTokens / JWKS / HS256 fallback).
// Token's `arn` claim must match the channel arn in the URL path. Role is
// not gated here — both publishers and subscribers need discovery push.
//
// Close codes (also listed in docs/adopting-lvs.md, "Stage socket close
// codes"):
//   1001  the pod is draining (after a `server.going-away` frame)
//   4401  missing or invalid token on subscribe
//   4403  token for another channel, or a denylisted (kicked) participant
//         on subscribe
//   4410  the subscribed participant was kicked (denylisted) while
//         connected; sent on every pod holding one of their sockets. Do not
//         reconnect: the subscribe would be refused with 4403.
//
// Internally this attaches itself as a "socket"-shaped subscriber on
// StreamEventsHub. The hub calls subscriber.emit('stream-event', msg);
// the adapter flattens msg.data into the top-level frame so the shim's
// normalizeParticipant() can read participantId/producerId at the root.

const url = require('url');
const { WebSocketServer } = require('ws');
const { verifyAny } = require('../auth/bearerAuth');
const log = require('../log').child({ subsystem: 'stage-ws' });
const { traceContextFromHeader } = require('../middleware/traceContext');

const PATH_RE = /^\/api\/channels\/([^/]+)\/ws\/?$/;

// Close code for a subscribed socket whose participant was kicked.
const CLOSE_KICKED = 4410;

// Every WebSocketServer attach() has built in this process, so the pod
// drain can reach all stage sockets without threading the wss through
// app.js. Entries leave the set when their wss closes.
const attachedServers = new Set();

// Frame sent to every subscribed socket when the pod starts draining:
//   { type: 'server.going-away', reason: 'draining', reconnect: true,
//     retryAfterMs, occurredAt }
// Clients should re-open the stage socket and re-issue WHIP/WHEP; the
// load balancer has already taken this pod out of rotation, so the new
// connection lands on another pod.
const GOING_AWAY_FRAME_TYPE = 'server.going-away';

// Defaults — overridable via env. Math.max(1, ...) guards against 0/negative
// values without imposing a production-shaped floor; operators picking
// extreme values is their problem (and tests need small numbers).
const REPLAY_BUFFER_SIZE = Math.max(
  1,
  parseInt(process.env.STAGE_WS_REPLAY_BUFFER_SIZE, 10) || 200
);
const REPLAY_BUFFER_TTL_MS = Math.max(
  1,
  parseInt(process.env.STAGE_WS_REPLAY_BUFFER_TTL_MS, 10) || 5 * 60 * 1000
);
// Live-only frames from the active-speaker observers
// (src/managers/ActiveSpeakerManager.js). They describe "now": a replayed
// audio level or stale dominant speaker is wrong, and at ~2 frames/s per
// speaking room they would push every producer.added out of the replay
// buffer within minutes. Not buffered for gap-replay; a subscribing socket
// is briefed with the current dominant speaker instead.
const LIVE_ONLY_FRAME_TYPES = new Set(['audio.level', 'active-speaker.changed']);

// Pushed straight to this pod's sockets by the viewer-count aggregator, not
// through StreamEventsHub: every pod reads the same cluster total, so a hub
// emit would deliver each change once per pod.
const VIEWER_COUNT_FRAME_TYPE = 'viewer-count.changed';

function viewerCountFrame(arn, update) {
  return JSON.stringify({
    type: VIEWER_COUNT_FRAME_TYPE,
    channelArn: arn,
    occurredAt: update.occurredAt || new Date().toISOString(),
    viewerCount: update.viewerCount,
    approximate: Boolean(update.approximate),
  });
}

const PING_INTERVAL_MS = Math.max(
  1,
  parseInt(process.env.STAGE_WS_PING_INTERVAL_MS, 10) || 25 * 1000
);

function parseUrl(reqUrl) {
  const u = url.parse(reqUrl, true);
  const m = u.pathname && u.pathname.match(PATH_RE);
  if (!m) return null;
  return { arn: decodeURIComponent(m[1]), query: u.query };
}

// True when an event's participantId belongs to `selfId` — either an exact
// match, or a sub-pid like `${selfId}:screen` that the SAME browser tab
// published as a second track. Mirrors whep.js _matchesExcluded so the
// discovery push and WHEP filtering agree on what counts as "self".
function _eventBelongsToSelf(participantId, selfId) {
  if (!selfId || typeof participantId !== 'string') return false;
  if (participantId === selfId) return true;
  if (participantId.startsWith(selfId + ':')) return true;
  return false;
}

// Build the flat wire frame from a hub message. Pure — used for both live
// fan-out and replay so the shapes are guaranteed identical.
function _toWireFrame(msg) {
  const data = msg.data || {};
  return Object.assign(
    {
      type: msg.type,
      channelArn: msg.channelArn,
      occurredAt: msg.occurredAt,
      ...(msg.eventId ? { eventId: msg.eventId } : {}),
      ...(msg.sourceNodeId ? { sourceNodeId: msg.sourceNodeId } : {}),
    },
    data
  );
}

// Parse an eventId of form `<nodeId>:<seq>` into its parts. Returns
// { nodeId, seq } or null if the id isn't comparable for gap-replay (e.g.
// single-pod-mode bare numeric id, or malformed).
function _parseEventId(eventId) {
  if (typeof eventId !== 'string' || eventId.length === 0) return null;
  const idx = eventId.lastIndexOf(':');
  if (idx <= 0 || idx === eventId.length - 1) {
    // Bare numeric (no nodeId prefix — single-pod / test mode).
    const seq = Number(eventId);
    if (Number.isFinite(seq)) return { nodeId: null, seq };
    return null;
  }
  const nodeId = eventId.slice(0, idx);
  const seq = Number(eventId.slice(idx + 1));
  if (!Number.isFinite(seq)) return null;
  return { nodeId, seq };
}

// Per-arn replay buffer factory. The buffer is a simple array of
// { at, eventId, msg } records, capped by size+TTL. Insertion is O(1)
// amortized (shift on overflow); replay is O(N) scan from oldest. N is
// bounded by REPLAY_BUFFER_SIZE so this is fine in practice.
function _createBufferRegistry() {
  const buffers = new Map(); // arn -> [{at, eventId, msg}]
  const seenIds = new Map(); // arn -> Set<eventId>  (de-dup across multi-subscriber emits)

  function _evictExpired(buf, seen) {
    const cutoff = Date.now() - REPLAY_BUFFER_TTL_MS;
    while (buf.length > 0 && buf[0].at < cutoff) {
      const dropped = buf.shift();
      seen.delete(dropped.eventId);
    }
  }

  function append(arn, msg) {
    if (!msg || !msg.eventId) return;
    let buf = buffers.get(arn);
    let seen = seenIds.get(arn);
    if (!buf) {
      buf = [];
      buffers.set(arn, buf);
      seen = new Set();
      seenIds.set(arn, seen);
    }
    // De-dup — multiple WS subscribers emit the same msg; we only want one
    // buffer entry per eventId.
    if (seen.has(msg.eventId)) return;
    seen.add(msg.eventId);
    buf.push({ at: Date.now(), eventId: msg.eventId, msg });
    while (buf.length > REPLAY_BUFFER_SIZE) {
      const dropped = buf.shift();
      seen.delete(dropped.eventId);
    }
    _evictExpired(buf, seen);
  }

  // Return frames the client is missing. Returns [] if the lastEventId is
  // not comparable (cross-pod or malformed) or no frames are newer.
  function frameSince(arn, lastEventId, localNodeId) {
    const buf = buffers.get(arn);
    if (!buf || buf.length === 0) return [];
    const parsed = _parseEventId(lastEventId);
    if (!parsed) return [];
    // Cross-pod failover: client's lastEventId came from a different pod.
    // We can't compare seqs across pods (independent counters), so skip
    // gap-replay and let producer-state replay reconverge.
    if (parsed.nodeId !== localNodeId) return [];
    _evictExpired(buf, seenIds.get(arn));
    const out = [];
    for (const entry of buf) {
      const ep = _parseEventId(entry.eventId);
      if (ep && ep.nodeId === localNodeId && ep.seq > parsed.seq) {
        out.push(entry.msg);
      }
    }
    return out;
  }

  function size(arn) {
    const buf = buffers.get(arn);
    return buf ? buf.length : 0;
  }

  return { append, frameSince, size };
}

// Adapt a raw `ws` connection to the socket.io-shaped interface that
// StreamEventsHub.emit() expects (sock.emit('stream-event', msg)).
// Flattens msg.data into the top-level JSON frame.
//
// `selfId` (optional) — the subscribing participant's own pid. When set, the
// adapter drops stream-events whose payload describes that participant (or a
// sub-pid like `${selfId}:screen`). Without this filter, a publisher who also
// opens the discovery WS receives `producer.added` for their OWN tracks and
// the shim attempts to auto-subscribe to itself — Chrome accepts the WHEP,
// mediasoup's canConsume() refuses, and the m-line drops (the same self-
// subscribe trap the WHEP excludeParticipantId param already mitigates).
function makeHubSubscriber(ws, arn, selfId) {
  return {
    arn,
    emit(_event, msg) {
      if (ws.readyState !== 1) return; // OPEN

      // Self-filter participant.* events — the hub fans out to all
      // subscribers on the arn, and a client must not tear itself down
      // on its own participant.left echo. producer.added/removed ARE
      // delivered to self (2026-08-21): lvs-client's isSelfId branch
      // depends on the echo to learn its own producerIds — without it,
      // _localProducerIds stays empty on fresh sessions and every
      // camera-off / mute PATCH silently queues forever, so peers keep
      // rendering live video after the sender disabled the camera.
      // active-speaker.changed is delivered to self too: the speaker's own
      // client must agree with everyone else about who is featured.
      const data = msg.data || {};
      if (selfId && _eventBelongsToSelf(data.participantId, selfId)
          && msg.type !== 'producer.added' && msg.type !== 'producer.removed'
          && msg.type !== 'active-speaker.changed'
          && msg.type !== 'participant.publish-revoked' && msg.type !== 'participant.publish-granted') return;

      try { ws.send(JSON.stringify(_toWireFrame(msg))); } catch (_) { /* */ }
    },
  };
}

// Subscriber that exists solely to populate the replay buffer. Marked
// `_isInternal: true` so StreamEventsHub.subscriberCount (operator-facing)
// doesn't count it as a real WS client. Registered lazily per arn on first
// WS subscribe; never unsubscribed for the life of the WS server, so the
// buffer can serve a reconnect that arrives during an arn-quiet window
// (no live WS subscribers).
function _makeBufferSubscriber(arn, bufferRegistry) {
  return {
    arn,
    _isInternal: true,
    emit(_event, msg) {
      if (msg && LIVE_ONLY_FRAME_TYPES.has(msg.type)) return;
      bufferRegistry.append(arn, msg);
    },
  };
}

function attach(httpServer, { streamEventsHub, roomManager, transportManager, sessionStore, nodeId, denyList, viewerCounts }) {
  if (!streamEventsHub) {
    throw new Error('stageWsServer.attach: streamEventsHub is required');
  }
  if (!roomManager) {
    log.warn('stageWsServer.attach: roomManager not provided — late-joiner replay disabled');
  }
  if (!sessionStore) {
    // Wave 5: cross-tab ownership arbitration relies on sessionStore's
    // Redis SETNX. Without it, every tab is treated as `isOwner: true`
    // — backward-compat with pre-Wave-5 clients that don't read isOwner.
    log.warn('stageWsServer.attach: sessionStore not provided — cross-tab ownership arbitration disabled');
  }
  // Local pod id — needed so we can compare a client's lastEventId nodeId
  // prefix against our own. Falls back to the hub's nodeId (set in
  // setClusterAdapter) when not passed explicitly.
  const localNodeId = nodeId || streamEventsHub._nodeId || null;

  // Server-side active speaker / audio levels: TransportManager observes
  // its local audio producers and needs somewhere to send the frames. The
  // hub fans them out to this pod's stage sockets and cluster-wide.
  const activeSpeakers = transportManager && transportManager.activeSpeakers;
  if (activeSpeakers && typeof activeSpeakers.setSink === 'function') {
    activeSpeakers.setSink((arn, type, data) => streamEventsHub.emit(arn, type, data));
  }

  const wss = new WebSocketServer({ noServer: true });
  attachedServers.add(wss);
  wss.on('close', () => attachedServers.delete(wss));
  const bufferRegistry = _createBufferRegistry();
  // arn -> Set<ws> of subscribed sockets, for the viewer-count push.
  const subscribedByArn = new Map();
  if (viewerCounts && typeof viewerCounts.addSink === 'function') {
    const removeSink = viewerCounts.addSink({
      arns: () => subscribedByArn.keys(),
      push: (arn, update) => {
        const sockets = subscribedByArn.get(arn);
        if (!sockets || sockets.size === 0) return;
        const frame = viewerCountFrame(arn, update);
        for (const ws of sockets) {
          if (ws.readyState !== ws.OPEN) continue;
          try { ws.send(frame); } catch (_) { /* closing */ }
        }
      },
    });
    wss.on('close', () => removeSink());
  }
  // arn -> internal buffer subscriber. Registered on first WS subscribe to
  // that arn; never released — so a reconnect that arrives during a quiet
  // window (no live WS clients) still finds buffered frames.
  const bufferSubscribers = new Map();
  function ensureBufferSubscriber(arn) {
    if (bufferSubscribers.has(arn)) return;
    const sub = _makeBufferSubscriber(arn, bufferRegistry);
    bufferSubscribers.set(arn, sub);
    streamEventsHub.subscribe(arn, sub);
  }

  httpServer.on('upgrade', (req, socket, head) => {
    const parsed = parseUrl(req.url);
    if (!parsed) return; // not for us — let other upgrade handlers (chat) try
    // hub#1233 — bind a per-connection child logger at upgrade time so the
    // traceparent / requestId arrive WITH the subscribe frame, not after
    // it. WSG injects `traceparent` on its outbound upgrade headers; for
    // direct callers we synthesize one so every stage-ws log row carries
    // a correlation id.
    const trace = traceContextFromHeader(
      req.headers && req.headers.traceparent,
      { baseLog: log, fields: { arn: parsed.arn } }
    );
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req, {
        arn: parsed.arn,
        traceparent: trace.traceparent,
        requestId: trace.requestId,
        connLog: trace.log,
      });
    });
  });

  // Heartbeat sweep — terminate stale clients, then ping the survivors.
  // The browser auto-responds to ping frames with pong (no app code needed
  // on the client). Node clients via `ws` do the same.
  const heartbeatTimer = setInterval(() => {
    for (const ws of wss.clients) {
      if (ws.isAlive === false) {
        log.info({ arn: ws._stageArn }, 'terminating stale ws (missed pong)');
        try { ws.terminate(); } catch (_) { /* */ }
        continue;
      }
      ws.isAlive = false;
      try { ws.ping(); } catch (_) { /* */ }
    }
  }, PING_INTERVAL_MS);
  // Don't hold the event loop open just for the heartbeat — the http server
  // closing should let the process exit cleanly during tests.
  if (heartbeatTimer.unref) heartbeatTimer.unref();
  // Tear down the interval when the wss is shut down, so closing the server
  // doesn't leak the timer reference.
  wss.on('close', () => clearInterval(heartbeatTimer));

  // A kick (denylist add for arn + id) closes that person's open stage
  // sockets for the channel. The denylist fans each add out to every pod
  // (src/services/denyList.js), so every pod closes its own sockets — the
  // same path DenyListWatcher takes for media transports.
  if (denyList && typeof denyList.subscribe === 'function') {
    const unsubscribeDenyList = denyList.subscribe((event) => {
      if (!event || event.action !== 'add' || !event.arn || !event.participantId) return;
      closeKickedSockets(event).catch((err) => {
        log.warn({ err: err && err.message, arn: event.arn }, 'closing kicked stage sockets failed');
      });
    });
    wss.on('close', () => unsubscribeDenyList());
  }

  async function closeKickedSockets({ arn, participantId, reason }) {
    const verified = new Set();
    let closed = 0;
    for (const ws of wss.clients) {
      if (ws._stageArn !== arn || !Array.isArray(ws._stageIdentities)) continue;
      if (!ws._stageIdentities.includes(participantId)) continue;
      for (const id of ws._stageTokenIdentities || []) verified.add(id);
      try { ws.send(JSON.stringify({ type: 'error', code: 403, message: 'participant denylisted' })); } catch (_) { /* */ }
      try { ws.close(CLOSE_KICKED, 'kicked'); closed += 1; } catch (_) { /* already closing */ }
    }
    if (closed === 0) return;
    log.info({ arn, participantId, sockets: closed, reason }, 'closed stage sockets of a kicked participant');
    // As DenyListWatcher does for transports: deny the other identities the
    // kicked token carries, so a re-minted token under a new per-call
    // participantId is still refused. Only verified token claims, never the
    // id a subscribe frame chose. A `:screen` kick names a screen share, not
    // a person, and is not extended.
    if (participantId.endsWith(':screen') || typeof denyList.add !== 'function') return;
    verified.delete(participantId);
    for (const id of verified) {
      try {
        await denyList.add(arn, id, { reason: reason || 'denylist' });
      } catch (err) {
        log.warn({ err: err && err.message, arn, id }, 'denylist identity extension failed');
      }
    }
  }

  wss.on('connection', (ws, req, ctx) => {
    const { arn } = ctx;
    let connLog = ctx.connLog || log.child({ arn });
    let subscriber = null;
    let subscribedArn = null;
    let authed = false;

    // Heartbeat bookkeeping per-ws — fresh sockets are alive; pong refreshes
    // the flag; the sweep above terminates anything still false at the next
    // tick.
    ws.isAlive = true;
    ws._stageArn = arn;
    ws.on('pong', () => { ws.isAlive = true; });

    const closeWith = (code, reason) => {
      try { ws.close(code, reason); } catch (_) { /* */ }
    };

    ws.on('message', async (raw) => {
      let msg;
      try { msg = JSON.parse(raw.toString()); }
      catch { return; }

      if (msg.type !== 'subscribe-channel') {
        // Future-proof: ignore unknown frames rather than dropping the connection.
        return;
      }

      if (authed) {
        // Idempotent re-subscribe to the same arn is a no-op; cross-arn
        // re-subscribes are not supported on a single socket.
        return;
      }

      const token = msg.token;
      if (!token) {
        try { ws.send(JSON.stringify({ type: 'error', code: 401, message: 'missing token' })); } catch (_) {}
        return closeWith(4401, 'unauthorized');
      }

      let payload;
      try {
        payload = await verifyAny(token);
      } catch {
        try { ws.send(JSON.stringify({ type: 'error', code: 401, message: 'invalid token' })); } catch (_) {}
        return closeWith(4401, 'unauthorized');
      }

      // payload.arn === '*' is the ADMIN_TOKEN wildcard set by verifyAny —
      // accepts any arn (local-dev escape hatch, see bearerAuth.js header).
      if (payload.arn !== '*' && payload.arn !== arn) {
        try { ws.send(JSON.stringify({ type: 'error', code: 403, message: 'arn mismatch' })); } catch (_) {}
        return closeWith(4403, 'forbidden');
      }

      // Identities this socket answers to for kicks: every identity the token
      // carries (mid, participantId, sub — a re-minted token keeps mid/sub)
      // and the id the frame claims. Recorded before the denylist check so a
      // kick that lands while the check is in flight still closes it.
      const tokenIds = [];
      for (const id of [payload.mid, payload.participantId, payload.sub]) {
        if (typeof id === 'string' && id.trim() && !tokenIds.includes(id)) tokenIds.push(id);
      }
      const ids = [...tokenIds];
      if (typeof msg.participantId === 'string' && msg.participantId.trim() && !ids.includes(msg.participantId)) {
        ids.push(msg.participantId);
      }
      ws._stageIdentities = ids;
      ws._stageTokenIdentities = tokenIds;

      // Kicked participants (src/services/denyList.js, keyed by arn + id)
      // may not resubscribe. Fail-open on a store error, as WHIP/WHEP do.
      if (denyList && denyList.connected && typeof denyList.isDenied === 'function') {
        let denied = false;
        try {
          for (const id of ids) {
            if (await denyList.isDenied(arn, id)) { denied = true; break; }
          }
        } catch (e) {
          connLog.warn({ err: e && e.message }, 'denylist check failed (fail-open)');
        }
        if (denied) {
          connLog.warn('stage ws subscribe rejected — participant denylisted');
          try { ws.send(JSON.stringify({ type: 'error', code: 403, message: 'participant denylisted' })); } catch (_) {}
          return closeWith(4403, 'denylisted');
        }
      }
      // Kicked (and closed) while the check above was in flight.
      if (ws.readyState !== ws.OPEN) return;

      const selfId = (msg.participantId && typeof msg.participantId === 'string')
        ? msg.participantId
        : null;
      // Wave 5: prefer JWT `mid` claim (deterministic memberId) over the
      // legacy `participantId` for cross-tab ownership arbitration. selfId
      // stays as the legacy per-tab key used in producer-replay self-filter.
      const memberId = payload.mid || selfId;
      const userId = payload.sub || null;
      authed = true;
      ws._stageSubscribed = true;
      subscribedArn = arn;
      subscriber = makeHubSubscriber(ws, arn, selfId);
      // Ensure the per-arn buffer subscriber exists BEFORE we subscribe the
      // WS client. Same arn, single internal subscriber, lives forever.
      ensureBufferSubscriber(arn);
      streamEventsHub.subscribe(arn, subscriber);
      if (!subscribedByArn.has(arn)) subscribedByArn.set(arn, new Set());
      subscribedByArn.get(arn).add(ws);
      // hub#1233 — once subscriber identity is established, fold it into
      // connLog so producer-replay + close logs carry the same shape as
      // every other per-session record.
      connLog = connLog.child({
        participantId: selfId,
        ...(memberId !== selfId ? { memberId } : {}),
        ...(userId ? { userId } : {}),
        role: payload.role,
      });
      connLog.info('subscribed');

      // Wave 5: server-arbitrated cross-tab ownership. When sessionStore
      // is wired AND the token carries a memberId, claim the per-member
      // owner lock via Redis SETNX. The first tab wins; sibling tabs of
      // the same userId become `isOwner: false` silent observers.
      // Backward-compat: clients that don't read isOwner just treat
      // themselves as the owner — the realtime-modules-v0.11.1 path is
      // unchanged.
      let isOwner = true;
      let ownerClientId = null;
      const ownerClaimClientId = `${selfId}::${Date.now().toString(36)}::${Math.random().toString(36).slice(2, 8)}`;
      if (sessionStore && sessionStore.connected && memberId) {
        try {
          const claim = await sessionStore.claimOwner(arn, memberId, ownerClaimClientId);
          isOwner = Boolean(claim.acquired);
          ownerClientId = claim.ownerClientId || null;
        } catch (err) {
          connLog.warn({ err: err.message }, 'owner-claim failed (defaulting to isOwner=true)');
        }
      }

      // v3.1 (Agent 2 audit, Option C) — atomic ProducerSet snapshot
      // folded into the `subscribed` ack. Removes the race window
      // where a client opens the WS, starts publishing in parallel,
      // and issues WHEPs against a not-yet-replayed peer list. With
      // the snapshot inline, `subscribed` is a true barrier the client
      // waits on before any WHEP.
      //
      // The post-ack `producer.added` replay below remains for two
      // reasons: (1) gap-replay from a prior session uses lastEventId,
      // (2) older lvs-client versions still drive subscription off
      // those events. We can drop the duplicate when all consumers
      // have moved to snapshot-based discovery.
      const subscribedSnapshot = [];
      if (roomManager && typeof roomManager.getRoomProducers === 'function') {
        try {
          const existing = roomManager.getRoomProducers(arn, selfId);
          for (const p of existing) {
            // Same self-filter as the legacy per-frame replay path:
            // a publisher's own primary + ':screen' sub-pid shouldn't
            // appear in their own snapshot.
            if (selfId && typeof p.participantId === 'string'
                && p.participantId.startsWith(selfId + ':')) continue;
            let state;
            const liveProd = transportManager
              && typeof transportManager.getProducer === 'function'
              && transportManager.getProducer(p.id);
            if (liveProd && liveProd.appData && liveProd.appData.state) {
              state = liveProd.appData.state;
            }
            // dtlsState is the load-bearing signal for "can this
            // peer be consumed yet" — the FE can hold WHEP issuance
            // for not-yet-ready peers, or issue + retry on 425.
            const tInfo = transportManager
              && typeof transportManager.getTransportForProducer === 'function'
              && transportManager.getTransportForProducer(p.id);
            const dtlsState = tInfo && tInfo.transport ? tInfo.transport.dtlsState : null;
            subscribedSnapshot.push({
              producerId: p.id,
              participantId: p.participantId,
              kind: p.kind,
              ...(p.displayName ? { displayName: p.displayName } : {}),
              ...(p.attributes ? { attributes: p.attributes } : {}),
              ...(p.userId ? { userId: p.userId } : {}),
              ...(state ? { state } : {}),
              ...(dtlsState ? { dtlsState } : {}),
            });
          }
        } catch (e) {
          connLog.warn({ err: e.message }, 'subscribed-snapshot enumeration failed (will fall back to per-frame replay)');
        }
      }

      try {
        ws.send(JSON.stringify({
          type: 'subscribed',
          channelArn: arn,
          ...(memberId ? { memberId } : {}),
          ...(userId ? { userId } : {}),
          isOwner,
          // v3.1 — atomic peer-list snapshot. Older clients ignore
          // unknown fields; new clients use this to issue WHEPs
          // without waiting for the per-frame replay stream.
          producers: subscribedSnapshot,
        }));
      } catch (_) { /* */ }

      // Fan a member.owner.changed event so other tabs (including the
      // current one's siblings) hear the assignment via the bus.
      //
      // Gated on payload.mid being present — i.e., a Wave 5+ token. Legacy
      // tokens (no mid claim) don't trigger this emit so the eventId
      // sequence stays stable for older replay-buffer consumers.
      if (payload.mid) {
        try {
          streamEventsHub.emit(arn, 'member.owner.changed', {
            memberId,
            ...(userId ? { userId } : {}),
            ownerClientId,
            // participantId aliased so legacy listeners (web-broadcast-shim)
            // can still see which tab is the owner without speaking the new
            // mid vocabulary.
            participantId: selfId,
          });
        } catch (_) { /* defensive */ }
      }

      // Who is featured right now, for a socket that joins mid-call. Only
      // known when the speaker publishes on this pod (where the observers
      // run); otherwise the next change frame arrives over the hub.
      if (activeSpeakers && typeof activeSpeakers.getDominantSpeaker === 'function') {
        const speaker = activeSpeakers.getDominantSpeaker(arn);
        if (speaker) {
          try {
            ws.send(JSON.stringify({
              type: 'active-speaker.changed',
              channelArn: arn,
              occurredAt: new Date().toISOString(),
              ...speaker,
            }));
          } catch (_) { /* */ }
        }
      }

      // The audience size, for a socket that joins between changes.
      const viewerCount = viewerCounts && typeof viewerCounts.current === 'function'
        ? viewerCounts.current(arn) : null;
      if (viewerCount && ws.readyState === ws.OPEN) {
        try { ws.send(viewerCountFrame(arn, viewerCount)); } catch (_) { /* */ }
      }

      // Release the owner lock on disconnect — sibling tab can take over.
      ws.once('close', () => {
        if (sessionStore && sessionStore.connected && memberId && isOwner) {
          sessionStore.releaseOwner(arn, memberId, ownerClaimClientId).catch(() => undefined);
        }
      });

      // Gap-replay: if the client carried a lastEventId from a prior
      // session on this same pod, replay any frames they missed during the
      // reconnect gap. Apply the same self-filter as live fan-out so a
      // publisher reconnecting never sees its own buffered frames.
      const lastEventId = typeof msg.lastEventId === 'string' ? msg.lastEventId : null;
      if (lastEventId) {
        const missed = bufferRegistry.frameSince(arn, lastEventId, localNodeId);
        let replayed = 0;
        for (const m of missed) {
          const data = m.data || {};
          if (selfId && _eventBelongsToSelf(data.participantId, selfId)) continue;
          try {
            ws.send(JSON.stringify(_toWireFrame(m)));
            replayed += 1;
          } catch (_) { /* */ }
        }
        if (replayed > 0) {
          log.info({ arn, replayed, lastEventId }, 'replayed buffered frames to reconnecting client');
        } else {
          log.info({ arn, lastEventId, bufferSize: bufferRegistry.size(arn) },
            'no gap-replay frames (cross-pod, malformed, or no gap)');
        }
      }

      // Replay existing producer state so late joiners discover publishers
      // that started BEFORE their subscribe. Without this, the second-to-join
      // browser sees "1 in call" (only itself) while the first-to-join
      // correctly sees "2 in call" — asymmetric because the SFU only
      // delivered events post-subscribe by default.
      if (roomManager && typeof roomManager.getRoomProducers === 'function') {
        try {
          // RoomManager.getRoomProducers only does strict equality for
          // excludeParticipantId. Post-filter here so that a publisher who
          // owns both `${selfId}` (camera) and `${selfId}:screen` (screen-
          // share) producers does NOT receive a replayed producer.added
          // for their own screen-share. Matches the live-event filter in
          // makeHubSubscriber.
          const existing = roomManager.getRoomProducers(arn, selfId);
          let replayed = 0;
          for (const p of existing) {
            if (selfId && typeof p.participantId === 'string'
                && p.participantId.startsWith(selfId + ':')) continue;
            try {
              // Producer-state envelope on replay — late-joiners see the
              // CURRENT mute / state without waiting for a fresh PATCH.
              let state;
              const liveProd = transportManager
                && typeof transportManager.getProducer === 'function'
                && transportManager.getProducer(p.id);
              if (liveProd && liveProd.appData && liveProd.appData.state) {
                state = liveProd.appData.state;
              }
              ws.send(JSON.stringify({
                type: 'producer.added',
                channelArn: arn,
                occurredAt: new Date().toISOString(),
                producerId: p.id,
                participantId: p.participantId,
                kind: p.kind,
                ...(p.displayName ? { displayName: p.displayName } : {}),
                ...(p.attributes ? { attributes: p.attributes } : {}),
                ...(p.userId ? { userId: p.userId } : {}),
                isPiped: false,
                ...(state ? { state } : {}),
              }));
              replayed += 1;
            } catch (_) { /* */ }
          }
          if (replayed > 0) {
            connLog.info({ replayed }, 'replayed existing producers to late joiner');
          }
        } catch (e) {
          connLog.warn({ err: e.message }, 'producer replay failed');
        }
      }
    });

    ws.on('close', () => {
      if (subscriber && subscribedArn) {
        streamEventsHub.unsubscribe(subscribedArn, subscriber);
        const sockets = subscribedByArn.get(subscribedArn);
        if (sockets) {
          sockets.delete(ws);
          if (sockets.size === 0) subscribedByArn.delete(subscribedArn);
        }
      }
      connLog.info('disconnect');
    });
    ws.on('error', (e) => connLog.error({ err: e.message }, 'ws error'));
  });

  return wss;
}

/**
 * Tell every subscribed stage socket on this pod to reconnect elsewhere.
 * Sockets stay open — they keep receiving producer.removed /
 * participant.left while peers leave — until closeAllForDrain().
 *
 * @param {object} [opts]
 * @param {number} [opts.retryAfterMs=1000] - Hint for the client's reconnect delay.
 * @returns {number} sockets notified
 */
function notifyGoingAway({ retryAfterMs = 1000 } = {}) {
  const frame = JSON.stringify({
    type: GOING_AWAY_FRAME_TYPE,
    reason: 'draining',
    reconnect: true,
    retryAfterMs,
    occurredAt: new Date().toISOString(),
  });
  let sent = 0;
  for (const wss of attachedServers) {
    for (const ws of wss.clients) {
      if (!ws._stageSubscribed || ws.readyState !== ws.OPEN) continue;
      try { ws.send(frame); sent += 1; } catch (_) { /* socket going away anyway */ }
    }
  }
  if (sent > 0) log.info({ sockets: sent }, 'drain: sent server.going-away to stage sockets');
  return sent;
}

/**
 * Close every stage socket with 1001 (Going Away). Called at the end of
 * the drain wait, before the HTTP server closes — server.close() does
 * not end upgraded sockets.
 *
 * @returns {number} sockets closed
 */
function closeAllForDrain() {
  let closed = 0;
  for (const wss of attachedServers) {
    for (const ws of wss.clients) {
      try { ws.close(1001, 'server going away'); closed += 1; } catch (_) { /* already closing */ }
    }
  }
  return closed;
}

module.exports = {
  attach,
  notifyGoingAway,
  closeAllForDrain,
  GOING_AWAY_FRAME_TYPE,
  VIEWER_COUNT_FRAME_TYPE,
  CLOSE_KICKED,
  parseUrl,
  // Exposed for tests; internal otherwise.
  _parseEventId,
  _createBufferRegistry,
  _toWireFrame,
};
