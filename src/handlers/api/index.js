// Central API router that mounts all sub-routers
const express = require('express');
const router = express.Router();
// Per-route body parsers. There is deliberately NO app-level express.json()
// (a global parser consumes the body first and silently disables every
// route-level {limit} cap — body-parser skips when req._body is set), so
// every body-reading route/mount below attaches one of these explicitly.
// jsonBody (32kb) is for mediasoup signaling payloads (rtpCapabilities /
// rtpParameters run 10–20KB); jsonBodySmall (4kb) is for everything else.
// Oversize → 413, malformed → 400, both classified + counted by the
// bodyErrorHandler mounted last in src/app.js.
const jsonBody = express.json({ limit: '32kb' });
const jsonBodySmall = express.json({ limit: '4kb' });
const path = require('path');
const log = require('../../log').child({ subsystem: 'api' });
const { createIceServersHandler } = require('../../api/ice-servers');
const adminAuth = require('../../auth/adminAuth');
const opsAuth = require('../../auth/opsAuth');
const bearerAuthFactory = require('../../auth/bearerAuth');
const { LVS_OWNER_NODE_HEADER, LVS_LEASE_EXPIRES_HEADER } = require('../../utils/constants');
const { sampleProcessCpu: sampleCpuRate } = require('../../utils/cpuRate');

// Import individual API route handlers
const createProducerTransport = require('../../api/transports/createProducerTransport');
const createConsumerTransport = require('../../api/transports/createConsumerTransport');
const connectTransport = require('../../api/transports/connectTransport');
const consume = require('../../api/transports/consume');

// Legacy /api/pipe-transports/* routes and /api/transports/produce were
// pre-WHIP debug-era surfaces (mesh fan-out done by HTTP). Removed (hub#1007 +
// followup cleanup). Cross-pod fan-out now rides MeshPipeManager + dcore
// PeerMessaging exclusively; WHIP/WHEP own the producer/consumer surfaces.

const cleanupAdmin = require('../../api/admin/cleanup');
const quotasAdmin = require('../../api/admin/quotas');
const keysAdmin = require('../../api/admin/keys');

const createRoom = require('../../api/rooms/createRoom');
const joinRoom = require('../../api/rooms/joinRoom');
const getRoomInfo = require('../../api/rooms/getRoomInfo');
const deleteRoom = require('../../api/rooms/deleteRoom');

const getStats = require('../../api/stats/getStats');

const createStream = require('../../api/streams/createStream');
const getStreams = require('../../api/streams/getStreams');

// Admin: channel reaper (ghost-channel cleanup; complements the lifecycle
// fix at TransportManager._attachAutoCleanup).
const channelsAdmin = require('../../api/admin/channels');

// Admin: cross-pod channel diagnose endpoint. Aggregates /api/diag across
// every pod for a given arn so operators can debug cross-pod media failures
// in one curl.
const diagnoseAdmin = require('../../api/admin/diagnose');

// Admin: DisconnectParticipant + DisconnectChatUser (IVS-parity moderation).
// Each is mounted as a single DELETE route — they're not a sub-router because
// they share the same /admin/channels prefix as channelsAdmin and would need
// careful ordering to coexist as routers.
const { disconnectParticipant, disconnectChatUser } = require('../../api/admin/disconnect');

// Admin: per-transport disconnect (hub#1249 server-side revocation).
const { disconnectSession } = require('../../api/admin/disconnect-session');

// JWKS endpoint — publishes RS256 public keys so external services
// (platform-api, websocket-gateway) can verify SFU-minted participant tokens.
const jwksHandler = require('../../api/jwks');
// Prometheus scrape target — text-format /api/metrics.
// metricsMiddleware is the extracted factory; the legacy src/api/metrics.js
// handler is kept for reference but no longer mounted (see route below).
const metricsMiddleware = require('../../observability/metricsMiddleware');
const getProducers = require('../../api/producers/index');

// Debug state snapshot
const debugState = require('../../api/debug/state');
const debugAggregate = require('../../api/debug/aggregate');
const debugClusterMembership = require('../../api/debug/cluster-membership');
const debugIceConfig = require('../../api/debug/ice-config');
const debugPlacement = require('../../api/debug/placement');
const debugSingletons = require('../../api/debug/singletons');

// Proxy + cluster snapshot (dashboard observability)
const proxyHandler = require('../../api/proxy');
const clusterSnapshot = require('../../api/cluster/snapshot');
const clusterSingletons = require('../../api/cluster/singletons');

// Channels sub-router (WHIP, WHEP, chat, HLS, etc.)
const channelsRouter = require('../../api/channels/index');
const eventSubscriptionsRouter = require('../../api/event-subscriptions');
const callsRouter = require('../../api/calls/index');

// IVS GetStream + StopStream parity (Wave 7 hub — VNL drop-in coverage, G10)
const { getStream, stopStream } = require('../../api/channels/stream-actions');

// IVS CreateRoom stub (Wave 8 / audit finding #3) — VNL replenish-pool.ts reads
// response.arn; chat rooms are implicit on LVS so this just mints an ARN.
const createChatRoom = require('../../api/chat-rooms/create');

// IVS CreateStage (Wave 8 / audit finding #2) — VNL replenish-pool.ts hot path.
// Wraps a new LVS channel in the IVS Stage envelope:
//   response.stage.arn, response.stage.endpoints.whip, response.stage.endpoints.events.
const createStage = require('../../api/stages/create');

// Cross-repo drift fix (AUDIT-CROSS-REPO-2026-06-13 #3) — re-derive composedUrl
// from the current cluster's LVS_BROWSER_URL at playback-token time so platform-api
// does not serve a stale URL stored in DDB before a hostname/prefix change.
const composedUrlHandler = require('../../api/recordings/composed-url');

// Sessions alias layer — Path B VNL→LVS gateway cutover.
// Cognito JWT is wired per-route inside sessionsRouter on the 3 lifecycle
// endpoints (POST /, /:id/join, /:id/end). The /sessions mount is doubled
// below: sessionsRouter handles the lifecycle 3, the channels router
// instance is re-mounted at /sessions to alias the rest (WHIP, WHEP,
// recording state, chat, clips, taps, …) using channels' native per-route
// auth (stream key + admin token + playback) — NOT Cognito.
const sessionsRouter = require('../../api/sessions/index');
const cognitoAuth = require('../../middleware/cognito-auth');

/**
 * Mount the channel-routing surface on the parent api router. Adds:
 *   - GET /api/route/:arn         — RouteResponse for the channel's owning pod.
 *                                   Auth: admin token OR stream key (permissive
 *                                   read-only routing lookup mirrors the
 *                                   permissive auth on /api/channels/:arn).
 *   - GET /api/cluster/topology   — TopologyResponse listing every alive
 *                                   peer with its browserUrl + iceTcpAddress
 *                                   + ownedChannels count. Auth: admin only.
 *
 * Both endpoints respect `If-None-Match` against their ETag and return 304
 * on match so dashboard pollers don't pay JSON-serialize on every tick.
 *
 * @param {express.Router} parentRouter
 * @param {object} deps  - The dependencies bag mounted at /api. Requires
 *                         `deps.channelRouter` (the ChannelRouter primitive
 *                         constructed in app.initializeCluster()) and
 *                         `deps.channelStore` for existence-check.
 */
function mountRoutingHandlers(parentRouter, deps) {
  const channelStore = deps.channelStore;

  // Permissive auth: admin token bypasses everything; otherwise stream-key
  // OR JWT scoped to this arn. Same shape as the WHIP/WHEP fallback so a
  // publisher can ask "where am I going?" with the same credentials that
  // got them the WHIP URL in the first place.
  const streamKeyAuth = channelStore
    ? bearerAuthFactory(channelStore)({ allowStreamKey: true, allowJwt: true })
    : null;
  const routePermissiveAuth = async (req, res, next) => {
    const adminToken = process.env.ADMIN_TOKEN;
    if (adminToken) {
      const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
      if (m && m[1].trim() === adminToken) {
        req.authMode = 'admin';
        return next();
      }
    }
    if (streamKeyAuth) return streamKeyAuth(req, res, next);
    return res.status(401).json({ error: 'admin token required' });
  };

  // GET /api/route/:arn — returns the RouteResponse for the owning pod.
  parentRouter.get('/route/:arn', routePermissiveAuth, async (req, res) => {
    const arn = decodeURIComponent(req.params.arn);
    const channelRouter = deps.channelRouter;
    if (!channelRouter) {
      return res.status(503).json({ error: 'channel router not initialized' });
    }
    // Existence-check via channelStore — distinguishes "channel never existed"
    // (404) from "channel exists but has no live owner pod" (503). Without
    // this split, every client that asks for a deleted ARN gets a confusing
    // 503/Retry-After and keeps hammering forever.
    if (channelStore) {
      try {
        const ch = await channelStore.get(arn);
        if (!ch) return res.status(404).json({ error: 'channel not found' });
      } catch (err) {
        // ChannelStore not connected — fall through to the owner-lookup
        // path; resolveRoute will 503 if no owner is available.
      }
    }
    const route = channelRouter.resolveRoute(arn);
    if (!route) {
      return res.status(503).json({ error: 'no owner pod available' });
    }
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch && ifNoneMatch === route.etag) {
      res.set('ETag', route.etag);
      return res.status(304).end();
    }
    res.set('ETag', route.etag);
    res.set(LVS_OWNER_NODE_HEADER, route.ownerNodeId);
    res.set(LVS_LEASE_EXPIRES_HEADER, route.leaseExpiresAt);
    return res.status(200).json(route);
  });

  // GET /api/cluster/topology — admin-only cluster view.
  // getTopology() is now async because the load-summary enrichment reads
  // peerLoadGossip via a 5s-cached Redis fan-out; first call in a cache
  // window pays the gossip read (typically <50ms at ~10 pods), subsequent
  // calls within the window are sync-fast (Map lookup + JSON.stringify).
  parentRouter.get('/cluster/topology', adminAuth, async (req, res) => {
    const channelRouter = deps.channelRouter;
    if (!channelRouter) {
      return res.status(503).json({ error: 'channel router not initialized' });
    }
    let topology;
    try {
      topology = await channelRouter.getTopology();
    } catch (err) {
      return res.status(500).json({ error: 'topology build failed', detail: err.message });
    }
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch && ifNoneMatch === topology.etag) {
      res.set('ETag', topology.etag);
      return res.status(304).end();
    }
    res.set('ETag', topology.etag);
    return res.status(200).json(topology);
  });
}

module.exports = (dependencies) => {
  // Auth-bypass startup warn — LVS_AUTH_BYPASS=true is dev-only.
  // Log at warn level so it appears in shared / staging envs where operators
  // might not notice the flag was left on (audit finding #5 follow-up).
  if (process.env.LVS_AUTH_BYPASS === 'true') {
    log.warn('AUTH BYPASS ENABLED (LVS_AUTH_BYPASS=true) — never set in shared envs');
    // LVS_AUTH_BYPASS is a genuine trap: it reads like "auth is off", but it
    // is consulted ONLY by cognito-auth.js, which gates the sessions router.
    // Every bearerAuth-guarded route (channels, playback-tokens, …) is
    // untouched by it. With ADMIN_TOKEN also unset, the admin wildcard in
    // bearerAuth.js:65 can never fire, so a service-to-service call falls
    // through to RS256 verification and 403s with "invalid credentials" —
    // which platform-api's playback-token proxy surfaced to the browser as
    // a bare 502. GET /api/channels is louder about the same cause
    // ("server misconfigured: ADMIN_TOKEN unset"). Say so at boot.
    if (!process.env.ADMIN_TOKEN) {
      log.warn('LVS_AUTH_BYPASS is set but ADMIN_TOKEN is NOT — the bypass does NOT cover bearerAuth routes; service-to-service calls (playback-tokens, /api/channels) will 403/500. Set ADMIN_TOKEN.');
    }
  }

  // Channel routing surface — /api/route/:arn + /api/cluster/topology.
  // Mounted EARLY so the static `/route/:arn` path can't be shadowed by a
  // later wildcard mount (admin/channels uses a routes object so :arn
  // parsing is local — safe — but defensive ordering keeps the contract
  // stable as new mounts are added).
  mountRoutingHandlers(router, dependencies);

  // Mount channels API. The router instance is also re-mounted under
  // /sessions further down to alias the channel surface for platform-api
  // consumers — keep ONE instance so rate-limiter state + middleware
  // closures are shared (two instances would double rate-limit budgets
  // and split metrics).
  const channelsRouterInstance = channelsRouter(dependencies);
  router.use('/channels', channelsRouterInstance);

  // IVS GetStream + StopStream (Wave 7 / G10 consumer audit).
  // Mounted AFTER channelsRouterInstance so the /channels sub-router's
  // OWNED_PATTERNS middleware doesn't intercept these routes (stream-actions
  // intentionally reads/writes local pod state without ownership redirect).
  //
  //   GET  /api/channels/:arn/stream       — GetStream equivalent
  //   POST /api/channels/:arn/stream/stop  — StopStream equivalent
  //
  // The :arn parameter here is URL-decoded inside the handler; these paths
  // are NOT in the OWNED_PATTERNS list in channels/index.js so they bypass
  // the per-WHIP redirect middleware.
  router.get('/channels/:arn/stream', getStream(dependencies));
  router.post('/channels/:arn/stream/stop', express.json({ limit: '4kb' }), stopStream(dependencies));

  // Admin: channel reaper for ghost-channel cleanup
  router.use('/admin/channels', channelsAdmin(dependencies));

  // Admin: cross-pod channel state aggregator (debug)
  router.use('/admin/diagnose', diagnoseAdmin(dependencies));

  // Admin: DisconnectParticipant / DisconnectChatUser (IVS Stages + Chat parity).
  // Mounted as discrete routes — they share /admin/channels/:arn/ prefix with
  // the channels reaper but at different sub-paths.
  router.delete('/admin/channels/:arn/participants/:participantId', disconnectParticipant(dependencies));
  router.delete('/admin/channels/:arn/chat-users/:userId', disconnectChatUser(dependencies));
  // hub#1249 — per-transport surgical disconnect (reactive revocation).
  router.post('/admin/channels/:arn/sessions/:transportId/disconnect', jsonBodySmall, disconnectSession(dependencies));

  // JWKS — public keys for participant-token verification by external services.
  // Mounted at /api/.well-known/jwks.json (so it lives under the same /api prefix
  // as the rest of the channel/token API).
  router.get('/.well-known/jwks.json', jwksHandler());

  // Admin cleanup sub-router — /api/admin/cleanup/{dry-run,nodes,recordings,all}.
  // Was defined at src/api/admin/cleanup.js but never mounted (same pattern as
  // /api/metrics K1 fix). Surfaced by validate-full-lifecycle.sh step 11.
  router.use('/admin/cleanup', jsonBodySmall, cleanupAdmin(dependencies));

  // Admin per-tenant quota overrides (Block 23) — /api/admin/quotas/*.
  // Reads/writes Redis hashes that the QuotaEnforcer consults at runtime,
  // letting operators give one customer a 100-stream allowance while another
  // gets 10 without restarting pods.
  router.use('/admin/quotas', jsonBodySmall, quotasAdmin(dependencies));

  // Admin JWT signing key rotation (ROADMAP F7 close-out) — POST /api/admin/
  // keys/rotate generates a new RS256 keypair, promotes it to active, and
  // keeps the prior kid in JWKS for KEY_GRACE_PERIOD seconds (default 1h)
  // so already-minted tokens remain verifiable through the transition.
  router.use('/admin/keys', keysAdmin());

  // Lifecycle drain — k8s preStop hook hits this to flip the draining
  // flag BEFORE SIGTERM. Effects: WHIP/WHEP handlers immediately 503 new
  // traffic (LB drops the pod from rotation within seconds), but
  // existing transports keep running. The actual graceful shutdown
  // (RecordingManager.activeCount() poll + ownership.releaseAll() +
  // cluster.signalLeaving()) happens later when SIGTERM arrives.
  //
  // Idempotent — calling twice is safe; second call is a no-op. Auth-
  // gated via OPS_TOKEN (lifecycle drain is a mutating ops action — a
  // leaked ADMIN_TOKEN must not allow pod drain). Falls back to ADMIN_TOKEN
  // when OPS_TOKEN is unset for backward-compat. The preStop curl injects
  // the appropriate token from the pod env.
  router.post('/admin/lifecycle/drain', opsAuth, (req, res) => {
    try {
      const lifecycle = require('../../cluster/lifecycle');
      if (!lifecycle.isDraining()) {
        // Use the lifecycle module's state directly — we don't want to run
        // gracefulShutdown() here (it polls + waits + tries to close
        // workers). The preStop is "just flip the flag fast"; SIGTERM
        // drives the real shutdown.
        lifecycle.markDraining();
      }
      res.json({ ok: true, draining: true });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // Prometheus text-format scrape target. metricsMiddleware() reads directly
  // from the shared prom-client Registry (src/observability/metrics.js +
  // cluster-metrics.js). Default mode: no auth, no cache — identical
  // observable behavior to the previous inline handler.
  // See .agent/METRICS-ENGINE-PHASE2-2026-06-13.md § H2-C.
  router.get('/metrics', metricsMiddleware({}));

  // Global event subscriptions (IVS EventBridge equivalent)
  router.use('/event-subscriptions', eventSubscriptionsRouter(dependencies));

  // Voice calling API
  router.use('/calls', jsonBodySmall, callsRouter(dependencies));

  // IVS CreateRoom stub (Wave 8 / audit finding #3).
  // VNL replenish-pool.ts calls CreateRoomCommand and reads response.arn.
  // Chat rooms are implicit on LVS (every channel has a WS at /api/channels/:arn/ws);
  // this endpoint mints an ARN and returns the IVS CreateRoom envelope without
  // persisting any state.  Auth: opsAuth (same tier as other mutating ops endpoints).
  router.post('/chat-rooms', opsAuth, express.json({ limit: '4kb' }), createChatRoom());

  // IVS CreateStage (Wave 8 / audit finding #2) — VNL replenish-pool.ts blocker.
  // Wraps a new LVS channel in the IVS Stage envelope so VNL pool-replenishment
  // can read response.stage.arn / .endpoints.whip / .endpoints.events.
  // Auth: opsAuth (mutating — creates a channel).
  router.post('/stages', opsAuth, express.json({ limit: '16kb' }), createStage(dependencies));

  // GET /api/recordings/:id/composed-url-current?arn=<channelArn>
  // Cross-repo drift fix (AUDIT-CROSS-REPO-2026-06-13 #3).
  // Re-derives the composed MP4 playback URL from the CURRENT LVS_BROWSER_URL
  // so platform-api can serve a fresh URL at playback-token time instead of the
  // potentially stale URL persisted in DDB when the recording.completed webhook
  // was originally received (before a hostname rotation / path-prefix change).
  // Auth: admin token OR stream-key / participant JWT.
  router.get('/recordings/:id/composed-url-current', ...composedUrlHandler(dependencies));

  // Sessions lifecycle (Path B VNL→LVS gateway cutover) — POST /, /:id/join,
  // /:id/end. Cognito JWT validation is wired per-route INSIDE this router
  // via the `cognitoAuth` dep so only the lifecycle 3 are gated; the
  // channel-shape alias mounted directly below uses its own per-route auth.
  // LVS_AUTH_BYPASS=true bypasses Cognito validation in non-production
  // environments for local development.
  router.use('/sessions', sessionsRouter({ ...dependencies, cognitoAuth }));

  // Channels alias under /sessions — same handler instance as /api/channels.
  // Lets platform-api consumers speak "session" vocabulary against IVS-shape
  // routes (GET /api/sessions/<arn>, POST /api/sessions/<arn>/whip,
  // GET /api/sessions/<arn>/recording, etc.) without learning the
  // /api/channels/* URL form. Falls through after the sessions router
  // above handles its 3 lifecycle endpoints.
  router.use('/sessions', channelsRouterInstance);

  // Router RTP capabilities
  router.get('/router-rtp-capabilities', (req, res) => {
    res.json(dependencies.router.rtpCapabilities);
  });

  // Health check endpoint — minimal public probe used by k8s readiness/liveness.
  // Returns only nodeId + status so unauthenticated kubelet probes cannot read
  // transport counts, CPU%, memory%, PID, or connection info (audit finding #5).
  // Full system metrics are at GET /api/health/detailed (adminAuth required).
  router.get('/health', (req, res) => {
    const nodeId = req.nodeId || process.env.NODE_ID || 'unknown';
    res.json({ nodeId, status: 'ok', timestamp: new Date().toISOString() });
  });

  // Detailed health — full system metrics behind adminAuth.
  // Replaces the old unauthenticated /api/health payload (audit finding #5).
  // Admin UI + monitoring dashboards should use this endpoint.
  router.get('/health/detailed', adminAuth, (req, res) => {
    const nodeId = req.nodeId || process.env.NODE_ID || 'unknown';
    try {
      // Percent of one core since the previous sample — not the cumulative
      // CPU seconds ×100 it used to be (src/utils/cpuRate.js).
      const cpuRate = sampleCpuRate();
      const memUsage = process.memoryUsage();
      const memPercent = (memUsage.heapUsed / memUsage.heapTotal) * 100;
      const connections = dependencies.peerManager
        ? dependencies.peerManager.getActivePeerCount()
        : 0;
      const routerInfo = dependencies.router
        ? { id: dependencies.router.id, closed: dependencies.router.closed }
        : null;
      const transportCounts = dependencies.transportManager
        ? {
            producers: dependencies.transportManager.getProducerCount(),
            consumers: dependencies.transportManager.getConsumerCount(),
            transports: dependencies.transportManager.getTransportCount(),
          }
        : {};
      res.json({
        nodeId,
        status: 'healthy',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
        cpu: cpuRate.percent,
        cpuWindowMs: cpuRate.windowMs,
        memory: Math.round(memPercent * 100) / 100,
        connections,
        router: routerInfo,
        transports: transportCounts,
        system: {
          platform: process.platform,
          version: process.version,
          pid: process.pid,
          memoryUsage: memUsage,
        },
      });
    } catch (err) {
      log.error({ err: err.message }, 'health/detailed assembly error');
      res.status(503).json({
        nodeId,
        status: 'unhealthy',
        reason: err.message,
        timestamp: new Date().toISOString(),
      });
    }
  });

  // SFU node registration (from signaling server).
  // Auth-gated (opsAuth): an unauthenticated caller could register a fake node
  // and poison the cluster's alive-node list — audit finding #4.
  router.post('/register-sfu', opsAuth, jsonBodySmall, (req, res) => {
    const { nodeId, port, capabilities } = req.body;
    
    dependencies.metricsManager.addSfuNode(nodeId, {
      port,
      capabilities,
      connections: 0,
      status: 'active'
    });
    
    console.log(`✅ SFU Node registered: ${nodeId} on port ${port}`);
    
    // Broadcast to monitoring dashboard if websocket available
    if (dependencies.webSocketHandler) {
      dependencies.webSocketHandler.broadcastToAll('sfu-registered', { nodeId, port, capabilities });
    }
    
    res.json({ success: true, nodeId });
  });

  // Smart SFU node selection for multi-node streaming.
  // Auth-gated (opsAuth): exposes cluster topology and load; also allows a
  // caller to influence routing by passing excludeNodes — audit finding #5.
  router.post('/select-sfu-node', opsAuth, jsonBodySmall, (req, res) => {
    try {
      const { excludeNodes = [] } = req.body;
      const aliveNodes = dependencies.clusterAdapter.getAliveNodes();
      const candidates = aliveNodes
        .filter((n) => !excludeNodes.includes(n.nodeId))
        .sort((a, b) => a.load - b.load);

      if (candidates.length === 0) {
        return res.status(503).json({ error: 'No SFU nodes available' });
      }

      const selected = candidates[0];
      res.json({
        nodeId: selected.nodeId,
        host: selected.host,
        port: selected.port,
      });
    } catch (error) {
      console.error('Error selecting SFU node:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Deprecation middleware for legacy endpoints (hub#1044)
  const deprecationWarning = (endpoint, replacement) => (req, res, next) => {
    log.warn({ endpoint, replacement, ip: req.ip }, 'DEPRECATED: Legacy endpoint used');
    res.set('Warning', `299 - "Deprecated: Use ${replacement} instead. This endpoint will be removed in a future release."`);
    next();
  };

  // Modern transport endpoints
  router.post('/transports/producer', jsonBody, createProducerTransport(dependencies));
  router.post('/transports/consumer', jsonBody, createConsumerTransport(dependencies));
  router.post('/transports/connect', jsonBody, connectTransport(dependencies));
  router.post('/transports/consume', jsonBody, consume(dependencies));

  // (Legacy /api/transports/produce and /api/pipe-transports/* routes removed
  //  with the mesh-pipe HTTP fan-out path — see import block above.)

  // Room management endpoints (DEPRECATED - hub#1044)
  router.get('/rooms', deprecationWarning('/rooms', '/api/channels'), (req, res) => {
    try {
      const rooms = dependencies.roomManager.getAllRooms();
      res.json(rooms);
    } catch (error) {
      console.error('Error getting rooms:', error);
      res.status(500).json({ error: error.message });
    }
  });
  router.post('/rooms/create', deprecationWarning('/rooms/create', 'POST /api/channels'), jsonBodySmall, createRoom(dependencies));
  router.post('/rooms/join', deprecationWarning('/rooms/join', '/api/channels/:arn/whip or /whep'), jsonBodySmall, joinRoom(dependencies));
  router.get('/rooms/:roomId', deprecationWarning('/rooms/:roomId', 'GET /api/channels/:arn'), getRoomInfo(dependencies));
  router.delete('/rooms/:roomId', deprecationWarning('/rooms/:roomId', 'DELETE /api/channels/:arn'), deleteRoom(dependencies));

  // Statistics endpoints — auth-gated (adminAuth).
  // These expose per-metric counters (room count, transport count, producers,
  // consumers) which map directly to cluster topology state. Audit finding #5.
  router.get('/stats', adminAuth, getStats(dependencies));
  router.get('/stats/node', adminAuth, (req, res) => {
    const metrics = dependencies.metricsManager.getMetrics();
    res.json(metrics.nodeStats);
  });

  // Live counts, the same numbers /api/stats reports — MetricsManager's
  // transportStats counters are never incremented, so this route used to
  // answer 0 while transports were open.
  router.get('/stats/transport', adminAuth, (req, res) => {
    res.json(getStats.liveTransportStats(dependencies.transportManager));
  });

  router.get('/stats/router', adminAuth, (req, res) => {
    const metrics = dependencies.metricsManager.getMetrics();
    res.json(metrics.routerStats);
  });

  // Node information endpoint — auth-gated (adminAuth).
  // Returns memory, uptime, stream/transport/producer/consumer counts.
  // Audit finding #5: unauthenticated info-disclosure.
  router.get('/info', adminAuth, (req, res) => {
    const metrics = dependencies.metricsManager.getMetrics();
    const streams = dependencies.streamManager || dependencies.roomManager || new Map();

    res.json({
      nodeId: dependencies.metricsManager.nodeId,
      port: dependencies.metricsManager.port,
      uptime: process.uptime(),
      memory: process.memoryUsage(),
      streams: streams.size || 0,
      rooms: dependencies.roomManager?.size || 0,
      transports: metrics.transportStats?.total || 0,
      producers: metrics.transportStats?.producers || 0,
      consumers: metrics.transportStats?.consumers || 0,
      timestamp: new Date().toISOString(),
    });
  });

  // Stream management endpoints (DEPRECATED - hub#1044)
  router.post('/streams/create', deprecationWarning('/streams/create', 'POST /api/channels/:arn/whip'), jsonBodySmall, createStream(dependencies.streams, dependencies.metricsManager));
  router.get('/streams', deprecationWarning('/streams', 'GET /api/channels'), getStreams(dependencies));

  // Producer management endpoints — auth-gated (adminAuth).
  // Exposes active producer list with participantId + roomId + streamId.
  // Audit finding #5: unauthenticated participant enumeration.
  router.get('/producers', adminAuth, getProducers(dependencies));

  // Cluster node discovery.
  // Auth-gated (adminAuth): returns pod IPs / hostnames for every cluster
  // member — full pod enumeration without auth is audit finding #2.
  router.get('/nodes', adminAuth, async (req, res) => {
    const nodeId = dependencies.nodeId || process.env.NODE_ID || 'unknown';
    const seen = new Map();

    // Source 1: distributed-core gossip membership
    if (dependencies.clusterAdapter) {
      for (const n of dependencies.clusterAdapter.getAliveNodes()) {
        const id = n.id || n.nodeId;
        if (id && !seen.has(id)) seen.set(id, { id, nodeId: id, host: n.host || n.address, port: n.port || 3001, self: id === nodeId });
      }
    }

    // Source 2: coordination façade (Redis-backed)
    if (dependencies.coordination && dependencies.coordination.isConnected()) {
      try {
        const members = await dependencies.coordination.getMembers();
        for (const m of members) {
          const id = m.id || m.nodeId;
          if (id && !seen.has(id)) seen.set(id, { id, nodeId: id, host: m.host, port: m.port || 3001, self: id === nodeId });
        }
      } catch (_) {}
    }

    // Source 3: redisMesh directly
    if (dependencies.redisMesh && dependencies.redisMesh.connected) {
      try {
        const members = await dependencies.redisMesh.getActiveNodes();
        for (const m of members) {
          const id = m.id || m.nodeId;
          if (id && !seen.has(id)) seen.set(id, { id, nodeId: id, host: m.host, port: m.port || 3001, self: id === nodeId });
        }
      } catch (_) {}
    }

    // Ensure self is always present
    if (!seen.has(nodeId)) {
      seen.set(nodeId, { id: nodeId, nodeId, host: process.env.POD_IP || '127.0.0.1', port: parseInt(process.env.PORT) || 3001, self: true });
    }

    res.json([...seen.values()]);
  });

  // ICE servers config for WebRTC clients. See src/api/ice-servers.js for
  // the full env contract — short version: when LVS_TURN_URL +
  // LVS_TURN_STATIC_SECRET are set we mint per-request time-bound TURN
  // credentials (coturn use-auth-secret), so browsers relay media through
  // coturn instead of dialing the mediasoup pod's announced IP directly.
  router.get('/ice-servers', createIceServersHandler({ log }));

  // Endpoint discovery for multi-pod load balancing.
  // Auth-gated (adminAuth): exposes pod host + port — audit finding #3.
  router.get('/endpoints', adminAuth, (req, res) => {
    const nodeId = dependencies.nodeId || process.env.NODE_ID || 'unknown';
    const port = parseInt(process.env.PORT) || 3001;
    const host = process.env.POD_IP || 'localhost';
    res.json([{
      nodeId,
      url: `http://${host}:${port}`,
      connections: 0,
      self: true
    }]);
  });

  // Full pipeline state snapshot (one curl to see everything).
  // Auth-gated: exposes participant IDs, transport states, and room topology.
  // Wave 7 Stream 1.1 — previously "no auth required" (info-disclosure fix).
  router.get('/debug/state', adminAuth, debugState(dependencies));
  // Raw distributed-core membership snapshot (statuses + lastSeen + metadata).
  // Auth-gated: exposes cluster topology (IP addresses, gossip ports, peer IDs).
  router.get('/debug/cluster-membership', adminAuth, debugClusterMembership(dependencies));
  // Aggregated state from all cluster nodes.
  // Auth-gated: fans out to every pod's /debug/state — doubly sensitive.
  router.get('/debug/aggregate', adminAuth, debugAggregate(dependencies));

  // ICE / mediasoup listenInfo + announcedAddress diagnostic. First port
  // of call when a publisher reports "DTLS never completes" — distinguishes
  // misconfigured announcedAddress / kubectl port-forward UDP gaps / pod
  // IP NAT from real network-path failures. See ice-config.js header.
  // Auth-gated: exposes DTLS/ICE configuration details.
  router.get('/debug/ice-config', adminAuth, debugIceConfig(dependencies));

  // ADR-003 placement decision counter snapshot — diagnose claim redirects,
  // stampede suppression firing rate, and per-pod ring state in one curl.
  // Auth-gated: exposes internal placement strategy state.
  router.get('/debug/placement', adminAuth, debugPlacement(dependencies));

  // Singleton leadership snapshot — shows current LeasedKVLock holder +
  // lease expiry for each singleton group (recording-gc, channel-reaper, etc.).
  // Auth-gated: exposes pod identity and lease state.
  router.get('/debug/singletons', adminAuth, debugSingletons(dependencies));

  // Diagnostic: dump live transport/consumer/producer state (hub#1040)
  // Returns { webRtc: [...], pipe: [...] } — pipe transports surface
  // bytesRecv/bytesSent so cross-pod debugging can distinguish ingress
  // failure (publisher's WebRtc bytesRecv=0) from pipe failure (publisher
  // has bytes but pipe.bytesSent on source pod is 0) from egress failure
  // (pipe arrived on remote pod but the local Consumer doesn't forward).
  // Auth-gated: exposes DTLS/ICE state, participant IDs, producer/consumer IDs.
  // Wave 7 Stream 1.1 — previously unauthenticated (info-disclosure fix).
  router.get('/diag', adminAuth, async (req, res) => {
    const tm = dependencies.transportManager;

    async function dumpTransport(id, info) {
      const t = info.transport;
      const consumers = [];
      const producers = [];
      if (t.appData && t.appData.producers) {
        for (const p of t.appData.producers.values()) {
          producers.push({ id: p.id, kind: p.kind, paused: p.paused });
        }
      }
      if (t.appData && t.appData.consumers) {
        for (const c of t.appData.consumers.values()) {
          consumers.push({ id: c.id, kind: c.kind, paused: c.paused, producerPaused: c.producerPaused });
        }
      }
      let stats = null;
      try { stats = await t.getStats(); } catch (_) {}
      return {
        id,
        type: info.type,
        iceState: t.iceState,
        dtlsState: t.dtlsState,
        producerCount: producers.length,
        consumerCount: consumers.length,
        producers,
        consumers,
        bytesRecv: stats?.[0]?.bytesReceived,
        bytesSent: stats?.[0]?.bytesSent,
      };
    }

    const webRtc = [];
    for (const [id, info] of tm.transports) {
      webRtc.push(await dumpTransport(id, info));
    }

    // PipeTransport state is the missing piece for cross-pod debugging.
    // Each entry includes the remote node ID, the pipe transport's
    // iceState/dtlsState, and bytesRecv/bytesSent — the four numbers you
    // actually need to localize a cross-pod media failure.
    const pipe = [];
    if (tm.pipeTransports && typeof tm.pipeTransports.entries === 'function') {
      for (const [id, info] of tm.pipeTransports) {
        const t = info.transport || info;
        let stats = null;
        try { stats = await t.getStats(); } catch (_) {}
        pipe.push({
          id,
          remoteNodeId: info.remoteNodeId || info.destNode || info.sourceNode || null,
          // PipeTransports use SCTP/RTP but report similar state fields
          tuple: t.tuple || null,
          srtpParameters: t.srtpParameters ? 'present' : 'absent',
          bytesRecv: stats?.[0]?.bytesReceived,
          bytesSent: stats?.[0]?.bytesSent,
        });
      }
    }

    res.json({ webRtc, pipe });
  });

  // WebSocket client count
  router.get('/clients', (req, res) => {
    const clientCount = dependencies.webSocketHandler ? 
      dependencies.webSocketHandler.getClientCount() : 0;
    res.json({ count: clientCount });
  });

  // Peer management endpoints
  router.get('/peers', (req, res) => {
    const peers = dependencies.peerManager.getAllPeers();
    res.json(peers);
  });

  // Auth-gated (adminAuth): exposes per-peer connection stats — audit finding #3.
  router.get('/peers/stats', adminAuth, (req, res) => {
    const stats = dependencies.peerManager.getConnectionStats();
    res.json(stats);
  });

  // Stream mapping endpoints
  router.get('/stream-mappings', (req, res) => {
    const mappings = dependencies.peerManager.getAllStreamMappings();
    res.json(mappings);
  });

  // Cluster snapshot (dashboard Cluster tab) — read-only, requires ADMIN_TOKEN.
  router.get('/cluster/snapshot', adminAuth, clusterSnapshot(dependencies));

  // Per-pod view of LeasedKVLock holders for each SingletonManager
  // group. Lets an operator verify "exactly one pod" without redis-cli.
  // Read-only, requires ADMIN_TOKEN.
  router.get('/cluster/singletons', adminAuth, clusterSingletons(dependencies));

  // Proxy — lets browser reach peer SFU pods through this node.
  // Use express.raw for the body so the proxy gets the unparsed bytes
  // and can forward them to upstream as-is. WHIP/WHEP send application/sdp
  // which no other middleware parses; without this, req.body is undefined
  // and the upstream sees an empty body → 415. Surfaced 2026-05-13 (K13).
  router.all('/proxy/:nodeId/*',
    require('express').raw({ type: '*/*', limit: '256kb' }),
    proxyHandler(dependencies));

  return router;
};
