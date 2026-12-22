const express = require('express');
const cors = require('cors');
const path = require('path');
const log = require('./log').child({ subsystem: 'app' });
const { resolveRedisUrl } = require('./config/redisUrl');

// Core components
const WebServer = require('./core/WebServer');

// Managers
const PeerManager = require('./managers/PeerManager');
const MetricsManager = require('./managers/MetricsManager');
const RoomManager = require('./managers/RoomManager');
const TransportManager = require('./managers/TransportManager');
const { resolveIceTransportPolicy } = require('./managers/TransportManager');
const WorkerPool = require('./managers/WorkerPool');
const RouterManager = require('./managers/RouterManager');
const CallManager = require('./managers/CallManager');

// Services
const RedisMeshState = require('./services/redis-mesh-state');
const ClusterAdapter = require('./services/cluster-adapter');
const EntityRegistryMeshAdapter = require('./services/entity-registry-mesh-adapter');
const ChannelStore = require('./services/channelStore');
const SessionStore = require('./services/sessionStore');
const DenyList = require('./services/denyList');
const DenyListWatcher = require('./workers/denyListWatcher');
const { PublishControl } = require('./services/publishControl');
const PublishControlWatcher = require('./workers/publishControlWatcher');
const ChannelOwnershipRouter = require('./cluster/channel-ownership-router');
const ChannelRouter = require('./cluster/ChannelRouter');
const buildCoordination = require('./cluster/coordination');
const QoeCollector = require('./services/qoeCollector');
const WebhookDispatcher = require('./services/webhookDispatcher');
const StreamHealthMonitor = require('./services/streamHealthMonitor');
const { streamSessionsFor } = require('./services/streamSessionStore');
const { participantsFor } = require('./services/participantStore');
const AccountLimitsService = require('./services/accountLimits');
const QuotaEnforcer = require('./services/quotaEnforcer');
const ClusterEventStream = require('./services/clusterEventStream');
const { AdmissionGate, RebalanceManager } = require('distributed-core');
const PeerLoadGossip = require('./cluster/peerLoad');
const { defaultLoadSampler } = require('./cluster/peerLoad');

// Recording & media pipeline
const RecordingManager = require('./recording/RecordingManager');
const RecordingUploadRetry = require('./recording/recording-upload-retry');
const RecordingRepair = require('./recording/RecordingRepair');
const TranscriptionJobEnqueuer = require('./recording/TranscriptionJobEnqueuer');
// Wave 8 Stream 8.7 — crash recovery
const RecordingSessionRegistry = require('./recording/RecordingSessionRegistry');
const RecordingSweeper = require('./workers/recording-sweeper');
const MeshPipeManager = require('./mesh/MeshPipeManager');
const RoomMembership = require('./cluster/RoomMembership');
const { ViewerCounts } = require('./services/viewerCounts');
const { ViewerRevocations } = require('./services/viewerRevocations');
const ViewerRevocationWatcher = require('./workers/viewerRevocationWatcher');
const { maxTtlSeconds: playbackTokenMaxTtlSeconds } = require('./api/channels/playbackTokens');
const ThumbnailManager = require('./thumbnails/ThumbnailManager');
const { RecordingThumbnailRecorder } = require('./recording/RecordingThumbnailRecorder');
const TapManager = require('./taps/TapManager');
const HlsMuxer = require('./hls/HlsMuxer');
const { TimedMetadataQueue } = require('./hls/TimedMetadata');
const ClipManager = require('./clips/ClipManager');

// Diagnostics
const { startTransportHealthLog, stopTransportHealthLog } = require('./diagnostics/transportHealthLog');
const { startTransportReaper, stopTransportReaper } = require('./diagnostics/transportReaper');

// Utils and handlers
const WebSocketHandler = require('./websocket/index');
const StreamEventsHub = require('./ws/streamEvents');
const stageWsServer = require('./ws/stageWsServer');
const ChatHub = require('./chat/ChatHub');
const chatWsServer = require('./chat/chatWsServer');
const SingletonManager = require('./cluster/singletons');
const RecordingGc = require('./workers/recording-gc');
const ChannelReaper = require('./workers/channel-reaper');
const apiRoutes = require('./handlers/api/index');
const flags = require('./config/flags');
const { resolveRtcPortRange, resolveClusterPort } = require('./config/ports');

// Load cluster config from config.json
const clusterConfig = (() => {
  try {
    return require('../config.json').cluster || {};
  } catch { return {}; }
})();

class Application {
  constructor() {
    this.config = this.loadConfig();
    this.dependencies = {};
    this.servers = {};
    this.isInitialized = false;
  }

  loadConfig() {
    const nodeId = process.env.NODE_ID || 'sfu1';
    const sfuPort = parseInt(process.env.PORT) || 3001;

    // Derive cluster port from SFU port offset (sfu1=4101, sfu2=4102, sfu3=4103)
    const clusterPort = resolveClusterPort(sfuPort, clusterConfig.baseClusterPort || 4100);
    const rtcPorts = resolveRtcPortRange(sfuPort);
    if (rtcPorts.source === 'fallback') {
      log.warn({ port: sfuPort, rtcMinPort: rtcPorts.min, rtcMaxPort: rtcPorts.max },
        'PORT is outside 3000-3055, using the default RTC port range; set MEDIASOUP_MIN_PORT and MEDIASOUP_MAX_PORT to choose another');
    }

    return {
      nodeId,
      sfuPort,
      webPort: parseInt(process.env.WEB_PORT) || 2020,
      host: process.env.HOST || 'localhost',
      mediasoupLogLevel: process.env.DEBUG ? 'debug' : 'warn',
      mediasoupAnnouncedIp: process.env.MEDIASOUP_ANNOUNCED_IP || '127.0.0.1',
      // distributed-core cluster settings
      clusterPort,
      rtcMinPort: rtcPorts.min,
      rtcMaxPort: rtcPorts.max,
      // OPS-10: REDIS_PASSWORD / REDIS_USERNAME / REDIS_TLS fold into the URL.
      redisUrl: resolveRedisUrl(process.env.REDIS_URL || clusterConfig.redisUrl || 'redis://localhost:6377'),
      // SEED_NODES=''  → empty list (single-node dev mode)
      // SEED_NODES unset → fall back to config.json seedNodes (multi-node)
      seedNodes: process.env.SEED_NODES !== undefined
        ? process.env.SEED_NODES.split(',').filter(Boolean)
        : (clusterConfig.seedNodes || []),
      failureDetection: clusterConfig.failureDetection || {},
      registryType: clusterConfig.registry || 'crdt',
    };
  }

  async initialize() {
    if (this.isInitialized) return;

    try {
      log.info({ nodeId: this.config.nodeId }, 'initializing application [distributed-core]');

      // Admission-gate 307 pickoff (D2 v1, hub#1366): when
      // LVS_ADMISSION_PICKOFF_307=true, LVS_PICKOFF_SECRET must be set
      // on every pod or the gate-bypass HMAC can't be verified. Fail
      // fast at boot rather than silently degrading every saturated
      // request to a 503.
      try {
        require('./utils/constants').assertPickoffConfigValid();
      } catch (err) {
        log.fatal({ err: err.message }, 'pickoff config invalid — aborting boot');
        throw err;
      }

      // A guessable ADMIN_TOKEN or OPS_TOKEN ('admin', short, one repeated character) refuses to boot
      // unless INSECURE_DEV_MODE=true (local development only).
      try {
        require('./config/adminToken').assertAdminTokenStrong(process.env, (line) => log.warn(line));
      } catch (err) {
        log.fatal({ err: err.message }, 'ADMIN_TOKEN or OPS_TOKEN too weak — aborting boot');
        throw err;
      }

      // OPS-10: in production the shared signing-key set in Redis must be
      // authenticated (JWT_KEYSET_MAC_SECRET); elsewhere a warning.
      try {
        require('./config/keysetMacSecret').assertKeysetMacSecret(process.env, (line) => log.warn(line));
      } catch (err) {
        log.fatal({ err: err.message }, 'JWT_KEYSET_MAC_SECRET missing — aborting boot');
        throw err;
      }

      // Initialize MediaSoup
      await this.initializeMediaSoup();

      // Initialize managers
      this.initializeManagers();

      // Initialize services
      await this.initializeServices();

      await this.initializeCluster();

      // Initialize servers
      await this.initializeServers();

      this.startMetricsPublishing();

      // Register cross-service event declarations with event-catalog.
      // Best-effort + non-blocking — catalog unavailability must never
      // block SFU boot. See src/event-declarations.js.
      try {
        const { registerWithCatalog } = require('./event-declarations');
        await registerWithCatalog(process.env.EVENT_CATALOG_URL, log);
      } catch (err) {
        log.warn({ err: err.message }, 'event-catalog declaration step threw (continuing boot)');
      }

      this.isInitialized = true;
      log.info({ nodeId: this.config.nodeId }, 'application initialized successfully');

    } catch (error) {
      log.error({ err: error.message, stack: error.stack }, 'application initialization failed');
      throw error;
    }
  }

  async initializeMediaSoup() {
    const mediasoupConfig = {
      worker: {
        rtcMinPort: this.config.rtcMinPort,
        rtcMaxPort: this.config.rtcMaxPort,
        logLevel: this.config.mediasoupLogLevel,
        logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp']
      },
      router: {
        mediaCodecs: [
          {
            kind: 'audio',
            mimeType: 'audio/opus',
            preferredPayloadType: 111,
            clockRate: 48000,
            channels: 2
          },
          {
            kind: 'video',
            mimeType: 'video/VP8',
            preferredPayloadType: 96,
            clockRate: 90000,
            parameters: { 'x-google-start-bitrate': 1000 }
          },
          {
            kind: 'video',
            mimeType: 'video/VP9',
            preferredPayloadType: 98,
            clockRate: 90000,
            parameters: { 'profile-id': 2, 'x-google-start-bitrate': 1000 }
          },
          {
            kind: 'video',
            mimeType: 'video/h264',
            preferredPayloadType: 107,
            clockRate: 90000,
            parameters: {
              'packetization-mode': 1,
              'profile-level-id': '4d0032',
              'level-asymmetry-allowed': 1,
              'x-google-start-bitrate': 1000
            }
          },
          // Entries below are appended AFTER the originals on purpose: the
          // rtx payload types above are allocated dynamically in list
          // order (100/101/102), so appending keeps every existing PT
          // unchanged. The WHIP producer codec is the first OFFERED codec
          // that matches one of these (H264 matches on profile +
          // packetization-mode, VP9 on profile-id; level is free because
          // of level-asymmetry-allowed).
          //
          // H264 Constrained Baseline — what OBS's WHIP output and
          // Safari's second H264 entry offer; every browser decodes it.
          {
            kind: 'video',
            mimeType: 'video/H264',
            preferredPayloadType: 109,
            clockRate: 90000,
            parameters: {
              'packetization-mode': 1,
              'profile-level-id': '42e01f',
              'level-asymmetry-allowed': 1,
              'x-google-start-bitrate': 1000
            }
          },
          // H264 High. Level 5.0 like the Main entry rather than the
          // browser-conventional 3.1 (64001f): the level only matters when
          // a publisher omits level-asymmetry-allowed, and then the answer
          // takes min(offer, router) — 3.1 would cap a 1080p sender at 720p.
          {
            kind: 'video',
            mimeType: 'video/H264',
            preferredPayloadType: 119,
            clockRate: 90000,
            parameters: {
              'packetization-mode': 1,
              'profile-level-id': '640032',
              'level-asymmetry-allowed': 1,
              'x-google-start-bitrate': 1000
            }
          },
          // VP9 profile 0 (8-bit) — the VP9 every encoder offers first;
          // the profile 2 (10-bit) entry above alone never matched it.
          {
            kind: 'video',
            mimeType: 'video/VP9',
            preferredPayloadType: 121,
            clockRate: 90000,
            parameters: { 'profile-id': 0, 'x-google-start-bitrate': 1000 }
          }
        ]
      },
      webRtcTransport: {
        listenIps: [
          {
            ip: '0.0.0.0',
            announcedIp: this.config.mediasoupAnnouncedIp
          }
        ],
        // 2026-06-03 — see TransportManager.js header comments for the
        // consumer-side BWE collapse this set of knobs defends against.
        // Producer max bumped 1.5Mbps→5Mbps so the SFU's receive-half
        // doesn't cap a publisher's burst (simulcast + screen-share). There
        // is no outgoing floor here: TransportManager applies one only when
        // LVS_MIN_OUTGOING_BITRATE is set (local dev over loopback TCP).
        maxIncomingBitrate: 5000000,
        initialAvailableOutgoingBitrate: 2500000,
        minimumAvailableOutgoingBitrate: 600000,
        maxOutgoingBitrate: 5000000,
        ...resolveIceTransportPolicy()
      }
    };

    // hub#1334: pool of N workers (default = os.cpus().length) — replaces
    // the single-worker bottleneck that capped each pod at ~one CPU core's
    // throughput. Per-pod TCP-port scheme preserved: pod ordinal still
    // shifts the base port (`baseTcpPort + podOrdinal*10`), and within a
    // pod each worker binds a unique TCP port (`baseTcpPort + ordinal*10 +
    // workerIndex`). UDP behaves the same. Cross-worker piped routing
    // between routers in the same pod is a separate concern; today we
    // expose the primary worker's router + WebRtcServer on
    // `dependencies.router` / `dependencies.webRtcServer` so existing
    // call sites keep working. hub#1253 (load-aware getNextWorker) layers
    // intra-pod load balancing on top.
    //
    // Per-pod port scheme (local dev), POD_ORDINAL=0, MEDIASOUP_WORKERS=2:
    //   worker 0 → bind+announce 40001 (TCP), 40000 (UDP)
    //   worker 1 → bind+announce 40002 (TCP), 40001 (UDP)
    // POD_ORDINAL=1 → base += 10:
    //   worker 0 → 40011 / 40010, worker 1 → 40012 / 40011
    //
    // mediasoup's `listenInfo` does NOT support a separate
    // `announcedPort` (the announced port always equals the bound port),
    // so each (pod, worker) tuple binds a unique TCP port.
    //
    // MEDIASOUP_RTC_TCP_PORT_PER_POD=false forces legacy uniform-port
    // behavior for cloud deployments where every pod has its own
    // externally-routable IP; the ordinal*10 term goes to zero.
    //
    // MEDIASOUP_ANNOUNCED_IP_TCP defaults to the UDP announce IP for
    // cloud where there's no port-forward, but local overlays set it
    // to 127.0.0.1 so the browser-publish path can route through
    // `kubectl port-forward` while cross-pod media stays on UDP/pod-IP.
    const baseTcpPort = parseInt(process.env.MEDIASOUP_RTC_TCP_PORT) || 40001;
    const baseUdpPort = parseInt(process.env.MEDIASOUP_RTC_PORT) || 40000;
    const podOrdinalMatch = String(this.config.nodeId || '').match(/-(\d+)$/);
    const podOrdinal = podOrdinalMatch ? parseInt(podOrdinalMatch[1], 10) : 0;
    const perPodTcpPort = process.env.MEDIASOUP_RTC_TCP_PORT_PER_POD !== 'false';
    // Per-pod shift applies symmetrically to both UDP and TCP bases so
    // pod ordinal N gets a fully-disjoint port range from ordinal N-1.
    const podBaseTcpPort = perPodTcpPort ? baseTcpPort + podOrdinal * 10 : baseTcpPort;
    const podBaseUdpPort = perPodTcpPort ? baseUdpPort + podOrdinal * 10 : baseUdpPort;
    const tcpAnnouncedIp = process.env.MEDIASOUP_ANNOUNCED_IP_TCP || this.config.mediasoupAnnouncedIp;

    this.dependencies.workerPool = new WorkerPool();
    this.dependencies.workerPool.setDependencies({
      clusterEventStream: this.dependencies.clusterEventStream,
      io: this.dependencies.io,
      roomManager: this.dependencies.roomManager,
    });
    await this.dependencies.workerPool.initialize({
      workerConfig: mediasoupConfig.worker,
      routerConfig: mediasoupConfig.router,
      announcedIp: tcpAnnouncedIp,
      // 2026-06-02 fix: pass UDP + TCP bases explicitly so worker N's
      // ports come from `udpBase+N` / `tcpBase+N` independently. The old
      // `baseRtcPort` arg derived UDP as `baseRtcPort-1+N`, which aliased
      // worker 1's UDP onto worker 0's TCP and silently dropped UDP
      // candidates from emitted SDPs.
      udpBasePort: podBaseUdpPort,
      tcpBasePort: podBaseTcpPort,
      enableUdp: process.env.ENABLE_UDP !== 'false',
      // ADR-003 dual-announce — second pair of ICE candidates announcing
      // an external IP (e.g. EIP) on a separate port pair. Browsers and
      // in-cluster clients each pick the candidate they can route to.
      // All three env vars must be set for dual-announce to engage; any
      // missing → single-IP behavior (backwards-compatible).
      externalAnnouncedIp: process.env.MEDIASOUP_EXTERNAL_ANNOUNCED_IP || null,
      externalUdpBasePort: parseInt(process.env.MEDIASOUP_EXTERNAL_UDP_PORT, 10) || undefined,
      externalTcpBasePort: parseInt(process.env.MEDIASOUP_EXTERNAL_TCP_PORT, 10) || undefined,
    });

    // Backward-compat exposure of `router` / `webRtcServer` / `worker` to
    // call sites that haven't been migrated to consult the pool yet
    // (TransportManager, RecordingManager, HlsMuxer, etc.). hub#1253 will
    // replace these direct reads with `workerPool.getNextWorker()` /
    // load-aware selection. For now: primary worker provides the default.
    const primary = this.dependencies.workerPool.getWorker(0);
    this.dependencies.worker = primary.worker;
    this.dependencies.router = primary.router;
    this.dependencies.webRtcServer = primary.webRtcServer;
    mediasoupConfig.webRtcServer = primary.webRtcServer;

    this.dependencies.mediasoupConfig = mediasoupConfig;

    // Room placement across workers (2026-10). Until now every transport
    // landed on worker 0 — the pool spawned N workers but only the primary
    // router was ever used, so the SFU ran on one core. 'spread' puts each
    // new room (channel arn) on the least-loaded worker and keeps all its
    // transports there. Clustered pods stay on 'primary': the cross-pod
    // mesh pipes (MeshPipeManager) are bound to worker 0's router, and a
    // producer on another worker's router cannot be consumed through them
    // without pipeToRouter, which this change does not build.
    const placement = WorkerPool.resolvePlacementPolicy(process.env.MEDIASOUP_ROOM_PLACEMENT, {
      clustered: Array.isArray(this.config.seedNodes) && this.config.seedNodes.length > 0,
    });
    this.dependencies.workerPool.setPlacementPolicy(placement.policy);
    if (placement.warning) log.warn({ requested: process.env.MEDIASOUP_ROOM_PLACEMENT }, placement.warning);

    log.info({
      nodeId: this.config.nodeId,
      numWorkers: this.dependencies.workerPool.workers.length,
      roomPlacement: placement.policy,
      roomPlacementReason: placement.reason,
    }, 'MediaSoup worker pool initialized');

    // Boot-time ICE config dump. Surfaces announcedAddress / port / UDP-vs-TCP
    // for every worker so a misconfig is visible in the first 100 lines of
    // pod logs (instead of needing curl /api/debug/ice-config after the fact).
    //
    // mediasoup 3.20+ does NOT expose webRtcServer.listenInfos to JS, so the
    // ONLY reliable introspection is a throwaway WebRtcTransport whose
    // `iceCandidates` mirror what every WHIP/WHEP answer SDP will carry.
    // Doing this once per worker at boot proves the UDP+TCP layout is sane
    // BEFORE any user-facing handshake — if UDP failed to bind (the exact
    // failure mode the WorkerPool 2026-06-02 port-layout fix addresses) the
    // probe candidates would be TCP-only and operators see it immediately
    // in the first 100 log lines instead of debugging a Chrome
    // webrtc-internals dump after the fact.
    try {
      const probeSummaries = [];
      for (let i = 0; i < this.dependencies.workerPool.workers.length; i++) {
        const wt = this.dependencies.workerPool.getWorker(i);
        try {
          const probe = await wt.router.createWebRtcTransport({
            webRtcServer: wt.webRtcServer,
            enableUdp: process.env.ENABLE_UDP !== 'false',
            enableTcp: resolveIceTransportPolicy().enableTcp,
            preferUdp: process.env.ENABLE_UDP !== 'false',
          });
          probeSummaries.push({
            worker: i,
            pid: wt.worker.pid,
            iceCandidates: probe.iceCandidates.map((c) => ({
              protocol: c.protocol,
              address: c.address || c.ip,
              port: c.port,
              type: c.type,
              tcpType: c.tcpType,
            })),
          });
          // Close the probe transport — we only needed its iceCandidates
          // array. Leaving it open would hold a slot toward
          // MAX_TRANSPORTS_PER_POD for the life of the process.
          try { probe.close(); } catch (_) {}
        } catch (e) {
          probeSummaries.push({ worker: i, pid: wt.worker.pid, error: e && e.message });
        }
      }
      log.info({
        nodeId: this.config.nodeId,
        ENABLE_UDP: process.env.ENABLE_UDP,
        MEDIASOUP_ANNOUNCED_IP: process.env.MEDIASOUP_ANNOUNCED_IP,
        MEDIASOUP_ANNOUNCED_IP_TCP: process.env.MEDIASOUP_ANNOUNCED_IP_TCP,
        workers: probeSummaries,
      }, 'ICE config probe — see /api/debug/ice-config for full state');
    } catch (e) {
      log.warn({ err: e && e.message }, 'failed to dump boot-time ICE config');
    }
  }

  /**
   * Restart the primary worker. hub#1334: under the WorkerPool, each
   * worker already has its own `died` handler that calls
   * `WorkerPool._restartWorker(index)` — so individual worker deaths
   * heal in-place without taking the whole pod down. This top-level
   * method is retained for explicit operator-triggered "restart the
   * primary worker" calls AND for the historic backward-compat path
   * (legacy tests / scripts) that reach into `this.restartWorker()`.
   *
   * The closeAll() orphan-cleanup step is preserved but scoped to ALL
   * pod transports (the pre-pool behavior). Once hub#1253 lands and
   * call sites use `workerPool.getNextWorker()`, this can be tightened
   * to per-worker transport eviction.
   */
  async restartWorker() {
    try {
      log.info('restarting MediaSoup primary worker');

      // Force-close every transport before spinning up a new worker. The
      // old worker's router has already closed every transport/producer/
      // consumer handle on the C++ side; the JS-side handles are orphaned
      // (mediasoup raises 'transport.routerClosed' but app code doesn't
      // react). Without explicit close() here, WHIP/WHEP clients see
      // successful HTTP responses and then hang forever — no media, no
      // error event, no reconnect path. closeAll() propagates a clean
      // `transport-closed` to every producer/consumer so the cleanup
      // chain fires and clients observe the disconnect.
      let closedTransports = 0;
      if (this.dependencies.transportManager &&
          typeof this.dependencies.transportManager.closeAll === 'function') {
        closedTransports = this.dependencies.transportManager.closeAll();
        log.info({ closedTransports }, 'force-closed orphaned transports before worker restart');
      }

      // Delegate the actual restart to the pool — it already knows how
      // to recreate the worker + router + WebRtcServer at the right
      // port for index 0, and to wire the new `died` handler.
      await this.dependencies.workerPool._restartWorker(0);

      // Refresh the legacy backward-compat aliases.
      const primary = this.dependencies.workerPool.getWorker(0);
      this.dependencies.worker = primary.worker;
      this.dependencies.router = primary.router;
      this.dependencies.webRtcServer = primary.webRtcServer;
      this.dependencies.mediasoupConfig.webRtcServer = primary.webRtcServer;

      await this.dependencies.routerManager.addRouter(primary.router, {
        isDefault: true,
        workerId: primary.worker.pid,
      });
      this.dependencies.transportManager.router = primary.router;

      try {
        const clusterMetrics = require('./observability/cluster-metrics');
        clusterMetrics.incWorkerRestart();
      } catch (err) {
        log.warn({ err: err.message }, 'failed to increment worker-restart counter');
      }

      log.info({
        pid: primary.worker.pid,
        newRouterId: primary.router.id,
        closedTransports
      }, 'primary worker restart complete');
    } catch (error) {
      // The pool refuses to create workers once shutdown has begun; retrying
      // would only log an error every 5s until the process exits.
      if (error && error.code === 'POOL_CLOSING') return;
      log.error({ err: error.message, stack: error.stack }, 'failed to restart MediaSoup worker');
      setTimeout(() => this.restartWorker(), 5000);
    }
  }

  _refreshPrimaryWorkerAliases() {
    const primary = this.dependencies.workerPool.getWorker(0);
    if (!primary || !primary.router) return;
    this.dependencies.worker = primary.worker;
    this.dependencies.router = primary.router;
    this.dependencies.webRtcServer = primary.webRtcServer;
    if (this.dependencies.mediasoupConfig) {
      this.dependencies.mediasoupConfig.webRtcServer = primary.webRtcServer;
    }
    const tm = this.dependencies.transportManager;
    if (tm) {
      tm.router = primary.router;
      if (tm.config) tm.config.webRtcServer = primary.webRtcServer;
    }
    // Managers that captured the primary router at construction (the mesh
    // pipes, and the static fallback of the per-room resolvers).
    for (const name of ['meshPipeManager', 'tapManager', 'recordingManager', 'thumbnailManager', 'hlsMuxer']) {
      const m = this.dependencies[name];
      if (m && Object.prototype.hasOwnProperty.call(m, 'router')) m.router = primary.router;
    }
    const rec = this.dependencies.recordingManager;
    if (rec && typeof rec._watchRouterClose === 'function') rec._watchRouterClose(primary.router, { primary: true });
    const rm = this.dependencies.routerManager;
    if (rm && typeof rm.addRouter === 'function') {
      Promise.resolve(rm.addRouter(primary.router, { isDefault: true, workerId: primary.worker && primary.worker.pid }))
        .catch(() => {});
    }
    log.info({ routerId: primary.router.id, pid: primary.worker && primary.worker.pid }, 'primary worker aliases refreshed');
  }

  initializeManagers() {
    this.dependencies.peerManager = new PeerManager();
    this.dependencies.streams = new Map();

    // ClusterAdapter creates its own MetricsRegistry — bridged into MetricsManager
    // in initializeCluster after the adapter is constructed.
    this.dependencies.metricsManager = new MetricsManager(this.config.nodeId);

    log.info('managers initialized');
  }

  async initializeServices() {
    // Raw Redis for channel metadata (ChannelStore, ownership keys, chat pub/sub,
    // rate limiting, recording GC). Stored as `channelRedis` so it persists after
    // initializeCluster() replaces `deps.redisMesh` with EntityRegistryMeshAdapter.
    this.dependencies.channelRedis = new RedisMeshState({
      nodeId: this.config.nodeId,
      redisUrl: this.config.redisUrl,
    });
    // connect() waits a bounded time for the first `ready` and never
    // rejects; when Redis is down the same client object keeps reconnecting
    // in the background (every consumer below, ChannelRouter's lease stores
    // included, holds that one reference) and readiness stays failed until
    // it is up. See src/services/redis-mesh-state.js.
    try {
      await this.dependencies.channelRedis.connect();
      if (this.dependencies.channelRedis.connected) log.info('channel metadata Redis connected');
      else log.warn('channel metadata Redis not reachable yet — reconnecting in the background, pod not ready');
    } catch (error) {
      log.warn({ err: error.message }, 'channel metadata Redis connection failed');
    }

    // Publish this pod's signing public key to the fleet-wide key set so a
    // token minted here verifies on every pod. Outside the try above: in
    // production a pod that could not share its key must fail boot.
    await require('./auth/keys').attachSharedKeyring({
      redis: this.dependencies.channelRedis,
      nodeId: this.config.nodeId,
    });

    this.dependencies.channelStore = new ChannelStore({
      redisMesh: this.dependencies.channelRedis,
      ingestEndpoint: `http://localhost:${this.config.sfuPort}`,
      playbackBase: `http://localhost:${this.config.sfuPort}`
    });

    // SessionStore — canonical session-owner primitive (Wave 4 of the
    // lvs-react migration plan). Owns: session:<sid> HASH +
    // session:byname:<lobby> reverse index + session:<sid>:participants SET
    // + per-participant HASH. ChannelReaper consults it to gate
    // channel deletion on session liveness.
    this.dependencies.sessionStore = new SessionStore({
      redisMesh: this.dependencies.channelRedis,
    });

    // DenyList — cross-pod token/participant revocation (hub#1249 third
    // quarter). DenyListWatcher starts after clusterAdapter wiring below;
    // here we just construct the store so /api/admin/disconnect-session
    // can write to it from any pod.
    this.dependencies.denyList = new DenyList({
      redisMesh: this.dependencies.channelRedis,
      nodeId: this.config.nodeId,
    });

    // Publish revoke / grant per participant (POST /api/channels/:arn/
    // participants/:id/revoke-publish | grant-publish). Same propagation as
    // the deny list: the cluster adapter and the watcher that closes this
    // pod's revoked publisher transports are wired with it below.
    this.dependencies.publishControl = new PublishControl({
      redisMesh: this.dependencies.channelRedis,
      nodeId: this.config.nodeId,
    });

    this.dependencies.roomManager = new RoomManager();

    // Clear the per-arn channel-ready gauge when a room closes so the
    // signal accurately reflects "channel is currently joinable on this
    // pod" rather than staying pinned at 1 forever. markChannelReady
    // fires on first WHIP publisher DTLS-connect (TransportManager).
    try {
      const metrics = require('./observability/metrics');
      this.dependencies.roomManager.on('roomClosed', ({ roomId }) => {
        try { metrics.clearChannelReady(roomId); } catch (_) { /* */ }
      });
    } catch (_) { /* metrics is best-effort, never block boot */ }

    // Per-channel realtime push hub. Consumed by:
    //  - WHIP / channel transport handlers (producer.added / removed)
    //  - stageWsServer (/api/channels/:arn/ws) — fan-out to Stage SDK clients
    this.dependencies.streamEventsHub = new StreamEventsHub();

    // Bridge RoomManager's participantLeft to the stage-WS hub
    // (2026-08-22). A CLEAN leave (WHIP DELETE, admin disconnect,
    // leaveRoom) only ever logged + emitted on the in-process
    // EventEmitter — subscribers never got a `participant.left` frame,
    // so peers' tiles lingered for the full client-side orphan grace
    // (15s) even when the departure was orderly. The stage-WS doc
    // header always advertised this frame; now it actually fires.
    // J1 (2026-08-22) — the raw event is NOT a reliable "this human is
    // gone" signal. Two transient removals look identical to a real
    // departure:
    //   - a `:screen` sub-identity leaving (sharer stopped sharing);
    //   - camera-off, which unpublishes (WHIP DELETE → participant
    //     removed) and immediately republishes audio-only.
    // Fanning those out deleted the person from every peer's grid.
    // Screen ids are skipped entirely (subscribers tear down from
    // `producer.removed`), and real ids are debounced: emit only if the
    // participant is STILL absent after the settle window.
    const PARTICIPANT_LEFT_SETTLE_MS = 1500;
    const pendingLeft = new Map(); // `${roomId}|${participantId}` -> timer
    this.dependencies.roomManager.on('participantLeft', ({ roomId, participantId }) => {
      if (typeof participantId === 'string' && participantId.endsWith(':screen')) return;
      const key = `${roomId}|${participantId}`;
      if (pendingLeft.has(key)) return;
      const timer = setTimeout(() => {
        pendingLeft.delete(key);
        try {
          const room = this.dependencies.roomManager.getRoom(roomId);
          // Came back within the window (republish) — not a departure.
          if (room && room.participants && room.participants.has(participantId)) return;
          this.dependencies.streamEventsHub.emit(roomId, 'participant.left', { participantId });
        } catch (_) { /* fan-out is best-effort */ }
      }, PARTICIPANT_LEFT_SETTLE_MS);
      if (typeof timer.unref === 'function') timer.unref();
      pendingLeft.set(key, timer);
    });
    this.dependencies.roomManager.on('participantJoined', ({ roomId, participantId }) => {
      const key = `${roomId}|${participantId}`;
      const t = pendingLeft.get(key);
      if (t) { clearTimeout(t); pendingLeft.delete(key); }
    });

    // IVS Chat-compatible hub. Cross-pod fan-out via channelRedis pub/sub when
    // present; in-process only when channelRedis is null (single-pod / tests).
    this.dependencies.chatHub = new ChatHub({
      redisMesh: this.dependencies.channelRedis,
    });

    this.dependencies.transportManager = new TransportManager(
      this.dependencies.router,
      this.dependencies.mediasoupConfig
    );
    // Room-affine worker placement: transports created for a room (channel
    // arn) go to that room's worker via the pool. Roomless legacy
    // transports keep using the primary router above.
    this.dependencies.transportManager.setWorkerPool(this.dependencies.workerPool);

    // Wave 9.4 / H18 — wire per-worker transport eviction. When a mediasoup
    // worker crashes, WorkerPool._restartWorker emits 'workerEvicted' with the
    // dead router's id BEFORE spawning the replacement. TransportManager uses
    // the routerId to close stale handles whose C++ objects are already gone.
    // Without this, any WHIP/WHEP code that touches a stale transport handle
    // after the worker restart will throw from the mediasoup C++ layer.
    this.dependencies.workerPool.on('workerEvicted', ({ index, routerId }) => {
      if (!this.dependencies.transportManager) return;
      const evicted = this.dependencies.transportManager.closeTransportsForWorker(routerId);
      log.info({ workerIndex: index, routerId, evicted }, 'H18: workerEvicted — stale transports closed');
    });

    // A worker that died and was replaced comes back with a NEW router and
    // WebRtcServer. Rooms on it were already dropped by the pool (their
    // transports closed via workerEvicted above). For worker 0, the
    // legacy aliases (`router`, `webRtcServer`, `worker`, the
    // TransportManager default) must follow the replacement, or every
    // roomless transport — and, under 'primary' placement, every
    // transport — would keep hitting the closed router until the process
    // restarted. Only app.restartWorker() refreshed them before, and
    // nothing called it on a crash.
    this.dependencies.workerPool.on('workerRestarted', ({ index, reason }) => {
      if (reason === 'died') {
        try { require('./observability/cluster-metrics').incWorkerRestart(); } catch (_) {}
      }
      if (index !== 0) return;
      try {
        this._refreshPrimaryWorkerAliases();
      } catch (err) {
        log.error({ err: err.message }, 'failed to refresh primary worker aliases after restart');
      }
    });

    this.dependencies.routerManager = new RouterManager(
      [this.dependencies.worker],
      {
        nodeId: this.config.nodeId,
        ...this.dependencies.mediasoupConfig,
      }
    );

    // Register the main router with the RouterManager
    await this.dependencies.routerManager.addRouter(this.dependencies.router, {
      isDefault: true,
      workerId: this.dependencies.worker.pid
    });

    // QoE collector — polls mediasoup stats per-stream
    this.dependencies.qoeCollector = new QoeCollector({ nodeId: this.config.nodeId });

    // Admission gate — caps in-flight WHIP/WHEP signaling negotiations so a
    // burst of session setups can't saturate the event loop. Sessions
    // themselves are bounded separately by QuotaEnforcer; this only gates
    // the HTTP handshake phase.
    // Unset → 100. An explicit 0 / `unlimited` means no cap (it used to
    // fall back to 100 — src/config/caps.js). Over-capacity requests are
    // refused at once (503 + Retry-After 1–3 s, or a 307 pickoff), never
    // queued.
    const admissionCapacity = require('./config/caps').parseCapEnv('ADMISSION_GATE_CAPACITY', 100);
    this.dependencies.admissionGate = new AdmissionGate({ maxConcurrent: admissionCapacity });

    // Webhook dispatcher — delivers stream lifecycle events
    this.dependencies.webhookDispatcher = new WebhookDispatcher({
      channelStore: this.dependencies.channelStore,
      redisMesh: this.dependencies.channelRedis,
    });

    // Stream sessions (IVS ListStreamSessions) — one tracker per process,
    // read by the channel routes through deps.streamSessions. It reads the
    // rest of its dependencies from this bag at call time.
    this.dependencies.streamSessions = streamSessionsFor(this.dependencies);

    // Participants (IVS ListParticipants) — one tracker per process. WHIP
    // reports publishers to it directly; WHEP viewers are followed through
    // TransportManager here and stage sockets once the stage WS is attached.
    this.dependencies.participants = participantsFor(this.dependencies);
    this.dependencies.participants.observeTransports(this.dependencies.transportManager);

    // Stream health monitor — emits health events based on QoE thresholds
    // and records each transition on the channel's stream session.
    this.dependencies.streamHealthMonitor = new StreamHealthMonitor({
      webhookDispatcher: this.dependencies.webhookDispatcher,
      qoeCollector: this.dependencies.qoeCollector,
      streamSessions: this.dependencies.streamSessions,
    });

    // Call manager — voice call lifecycle (ring, accept, hangup)
    this.dependencies.callManager = new CallManager({
      roomManager: this.dependencies.roomManager,
      transportManager: this.dependencies.transportManager,
      webhookDispatcher: this.dependencies.webhookDispatcher,
    });

    // RoomMembership — per-channel "which pods hold >=1 WHEP viewer"
    // registry. MeshPipeManager queries this to skip fan-out to pods
    // with zero subscribers for the producer's arn. Constructed BEFORE
    // MeshPipeManager because the mesh queries it on every fanOutProducer
    // call; without injection the filter silently degrades to no_filter.
    // Marked by the WHEP handler on session open, unmarked on teardown.
    this.dependencies.roomMembership = new RoomMembership({
      redis: this.dependencies.channelRedis,
      nodeId: this.config.nodeId,
    });
    // Start the periodic self-mark refresh so long-running WHEP
    // sessions don't get lazy-GC'd from the viewer SET past the
    // initial 2× ttlSec tombstone window.
    this.dependencies.roomMembership.start();

    // MeshPipeManager — cross-node producer fan-out for multi-pod streaming
    this.dependencies.meshPipeManager = new MeshPipeManager({
      nodeId: this.config.nodeId,
      router: this.dependencies.router,
      transportManager: this.dependencies.transportManager,
      redisMesh: this.dependencies.channelRedis,
      coordination: this.dependencies.coordination || null,
      announcedIp: process.env.MESH_ANNOUNCED_IP || this.config.mediasoupAnnouncedIp,
      roomMembership: this.dependencies.roomMembership,
    });

    // TapManager — fan-out producers to external sinks (RTP / webhook-PCM / WHIP)
    // for transcription, moderation, agentic, archival consumers. Tap configs
    // are persisted to Redis so they survive pod restart; restoreFromRedis()
    // re-establishes them whenever a producer of the right kind reappears.
    this.dependencies.tapManager = new TapManager({
      router: this.dependencies.router,
      routerFor: (arn) => this.dependencies.transportManager.routerForRoom(arn),
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
      redisMesh: this.dependencies.channelRedis,
    });

    // Cluster-wide viewer counts per channel (src/services/viewerCounts.js):
    // each pod counts its WHEP transports and HLS manifest pollers locally
    // and publishes one per-channel number per tick; no per-viewer Redis
    // writes. `viewerTracker` is the read view the channel routes and
    // GetStream use (concurrent_viewers, /:arn/viewers, viewerCount).
    this.dependencies.viewerCounts = new ViewerCounts({
      redis: this.dependencies.channelRedis,
      nodeId: this.config.nodeId,
      transportManager: this.dependencies.transportManager,
    });
    this.dependencies.viewerTracker = this.dependencies.viewerCounts.trackerView();

    // Viewer-session revocation (IVS RevokeViewerSession). The cluster
    // pubsub and the watcher that closes revoked viewers' transports are
    // wired in initializeCluster.
    this.dependencies.viewerRevocations = new ViewerRevocations({
      redis: this.dependencies.channelRedis,
      nodeId: this.config.nodeId,
      ttlSeconds: playbackTokenMaxTtlSeconds,
    });

    // AccountLimitsService — per-tenant quota overrides stored in
    // Redis hashes at `quota:account:<id>`. Read/written via /api/admin/quotas
    // and consulted by QuotaEnforcer on every WHIP/WHEP check.
    this.dependencies.accountLimits = new AccountLimitsService({
      redisMesh: this.dependencies.channelRedis,
      cacheMs: parseInt(process.env.ACCOUNT_LIMITS_CACHE_MS, 10) || 30000,
    });

    // QuotaEnforcer — gates WHIP ingest + WHEP viewer count against per-account
    // limits. Defaults from env (MAX_CONCURRENT_STREAMS / MAX_VIEWERS_PER_CHANNEL),
    // overrides from AccountLimitsService take precedence.
    this.dependencies.quotaEnforcer = new QuotaEnforcer({
      redisMesh: this.dependencies.channelRedis,
      accountLimits: this.dependencies.accountLimits,
    });

    // RecordingManager — auto-record streams to disk/S3
    const recordingEnabled = (process.env.RECORDING_ENABLED || 'true') !== 'false';
    if (recordingEnabled) {
      // Block 22: durable upload-retry queue. Lives in Redis so a transient
      // S3 failure followed by pod termination doesn't lose the segment.
      // Wire BEFORE RecordingManager so the manager can hand failed uploads
      // off at construction time. The drain interval-poller uses the same
      // backend.putFile() that the inline upload uses.
      const retryRedis = this.dependencies.channelRedis;
      const uploadRetry = new RecordingUploadRetry({
        redisMesh: retryRedis,
        nodeId: this.config.nodeId,
      });
      this.dependencies.recordingUploadRetry = uploadRetry;

      // hub#1275 — background mux-repair queue for `degraded` recordings.
      // When the integrity probe in stopRecording grades a finalized file
      // unparseable, RecordingManager enqueues it here; the drain runs a
      // clean `ffmpeg -c copy -movflags +faststart` re-mux pass and
      // (on success) re-uploads + flips `integrity:'ok'`. Exhaustion
      // commits the recording to `truncated`.
      const recordingRepair = new RecordingRepair({
        redisMesh: retryRedis,
        nodeId: this.config.nodeId,
        onTerminal: async (arn, recordingId, integrity, entry) => {
          // Best-effort — persisted record flips to `truncated` so the
          // FE warning badge is permanent (for a per-peer leg: that leg,
          // and the recording once no leg is still queued). recordingManager
          // wired below.
          const mgr = this.dependencies.recordingManager;
          if (mgr && typeof mgr.markRecordingIntegrity === 'function') {
            try { await mgr.markRecordingIntegrity(arn, recordingId, integrity, { legId: (entry && entry.legId) || null }); }
            catch (_) {}
          }
        },
      });
      this.dependencies.recordingRepair = recordingRepair;

      // Pick 3 / Wave 8 — transcription job enqueuer. Uses the same Redis
      // client as upload-retry (channelRedis) for queue storage. The enqueuer
      // carries its own DLQ + circuit breaker so Redis blips or Anthropic
      // rate-limit events don't surface as recording-finalize errors.
      const transcriptionEnqueuer = new TranscriptionJobEnqueuer({
        redis: retryRedis,
      });
      this.dependencies.transcriptionEnqueuer = transcriptionEnqueuer;

      // Wave 8 Stream 8.7 — crash recovery: per-session Redis lease registry.
      // Feature-gated by RECORDING_CRASH_RECOVERY_ENABLED (default false).
      // Constructed unconditionally so the RecordingManager holds a reference;
      // the registry itself is no-ops when Redis is unavailable.
      const sessionRegistry = new RecordingSessionRegistry({
        redis: retryRedis,
        nodeId: this.config.nodeId,
      });
      this.dependencies.recordingSessionRegistry = sessionRegistry;

      this.dependencies.recordingManager = new RecordingManager({
        router: this.dependencies.router,
        routerFor: (arn) => this.dependencies.transportManager.routerForRoom(arn),
        transportManager: this.dependencies.transportManager,
        channelStore: this.dependencies.channelStore,
        roomManager: this.dependencies.roomManager,
        meshPipeManager: this.dependencies.meshPipeManager,
        webhookDispatcher: this.dependencies.webhookDispatcher,
        coordination: this.dependencies.coordination || null,
        uploadRetry,
        recordingRepair,
        transcriptionEnqueuer,
        sessionRegistry,
        streamEventsHub: this.dependencies.streamEventsHub,
        outputDir: process.env.RECORDING_DIR || '/tmp/recordings',
      });
      this.dependencies.recordingManager.startTickLoop(3000);

      // Startup sweep: drop any composed.mp4.tmp-* files left behind by
      // a pod crash mid-compose. Idempotent + best-effort — failures
      // log but never block boot.
      try {
        const r = this.dependencies.recordingManager.sweepOrphanComposeTmp();
        if (r && r.swept > 0) log.info({ swept: r.swept }, 'orphan compose-tmp files removed at boot');
      } catch (err) {
        log.warn({ err: err && err.message }, 'compose-tmp sweep failed at boot (ignoring)');
      }

      // Compose reaper. Compose is fire-and-forget after _persistRecord so
      // finalize never blocks on ffmpeg — but that means a restart between
      // the persist and the ffmpeg exit strands the recording at
      // composeStatus='queued' with no composed.mp4 and no error anywhere.
      // Playback then 404s forever (the FE's playback URL resolves to
      // composed.mp4). This re-drives those on boot and on an interval, a
      // few at a time so a deep backlog doesn't pin every core at startup.
      //
      // LVS_COMPOSE_REAPER=off disables it; interval/batch are tunable.
      if ((process.env.LVS_COMPOSE_REAPER || 'on') !== 'off') {
        try {
          this.dependencies.recordingManager.startComposeReaper({
            intervalMs: parseInt(process.env.LVS_COMPOSE_REAPER_INTERVAL_MS, 10) || 300000,
            limit: parseInt(process.env.LVS_COMPOSE_REAPER_BATCH, 10) || 5,
          });
          log.info('compose reaper started');
        } catch (err) {
          log.warn({ err: err && err.message }, 'compose reaper failed to start (ignoring)');
        }
      }

      // Drain function: rebuild the storage backend from the per-recording
      // channel config and re-issue the putFile. Recording config may have
      // mutated since the original attempt; we accept that — the s3Key is
      // stable from the original enqueue. If the channel record is gone
      // entirely we fall back to a bare s3 backend using AWS_* env credentials
      // (same as the original S3Backend default-path).
      const { createBackend } = require('./storage');
      const fs = require('fs');
      uploadRetry.start(async (entry) => {
        if (!entry || !entry.localPath || !entry.s3Key) {
          throw new Error('malformed retry entry');
        }
        // Skip silently if the local file has been GC'd — we can't recover.
        if (!fs.existsSync(entry.localPath)) {
          throw new Error('local file missing');
        }
        let backend;
        try {
          const ch = await this.dependencies.channelStore.get(entry.arn);
          const cfg = (ch && ch.recordingConfiguration) || {};
          backend = createBackend({
            destination: cfg.destination || 's3',
            outputDir: process.env.RECORDING_DIR || '/tmp/recordings',
            s3: cfg.s3 || (entry.s3Bucket ? { bucket: entry.s3Bucket } : {}),
            gcs: cfg.gcs,
            azure: cfg.azure,
          });
        } catch (err) {
          throw new Error(`backend init failed: ${err.message}`);
        }
        await backend.putFile(entry.s3Key, entry.localPath, 'video/mp4');
      });

      // hub#1275 — mux-repair drain function (src/recording/muxRepairWorker.js).
      // Re-muxes the degraded segment or per-peer leg (`ffmpeg -c copy
      // -movflags +faststart`), verifies it, re-uploads it to the same key
      // and records the result on the record. A source no longer on this
      // pod is repaired from a copy fetched from storage when the entry
      // carries the recording's storage snapshot. Resolving
      // {repaired:false} commits the file to `truncated` (queue gives up);
      // throwing triggers backoff retry.
      const { createMuxRepairFn } = require('./recording/muxRepairWorker');
      recordingRepair.start(createMuxRepairFn({
        recordingManager: this.dependencies.recordingManager,
        // Entries enqueued before they carried a storage snapshot: rebuild
        // the backend from the channel's current recording config.
        legacyBackend: async (entry) => {
          const ch = await this.dependencies.channelStore.get(entry.arn);
          const cfg = (ch && ch.recordingConfiguration) || {};
          return createBackend({
            destination: cfg.destination || entry.destination || 's3',
            outputDir: process.env.RECORDING_DIR || '/tmp/recordings',
            s3: cfg.s3 || {},
            gcs: cfg.gcs,
            azure: cfg.azure,
          });
        },
      }));
    }

    // ThumbnailManager — periodic JPEG snapshots per channel for dashboard previews
    this.dependencies.thumbnailManager = new ThumbnailManager({
      router: this.dependencies.router,
      routerFor: (arn) => this.dependencies.transportManager.routerForRoom(arn),
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
      webhookDispatcher: this.dependencies.webhookDispatcher,
      outputDir: process.env.THUMBNAIL_DIR || '/tmp/thumbnails',
    });
    this.dependencies.thumbnailManager.startTickLoop(5000);
    // Recording interval thumbnails (recordingConfiguration.thumbnailConfiguration)
    // take their frames from the ThumbnailManager pipeline above.
    if (this.dependencies.recordingManager) {
      this.dependencies.recordingManager.attachThumbnailRecorder(new RecordingThumbnailRecorder({
        thumbnailManager: this.dependencies.thumbnailManager,
      }));
    }

    // Timed metadata (IVS PutMetadata): POST /:arn/timed-metadata queues,
    // the HLS playlist route renders the queue as EXT-X-DATERANGE.
    this.dependencies.timedMetadataQueue = new TimedMetadataQueue();

    // HlsMuxer — per-channel LL-HLS pipeline (PlainTransport → FFmpeg → .m3u8)
    this.dependencies.hlsMuxer = new HlsMuxer({
      timedMetadataQueue: this.dependencies.timedMetadataQueue,
      router: this.dependencies.router,
      routerFor: (arn) => this.dependencies.transportManager.routerForRoom(arn),
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
      outputDir: process.env.HLS_DIR || '/tmp/hls',
    });
    // K11: tick loop retries ensureChannel() for channels whose WHIP
    // publisher hasn't finished DTLS handshake yet, and tears down dead
    // sessions. Same cadence as ThumbnailManager. Without this, the
    // first GET /hls/playlist.m3u8 created an empty session that never
    // recovered when DTLS finally connected.
    this.dependencies.hlsMuxer.startTickLoop(3000);

    // Clips: VOD cuts of finished recordings. The coordination façade is
    // built later (initializeCluster), so it is looked up per clip.
    if (this.dependencies.recordingManager) {
      this.dependencies.clipManager = new ClipManager({
        channelStore: this.dependencies.channelStore,
        recordingManager: this.dependencies.recordingManager,
        redis: this.dependencies.channelRedis,
        coordination: () => this.dependencies.coordination,
        nodeId: this.config.nodeId,
      });
    }

    log.info('services initialized');
  }

  /**
   * New path: initialize distributed-core Cluster for peer-to-peer coordination.
   * Replaces initializeMeshCoordination + registerWithCluster.
   */
  async initializeCluster() {
    const clusterAdapter = new ClusterAdapter(this.config.nodeId, {
      redisUrl: this.config.redisUrl,
      clusterPort: this.config.clusterPort,
      seedNodes: this.config.seedNodes,
      failureDetection: this.config.failureDetection,
      registryType: this.config.registryType,
    });

    await clusterAdapter.initialize();

    this.dependencies.clusterAdapter = clusterAdapter;

    // Wire EntityRegistryMeshAdapter as the redisMesh drop-in replacement.
    // All consuming code reads
    // dependencies.redisMesh — this adapter routes those calls through
    // distributed-core's EntityRegistry scopes instead of Redis.
    this.dependencies.redisMesh = new EntityRegistryMeshAdapter(clusterAdapter);

    // Bridge MetricsManager to distributed-core MetricsRegistry
    this.dependencies.metricsManager._dcMetrics = clusterAdapter.metrics;

    // Wire RouterManager to use cluster adapter for PubSub and node discovery
    this.dependencies.routerManager.setClusterAdapter(clusterAdapter);

    // Enable cross-pod fan-out for stream events. Without this, a /ws shim
    // subscriber connected to a pod where the publisher DIDN'T land doesn't
    // see producer.added until something else drives a mesh pipe — which
    // breaks the shim's auto-subscribe flow for the first viewer. Publishes
    // on this pod fan out to all pods via clusterAdapter.pubsub; each pod
    // re-emits to its own local /ws subscribers (sourceNodeId echo-suppression
    // prevents loops).
    this.dependencies.streamEventsHub.setClusterAdapter(clusterAdapter, this.config.nodeId);
    // Wave 6 Stream D — membership-aware unicast wiring. With both deps
    // wired the hub can resolve per-arn pod sets via RoomMembership and
    // unicast through PeerMessaging instead of broadcasting on the
    // O(N) pubsub topic. Transport selection is gated by
    // STREAM_EVENTS_TRANSPORT (defaults 'dual' — both paths active, the
    // receive-side eventId dedup absorbs the duplicate). Inbound peer
    // delivery routes through clusterAdapter.peerDispatcher, registered
    // here BEFORE meshPipeManager.start() so the handler is already
    // installed when the dispatcher starts.
    if (this.dependencies.roomMembership) {
      this.dependencies.streamEventsHub.setRoomMembership(this.dependencies.roomMembership);
    }
    if (clusterAdapter.peerMessaging) {
      this.dependencies.streamEventsHub.setPeerMessaging(clusterAdapter.peerMessaging);
    }
    if (clusterAdapter.peerDispatcher) {
      this.dependencies.streamEventsHub.registerPeerDispatcher(clusterAdapter.peerDispatcher);
    }

    // DenyList — wire the clusterAdapter so add/remove events fan out to
    // every pod. DenyListWatcher then closes matching local transports
    // on each pod (hub#1249 cross-pod revocation).
    this.dependencies.denyList.clusterAdapter = clusterAdapter;
    this.dependencies.denyListWatcher = new DenyListWatcher({
      denyList: this.dependencies.denyList,
      transportManager: this.dependencies.transportManager,
      streamEventsHub: this.dependencies.streamEventsHub,
    });
    this.dependencies.denyListWatcher.start();

    this.dependencies.publishControl.setClusterAdapter(clusterAdapter);
    this.dependencies.publishControlWatcher = new PublishControlWatcher({
      publishControl: this.dependencies.publishControl,
      transportManager: this.dependencies.transportManager,
    });
    this.dependencies.publishControlWatcher.start();

    // Viewer-session revokes reach every pod over the same pubsub (plus a
    // periodic resync from Redis); each pod closes its own WHEP transports
    // for the revoked viewer.
    this.dependencies.viewerRevocations.setClusterAdapter(clusterAdapter);
    this.dependencies.viewerRevocationWatcher = new ViewerRevocationWatcher({
      viewerRevocations: this.dependencies.viewerRevocations,
      transportManager: this.dependencies.transportManager,
    });
    this.dependencies.viewerRevocationWatcher.start();
    this.dependencies.viewerRevocations.start();
    this.dependencies.viewerCounts.start();

    // Handle room reclaim after node failure: re-create the room shell so new
    // participants are routed here. Existing participants on the dead node must
    // reconnect (MediaSoup transports are not transferable).
    clusterAdapter.onRoomReclaimed = (roomId, metadata) => {
      log.info({ roomId }, 'reclaim — re-creating room shell');
      const roomManager = this.dependencies.roomManager;
      if (!roomManager.getRoom(roomId)) {
        roomManager.createRoom({
          roomId,
          metadata: metadata || {},
        }).catch(err => {
          log.error({ roomId, err: err.message }, 'reclaim — failed to re-create room');
        });
      }
    };

    // Also expose on dependencies for API handlers
    this.dependencies.nodeId = this.config.nodeId;

    // Wire ChannelOwnershipRouter backed by ResourceRouter (Raft).
    // Ownership is always-on: Raft-backed channel claims replace Redis TTL.
    if (clusterAdapter.router) {
      const ownershipRouter = new ChannelOwnershipRouter({
        router: clusterAdapter.router,
        nodeId: this.config.nodeId,
      });
      this.dependencies._channelOwnershipRouter = ownershipRouter;
      this.dependencies.channelOwnership = ownershipRouter;

      // Wire resource:orphaned → tear down pipes for dead channels
      clusterAdapter.router.on('resource:orphaned', (handle) => {
        const resourceId = handle.resourceId || handle.entityId;
        if (!resourceId || !resourceId.startsWith('channels:')) return;
        const arn = resourceId.slice(9);
        log.info({ arn, prevOwnerNodeId: handle.ownerNodeId }, 'channel orphaned — tearing down pipes');
        const mpm = this.dependencies.meshPipeManager;
        if (mpm && typeof mpm.teardownPipesForRoom === 'function') {
          // Only the orphaned owner's piped producers: if a new owner has
          // already piped the room here (fenced takeover, lane V1), its
          // producers must survive the old owner's orphan event.
          mpm.teardownPipesForRoom(arn, { sourceNodeId: handle.ownerNodeId || undefined }).catch(err => {
            log.error({ arn, err: err.message }, 'failed to tear down pipes for orphaned channel');
          });
        }
      });

      // Channel reclaim: when AutoReclaimPolicy claims a dead node's channel
      // on this node, log it. The channel won't have active media (mediasoup
      // transports aren't transferable), but ownership is preserved so the
      // next WHIP publish on this ARN doesn't 307 to a dead node.
      clusterAdapter.onChannelReclaimed = (arn) => {
        log.info({ arn, nodeId: this.config.nodeId }, 'channel reclaimed after node failure');
      };
    }

    // ChannelRouter — IVS-parity channel routing primitive.
    // Wraps ResourceRouter (entity registry of who owns each ARN) with a
    // fenced lease per channel (distributed-core FencedLease, lane V1) so
    // Redis sees `lvs:lock:channel-owner:<arn>` (+ its `:fence` token) and
    // operators can reason about ownership without poking the entity store.
    // Exposes the WHIP/WHEP/WS URL formatting and cluster topology view
    // consumed by /api/route/:arn + /api/cluster/topology.
    //
    // Stamp browserUrl + iceTcpAddress into the local node metadata.tags so
    // they propagate over gossip. ClusterManager reads nodeMetadata.tags on
    // every outbound NodeInfo, so mutating the tags map here is sufficient
    // — peers see the values on the next gossip round. Without this, peers
    // can't format URLs for channels owned on this pod.
    const browserUrl = process.env.LVS_BROWSER_URL
      || `http://${process.env.HOST || 'localhost'}:${this.config.sfuPort}`;
    const iceTcpAddress = process.env.LVS_BROWSER_ICE_TCP
      || `${this.config.mediasoupAnnouncedIp || 'localhost'}:${(parseInt(process.env.MEDIASOUP_RTC_TCP_PORT, 10) || 40001)}`;
    if (clusterAdapter.clusterManager) {
      const cm = clusterAdapter.clusterManager;
      // nodeMetadata is private but mutable — same pattern as anywhere
      // dcore exposes a config object by reference. Falls back to an
      // empty tags object on first stamp.
      if (!cm.nodeMetadata) cm.nodeMetadata = {};
      cm.nodeMetadata.tags = {
        ...(cm.nodeMetadata.tags || {}),
        browserUrl,
        iceTcpAddress,
      };
    }
    this._channelRouter = new ChannelRouter({
      cluster: clusterAdapter.cluster,
      redisClient: this.dependencies.channelRedis && this.dependencies.channelRedis.client,
      nodeId: this.config.nodeId,
      browserUrl,
      iceTcpAddress,
    });
    this.dependencies.channelRouter = this._channelRouter;
    // Fencing (lane V1): mesh fan-out stamps and checks the channel lease's
    // fencing token through the router.
    if (this.dependencies.meshPipeManager
        && typeof this.dependencies.meshPipeManager.setOwnershipFence === 'function') {
      this.dependencies.meshPipeManager.setOwnershipFence(this._channelRouter);
    }

    // Build coordination façade — unified interface for all callers
    this.dependencies._clusterAdapter = clusterAdapter;
    this.dependencies.coordination = buildCoordination(this.dependencies);

    // ── Peer-load gossip (TD-20) ────────────────────────────────────────────
    // Each pod publishes a small load summary every 5s to Redis (egressBps +
    // channelCount + cpuPct). Any pod can read the cluster-wide map to
    // decide if it's over- or under-loaded relative to the mean. Wired here
    // because it's the data source RebalancePolicy needs below.
    this.dependencies.peerLoadGossip = new PeerLoadGossip({
      redisMesh: this.dependencies.channelRedis,
      nodeId: this.config.nodeId,
    });
    this.dependencies.peerLoadGossip.start(() => defaultLoadSampler({
      transportManager: this.dependencies.transportManager,
      channelOwnership: this.dependencies.channelOwnership,
      qoeCollector: this.dependencies.qoeCollector,
      // hub#topology-enrich — surface localConsumers/localProducers/
      // pipedProducers/pipeCount/activeChannels through gossip so
      // /api/cluster/topology can render the cluster-wide picture from a
      // single HTTP call (latency-bounded by the gossip cache, not a
      // per-peer RPC fan-out).
      meshPipeManager: this.dependencies.meshPipeManager,
    }));

    // hub#topology-enrich — wire the enrichment data sources into the
    // ChannelRouter so `getTopology()` can build the per-pod load-summary
    // breakdown for /api/cluster/topology. peerLoadGossip was constructed
    // after ChannelRouter (line ordering: router → gossip), so the wiring
    // happens here as a post-construction attach.
    if (this._channelRouter && typeof this._channelRouter.setEnrichmentDeps === 'function') {
      this._channelRouter.setEnrichmentDeps({
        peerLoadGossip: this.dependencies.peerLoadGossip,
        roomManager: this.dependencies.roomManager,
        transportManager: this.dependencies.transportManager,
      });
    }

    // ── RebalanceManager (TD-20 phase 3) ────────────────────────────────────
    // Periodic rebalancer: walks locally-owned channels every 30s; if this
    // pod's egressBps is >30% above the cluster mean (and P95 over a 60s
    // window agrees), transfers ownership of the worst channels to the
    // least-loaded peer. Stickiness-of-placement is preserved while still
    // distributing load when channels grow asymmetrically — e.g. one pod
    // attracts a viral stream while others sit idle.
    //
    // The placement strategy is the same MediaSoupLoadPlacement used at
    // initial claim, so transfers converge to the same ideal owner.
    // maxTransfersPerSecond=2 because SFU transfers tear down the producer
    // on the source pod and re-pipe it from the new owner — expensive
    // compared to a pure-coordinator transfer.
    //
    // distributed-core 0.39.0 moved the public surface from RebalancePolicy
    // to RebalanceManager: the manager wraps the underlying RebalancePolicy,
    // drives the periodic timer at the manager level (autoRebalanceIntervalMs),
    // and re-emits the policy's rebalance:* events unchanged so this site's
    // listeners keep working untouched.
    if (clusterAdapter.router && clusterAdapter.placement) {
      const rebalanceIntervalMs = parseInt(process.env.REBALANCE_INTERVAL_MS, 10) || 30000;
      const rebalanceThreshold = (() => {
        const raw = parseFloat(process.env.REBALANCE_THRESHOLD_ABOVE_MEAN);
        return Number.isFinite(raw) && raw > 0 ? raw : 0.30;
      })();
      const rebalanceMaxTps = parseInt(process.env.REBALANCE_MAX_TRANSFERS_PER_SECOND, 10) || 2;
      this.dependencies.rebalanceManager = new RebalanceManager(
        clusterAdapter.router,
        clusterAdapter.clusterManager,
        {
          autoRebalanceIntervalMs: rebalanceIntervalMs,
          rebalancePolicy: {
            strategy: clusterAdapter.placement,
            jitterMs: 2000,
            maxTransfersPerSecond: rebalanceMaxTps,
            thresholdAboveMean: rebalanceThreshold,
            peerLoadProvider: this.dependencies.peerLoadGossip.peerLoadProvider.bind(this.dependencies.peerLoadGossip),
          },
        },
      );
      // Surface rebalance decisions in the logs so operators can see the
      // policy doing its job (or not). Emit at info level — these fire
      // every 30s and the pass-evaluated event is the heartbeat.
      const rm = this.dependencies.rebalanceManager;
      rm.on('rebalance:evaluated', (e) => {
        // Suppress pass-complete heartbeat on single-node clusters — it's noise.
        if ((this.dependencies.metricsManager._clusterSize || 1) <= 1) return;
        log.info({ ...e }, 'rebalance pass complete');
      });
      rm.on('rebalance:transferred', (e) => {
        log.info({ ...e }, 'channel ownership transferred for load-balancing');
      });
      rm.on('rebalance:skipped', (e) => {
        // Suppress skipped events entirely on single-node clusters — no peers
        // means peer-load-unavailable fires every pass and is pure noise.
        if ((this.dependencies.metricsManager._clusterSize || 1) <= 1) return;
        // Below-threshold is the normal idle-cluster case; log at debug.
        // Other reasons (peer-load-unavailable, ideal-not-alive, etc.) are
        // operationally interesting.
        if (e && e.reason === 'below-threshold') {
          log.debug({ ...e }, 'rebalance skipped');
        } else {
          log.info({ ...e }, 'rebalance skipped');
        }
      });
      rm.on('rebalance:failed', (e) => {
        log.warn({ ...e }, 'rebalance transfer failed');
      });
      await rm.start();
      log.info({
        intervalMs: rebalanceIntervalMs,
        thresholdAboveMean: rebalanceThreshold,
        maxTransfersPerSecond: rebalanceMaxTps,
      }, 'RebalanceManager started');
    } else {
      log.info('RebalanceManager NOT started (router or placement strategy missing)');
    }

    // Re-wire meshPipeManager with coordination now that it's available.
    // Phase F mesh-pipe RPC always rides distributed-core PeerMessaging — the
    // legacy HTTP fan-out path was deleted (hub#1007). MeshPipeManager.start()
    // registers handlers + routes outbound RPC via the dispatcher.
    if (this.dependencies.meshPipeManager) {
      this.dependencies.meshPipeManager.coordination = this.dependencies.coordination;
      this.dependencies.meshPipeManager.peerMessaging = clusterAdapter.peerMessaging;
      this.dependencies.meshPipeManager.peerDispatcher = clusterAdapter.peerDispatcher;
      // Wire member:left → outer-map cleanup (Wave 8 Stream 8.4).
      if (clusterAdapter.clusterManager) {
        this.dependencies.meshPipeManager.setClusterManager(clusterAdapter.clusterManager);
      }
    }

    // Leader-elected singleton workers — only one pod in the cluster runs each.
    // RecordingGc: prunes expired recording entries past their TTL.
    // ChannelReaper: prunes ghost channels (no live owner key + age > 4h).
    // Both are no-ops on followers; election state flips drive start/stop.
    // RECORDING_GC_ENABLED defaults true; set to false to disable GC (emergency kill-switch).
    const recordingGc = flags.RECORDING_GC_ENABLED ? new RecordingGc({
      redisMesh: this.dependencies.channelRedis,
      outputDir: process.env.RECORDING_DIR || '/tmp/recordings',
      nodeId: this.config.nodeId,
    }) : null;
    const channelReaper = new ChannelReaper({
      channelStore: this.dependencies.channelStore,
      sessionStore: this.dependencies.sessionStore,
      // Zombie-sweep deps (state-machine P0 — AUDIT-STATE-MACHINES-2026-06-13 #3).
      // channelRouter is constructed above (line ~993) before the singletons
      // block, so it is available here. roomManager is built in initializeManagers
      // and is always available at this point.
      channelRouter: this.dependencies.channelRouter || null,
      roomManager: this.dependencies.roomManager || null,
    });
    this.dependencies.recordingGc = recordingGc;
    this.dependencies.channelReaper = channelReaper;

    // Wave 8 Stream 8.7 — recording crash recovery sweeper. Finds recording
    // sessions orphaned by pod death and transitions them to failed:incomplete
    // within 60s. Feature-gated by RECORDING_CRASH_RECOVERY_ENABLED (default
    // false for one deploy cycle). Only wired when the recording subsystem is
    // active (recordingSessionRegistry is set) AND the flag is ON.
    let recordingSweeper = null;
    if (
      process.env.RECORDING_CRASH_RECOVERY_ENABLED === 'true' &&
      this.dependencies.recordingSessionRegistry
    ) {
      recordingSweeper = new RecordingSweeper({
        registry: this.dependencies.recordingSessionRegistry,
        channelRedis: this.dependencies.channelRedis,
        coordination: this.dependencies.coordination || null,
        nodeId: this.config.nodeId,
      });
      this.dependencies.recordingSweeper = recordingSweeper;
    }

    // Cluster-aware RoomMembership SREM sweep. Flag-gated and OFF by
    // default — the existing tombstone TTL (ttlSec*2 = 120s) is the
    // baseline eviction path. When ON, the singleton leader runs a
    // 30s SCAN sweep over `lvs:room-viewers:*` and SREMs any podId
    // not in the dcore ALIVE snapshot, shrinking the eviction window
    // from ~120s to ~30s after FailureDetector marks the peer dead.
    let roomMembershipSweeper = null;
    if (flags.RM_DEAD_POD_SWEEP_ENABLED && this.dependencies.roomMembership) {
      // Hand the coordination façade to the RoomMembership instance
      // so the sweep can read the ALIVE pod snapshot. We do this here
      // (vs. at construction time in initializeManagers) because the
      // façade is built much later in initializeCluster.
      this.dependencies.roomMembership.coordination = this.dependencies.coordination;
      const rm = this.dependencies.roomMembership;
      // Thin worker adapter — SingletonManager expects { start, stop }.
      // The leader pod starts the sweep timer; followers don't even
      // construct this object (it's wired into the SingletonManager
      // dep bag here, but only the leader-elected start() will fire).
      roomMembershipSweeper = {
        start() { rm.startClusterSweep(); },
        async stop() { rm.stopClusterSweep(); },
      };
    }
    this.dependencies.roomMembershipSweeper = roomMembershipSweeper;

    this.dependencies.singletonManager = new SingletonManager({
      // FencedLease-backed election (replaces the ClusterLeaderElection
      // path). `channelRedis` carries the connected node-redis client and
      // is the same instance every singleton + channelStore + sessionStore
      // already share. `clusterAdapter` is kept for the metrics gauge hop
      // only — no longer load-bearing for election.
      channelRedis: this.dependencies.channelRedis,
      nodeId: this.config.nodeId,
      clusterAdapter,
      recordingGc,
      channelReaper,
      roomMembershipSweeper,
      // Wave 8 Stream 8.7 — undefined when flag is off; SingletonManager skips
      // candidates with falsy worker references.
      recordingSweeper,
    });
    await this.dependencies.singletonManager.start();

    log.info('distributed-core cluster initialized');
  }

  async initializeServers() {
    // Create SFU server
    const sfuApp = express();
    // Expose WHIP/WHEP-relevant headers so cross-origin browsers (the
    // websocket-gateway frontend at :15174 hits the SFU at :3901
    // directly — no vite proxy) can read them. Without this, browsers
    // receive but hide Location/ETag from JS, and the WHIP/WHEP client
    // bails because !location → silent in-flight teardown → ghost
    // participant with all-ended tracks stuck in the React tile.
    const { CORS_EXPOSED_HEADERS } = require('./utils/constants');
    // CORS origin allowlist (Wave 9.1, reworked). Default '*' keeps any
    // browser origin working; operator pins LVS_CORS_ORIGINS to a
    // comma-separated allowlist to tighten. With an allowlist active,
    // corsOriginGuard 403s disallowed origins explicitly (counted via
    // sfu_http_cors_denied_total + warn-logged with the origin) BEFORE
    // cors() runs — the previous version passed an Error to the cors
    // origin callback, which surfaced every denial as a stack-trace 500
    // and would have read as an SFU outage on dashboards. cors() itself
    // now runs in plain echo mode (origin: true) and never errors; the
    // per-origin echo is what lets browsers send Authorization headers.
    const { parseCorsOrigins, corsOriginGuard, bodyErrorHandler } =
      require('./middleware/httpHardening');
    const corsConfig = parseCorsOrigins(process.env.LVS_CORS_ORIGINS);
    if (!corsConfig.wildcard) {
      sfuApp.use(corsOriginGuard(corsConfig.allowlist));
    }
    sfuApp.use(cors({
      origin: true,
      exposedHeaders: CORS_EXPOSED_HEADERS,
    }));
    // NOTE: deliberately NO global express.json() here. A global parser
    // consumes the body before any router runs, which silently disables
    // every per-route express.json({limit}) cap (body-parser skips when
    // req._body is set) — the Wave 9.1 "256kb cap" actually RAISED the
    // effective limit on routes that declared 4kb. Body parsing is
    // per-route: each body-reading route mounts its own parser with an
    // explicit limit (see src/handlers/api/index.js and
    // src/api/channels/index.js). Parser failures are classified by
    // bodyErrorHandler (mounted last) into 413/400 + metrics.
    this._bodyErrorHandler = bodyErrorHandler();

    // hub#1233 — per-request traceparent + req.log child. Reads incoming
    // W3C `traceparent` (websocket-gateway already injects on its outbound
    // SFU calls), generates one when absent so direct curl tests still
    // carry a correlation id. Must mount before `/api` so every WHIP,
    // WHEP, chat-tokens, timed-metadata, clips, playlist handler sees
    // `req.log` already bound.
    const traceContext = require('./middleware/traceContext');
    sfuApp.use(traceContext({ subsystem: 'api-channels' }));

    // Mount API routes. Expose the distributed-core Cluster facade as
    // `kernel` so cluster/snapshot + metrics-bridge can read membership
    // from gossip instead of falling back to the redis-mesh view. Without
    // this, `dcore_cluster_size` stays at 0 even when gossip is healthy
    // and `source` reports `"redis"` despite the dcore flip being live.
    sfuApp.use('/api', apiRoutes({
      ...this.dependencies,
      kernel: this.dependencies.clusterAdapter && this.dependencies.clusterAdapter.cluster,
      nodeId: this.config.nodeId,
      // Expose the Application so handlers can reach `getChannelRouter()`.
      // Preferred path is `deps.channelRouter` (already on dependencies),
      // but `deps.app.getChannelRouter()` is kept as a back-compat hook for
      // the inlined WHIP handler in src/api/channels/index.js.
      app: this,
    }));

    this.dependencies.nodeId = this.config.nodeId;

    // React SPA served at /ui (built into public/ui by the Docker ui-build stage)
    sfuApp.use('/ui', express.static(path.join(__dirname, '..', 'public', 'ui')));
    sfuApp.get('/ui/*', (req, res) => {
      res.sendFile(path.join(__dirname, '..', 'public', 'ui', 'index.html'));
    });

    this.servers.sfuServer = sfuApp.listen(this.config.sfuPort, () => {
      log.info({ port: this.config.sfuPort }, 'SFU server running');
    });

    // Stage discovery WS — IVS-compat /ws endpoint consumed by web-broadcast-shim
    // Stage SDK. Must be attached before WebSocketHandler/Socket.IO so its
    // upgrade listener fires first; non-matching paths fall through.
    const stageWss = stageWsServer.attach(this.servers.sfuServer, {
      streamEventsHub: this.dependencies.streamEventsHub,
      // Kicked participants are refused on subscribe (close code 4403), and
      // their open sockets are closed when the kick lands (4410).
      denyList: this.dependencies.denyList,
      // roomManager enables producer replay to late joiners (see stageWsServer).
      roomManager: this.dependencies.roomManager,
      // transportManager lets the late-joiner replay include the current
      // producer-state envelope (mute icons stay correct on join).
      transportManager: this.dependencies.transportManager,
      // Wave 5: sessionStore arbitrates cross-tab ownership via
      // SETNX session:<sid>:owner:<memberId>. Absent → legacy behavior
      // (every tab treats itself as the owner).
      sessionStore: this.dependencies.sessionStore,
      // nodeId enables the hub#1245 lastEventId gap-replay path — a client's
      // lastEventId is only comparable against frames originated on the
      // same pod. Falls back to the hub's nodeId if omitted.
      nodeId: this.config.nodeId,
      // viewer-count.changed frames for this pod's sockets.
      viewerCounts: this.dependencies.viewerCounts,
    });
    // Stage sockets count as participant connections (ListParticipants).
    if (this.dependencies.participants) this.dependencies.participants.attachStageSockets(stageWss);

    // IVS Chat-compatible WS — /api/channels/:arn/chat/socket. Disjoint path
    // from stageWsServer and Socket.IO, so they coexist on the same http server.
    chatWsServer.attach(this.servers.sfuServer, {
      chatHub: this.dependencies.chatHub,
      // viewer-count:changed EVENT frames for this pod's sockets.
      viewerCounts: this.dependencies.viewerCounts,
    });

    // Socket.IO — now only the operator dashboard's cluster event stream,
    // admin-token gated at the handshake (see src/websocket/index.js). The
    // legacy room/webrtc/call signalling events were removed.
    this.dependencies.webSocketHandler = new WebSocketHandler(
      this.servers.sfuServer,
      this.dependencies
    );
    const io = this.dependencies.webSocketHandler.initialize();

    // Cluster event stream — aggregates all state changes for dashboard clients
    this.dependencies.clusterEventStream = new ClusterEventStream({
      io,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
      transportManager: this.dependencies.transportManager,
      clusterAdapter: this.dependencies.clusterAdapter || null,
      hlsMuxer: this.dependencies.hlsMuxer,
    });

    // Every node can serve visualization data — no dedicated coordinator needed
    sfuApp.get('/api/visualization', (req, res) => {
      res.json(this.dependencies.clusterAdapter.getVisualizationData());
    });

    // Terminal error middleware — MUST stay the last layer added to sfuApp
    // (express matches layers in registration order; anything registered
    // after this escapes classification). Converts body-parser failures to
    // 413/400 + sfu_http_body_rejected_total and counts anything else as
    // sfu_http_unhandled_error_total before responding 500 — previously
    // there was NO error middleware, so every middleware error (including
    // CORS denials) fell through to express's default stack-trace 500.
    sfuApp.use(this._bodyErrorHandler);

    // Optionally start the web dashboard server on this node
    if (process.env.IS_DASHBOARD === 'true') {
      this.servers.webServer = new WebServer({
        port: this.config.webPort,
        // Point dashboard proxy at this node's own SFU API
        coordinatorUrl: `http://localhost:${this.config.sfuPort}`,
      });
      await this.servers.webServer.start();
    }

    // Start mesh pipe manager for cross-node fan-out
    if (this.dependencies.meshPipeManager) {
      this.dependencies.meshPipeManager.start();
    }

    // Tap restore + producer-churn poller. Persisted tap configs in Redis
    // are only useful if something wakes them up after pod restart or after
    // a producer drops and reconnects. The poller re-armed tap manager calls
    // restoreFromRedis() every TAP_RESTORE_INTERVAL_MS (default 30s); each
    // call is idempotent — only taps whose channel has a producer of the
    // requested kind get re-established, the rest stay in Redis.
    if (this.dependencies.tapManager) {
      try {
        const restored = await this.dependencies.tapManager.restoreFromRedis();
        if (restored > 0) log.info({ restored }, 'taps restored on boot');
      } catch (err) {
        log.warn({ err: err.message }, 'tap restore on boot failed');
      }
      const tapPollMs = parseInt(process.env.TAP_RESTORE_INTERVAL_MS, 10) || 30000;
      this._tapRestoreInterval = setInterval(() => {
        this.dependencies.tapManager.restoreFromRedis().catch((err) => {
          log.warn({ err: err.message }, 'tap restore poll failed');
        });
      }, tapPollMs);
      if (typeof this._tapRestoreInterval.unref === 'function') {
        this._tapRestoreInterval.unref();
      }
    }

    // Start QoE collector and stream health monitor now that transports are ready
    this.dependencies.qoeCollector.start({
      transportManager: this.dependencies.transportManager,
      meshPipeManager: this.dependencies.meshPipeManager,
    });
    this.dependencies.streamHealthMonitor.start();
    this.dependencies.webhookDispatcher.startRetryWorker();

    // Periodic transport health logger — single structured log line every 30s
    startTransportHealthLog({
      transportManager: this.dependencies.transportManager,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
    });

    // Background reaper — cleans stuck transports and empty rooms every 30s
    startTransportReaper({
      transportManager: this.dependencies.transportManager,
      roomManager: this.dependencies.roomManager,
    });
  }

  /**
   * Periodic metrics publishing via distributed-core PubSub.
   * Replaces startStatsReporting + registerWithCluster.
   */
  startMetricsPublishing() {
    const clusterMetrics = require('./observability/cluster-metrics');
    const { updateClusterMetrics } = require('./cluster/metrics-bridge');
    if (this.dependencies.admissionGate) {
      const stats = this.dependencies.admissionGate.getStats();
      clusterMetrics.setAdmissionGateCapacity(stats.maxConcurrent);
    }
    // Track previous mediasoup worker rusage + wall-clock so we can derive
    // a per-interval CPU delta (mediasoup.Worker.getResourceUsage() returns
    // cumulative-since-start values, not instantaneous). The default
    // process_cpu_user_seconds_total only measures the Node.js process —
    // useless as a load signal because the heavy work happens in the C++
    // workers.
    // Per worker: pid -> { cpuSec, ts }. Keyed by pid so a restarted
    // worker (fresh cumulative counters) starts a fresh baseline instead of
    // producing a negative delta.
    const _prevWorkerCpu = new Map();
    setInterval(() => {
      try {
        // Keep MetricsManager aware of current cluster size so it can suppress
        // scale-down signals when this is the only node.
        try {
          const aliveNodes = this.dependencies.clusterAdapter.getAliveNodes?.() ?? [];
          this.dependencies.metricsManager._clusterSize = Math.max(1, aliveNodes.length);
        } catch (_) {}

        // Compute current metrics (also updates MetricsRegistry gauges via bridge)
        const metrics = this.dependencies.metricsManager.getMetrics();
        const load = metrics.nodeStats.load;

        // Publish load to cluster so other nodes can make placement decisions
        this.dependencies.clusterAdapter.publishLoad(load);

        if (this.dependencies.admissionGate) {
          const stats = this.dependencies.admissionGate.getStats();
          clusterMetrics.setAdmissionGateInflight(stats.inFlight);
          if (stats.maxConcurrent > 0 && Number.isFinite(stats.maxConcurrent)) {
            clusterMetrics.setAdmissionGateUtilization(stats.inFlight / stats.maxConcurrent);
          }
        }

        // Session count = active producers + consumers across all transports.
        // Used by the custom-metrics HPA as the primary autoscaling signal,
        // because CPU is a bad proxy for SFU load (opus-only passthrough is
        // CPU-cheap; VP9 transcode is CPU-expensive at 5x fewer sessions).
        if (this.dependencies.transportManager) {
          const tm = this.dependencies.transportManager;
          const producers = (typeof tm.getProducerCount === 'function') ? tm.getProducerCount() : 0;
          const consumers = (typeof tm.getConsumerCount === 'function') ? tm.getConsumerCount() : 0;
          clusterMetrics.setActiveSessions((Number(producers) || 0) + (Number(consumers) || 0));
        }

        // Mediasoup worker CPU. getResourceUsage() returns cumulative
        // user + system seconds since worker boot; we compute deltas to
        // derive both a monotonic counter and an instantaneous gauge.
        // Wrapped in async-then so the metrics loop never awaits — if a
        // worker handle has died mid-sample we just skip this tick.
        //
        // Every worker in the pool is sampled (this used to read worker 0
        // only, while the gauge's help text claimed a sum across workers).
        // The sum feeds the existing pod-level gauge/counter; each worker
        // also gets its own lvs_mediasoup_worker_cpu_ratio{worker}.
        const pool = this.dependencies.workerPool;
        const poolWorkers = pool && Array.isArray(pool.workers) ? pool.workers : [];
        if (pool && typeof pool.getLoadSnapshot === 'function') {
          try { clusterMetrics.setWorkerPlacement(pool.getLoadSnapshot()); } catch (_) {}
        }
        const samples = poolWorkers.map((w, index) => {
          if (!w || w.closed || typeof w.getResourceUsage !== 'function') return Promise.resolve(null);
          return w.getResourceUsage().then((usage) => {
            const cpuSec = ((Number(usage.ru_utime) || 0) + (Number(usage.ru_stime) || 0)) / 1000; // ms → s
            return { index, pid: w.pid, cpuSec };
          }).catch(() => null); // worker may be restarting; skip it this tick
        });
        Promise.all(samples).then((results) => {
          const nowMs = Date.now();
          let deltaSum = 0;
          let wallSec = 0;
          for (const r of results) {
            if (!r) continue;
            const prev = _prevWorkerCpu.get(r.pid);
            if (prev) {
              const d = Math.max(0, r.cpuSec - prev.cpuSec);
              const dw = (nowMs - prev.ts) / 1000;
              deltaSum += d;
              if (dw > 0) {
                wallSec = Math.max(wallSec, dw);
                try { clusterMetrics.setWorkerCpuRatio(r.index, d / dw); } catch (_) {}
              }
            }
            _prevWorkerCpu.set(r.pid, { cpuSec: r.cpuSec, ts: nowMs });
          }
          const livePids = new Set(results.filter(Boolean).map((r) => r.pid));
          for (const pid of _prevWorkerCpu.keys()) if (!livePids.has(pid)) _prevWorkerCpu.delete(pid);
          if (wallSec > 0) {
            clusterMetrics.incMediasoupWorkerCpuSeconds(deltaSum);
            // Fraction-of-one-core summed over workers: 1.0 = one core
            // pegged; > 1.0 = more than one core's worth.
            clusterMetrics.setMediasoupWorkerCpuPct(deltaSum / wallSec);
          }
        }).catch(() => {});

        // Drive dcore_cluster_size + dcore_failure_node_status + owned-locally
        // from the dcore kernel (or redis fallback). Without this call, those
        // gauges stay at zero even when gossip is healthy — surfaced live
        // during the 2026-05-13 Block 9 verification on the colima cluster.
        updateClusterMetrics({
          kernel: this.dependencies.clusterAdapter && this.dependencies.clusterAdapter.cluster,
          redisMesh: this.dependencies.channelRedis,
          channelOwnership: this.dependencies._channelOwnershipRouter || this.dependencies.channelOwnership,
          clusterMetrics,
        }).catch((err) => {
          log.warn({ err: err.message }, 'updateClusterMetrics failed');
        });
      } catch (error) {
        log.error({ err: error.message }, 'failed to publish metrics');
      }
    }, 5000);
  }

  async shutdown() {
    log.info('shutting down application');

    // Stop transport health logger and reaper
    stopTransportHealthLog();
    stopTransportReaper();

    // Stop cluster event stream
    if (this.dependencies.clusterEventStream) this.dependencies.clusterEventStream.stop();

    // Stop health monitor and QoE collector
    if (this.dependencies.streamHealthMonitor) this.dependencies.streamHealthMonitor.stop();
    if (this.dependencies.qoeCollector) this.dependencies.qoeCollector.stop();
    if (this.dependencies.webhookDispatcher) this.dependencies.webhookDispatcher.stop();
    if (this.dependencies.meshPipeManager) this.dependencies.meshPipeManager.stop();

    // Stop the tap-restore poller and tear down active taps. Redis records
    // are intentionally preserved so the next pod to boot can re-arm them.
    if (this._tapRestoreInterval) {
      clearInterval(this._tapRestoreInterval);
      this._tapRestoreInterval = null;
    }
    if (this.dependencies.tapManager) {
      try { await this.dependencies.tapManager.stopAll(); } catch (err) {
        log.warn({ err: err.message }, 'tapManager.stopAll failed');
      }
    }
    // Stop the retry-queue drain BEFORE recordingManager.stopAll() so a
    // last-second segment failure from the final flush doesn't race with
    // a partially-torn-down queue. The queue contents live in Redis and
    // survive — the next pod to boot picks up the drain.
    if (this.dependencies.recordingUploadRetry) {
      try { this.dependencies.recordingUploadRetry.stop(); } catch (_) {}
    }
    if (this.dependencies.recordingManager) await this.dependencies.recordingManager.stopAll();

    // Withdraw this pod's viewer counts so the cluster total drops now
    // rather than when the entries go stale.
    if (this.dependencies.viewerCounts) await this.dependencies.viewerCounts.stop();
    if (this.dependencies.viewerRevocationWatcher) this.dependencies.viewerRevocationWatcher.stop();
    if (this.dependencies.viewerRevocations) this.dependencies.viewerRevocations.stop();

    // Stop HLS muxers: SIGTERM each ffmpeg and release its consumers and
    // plain transports while the routers are still open.
    if (this.dependencies.hlsMuxer) {
      try {
        this.dependencies.hlsMuxer.stopTickLoop();
        await this.dependencies.hlsMuxer.stopAll();
      } catch (err) {
        log.warn({ err: err.message }, 'hlsMuxer.stopAll failed');
      }
    }

    // Stop the rebalancer + peer-load gossip BEFORE the cluster shuts down,
    // so we don't issue transfers against a dying router or write a final
    // load sample that lingers in Redis after we're gone.
    if (this.dependencies.rebalanceManager) {
      try { await this.dependencies.rebalanceManager.stop(); } catch (err) {
        log.warn({ err: err.message }, 'rebalanceManager.stop failed');
      }
    }
    if (this.dependencies.peerLoadGossip) {
      try { await this.dependencies.peerLoadGossip.stop(); } catch (err) {
        log.warn({ err: err.message }, 'peerLoadGossip.stop failed');
      }
    }

    // Stop leader-elected singletons BEFORE clusterAdapter shutdown — the
    // election needs the cluster lock service to release leases cleanly.
    if (this.dependencies.singletonManager) {
      await this.dependencies.singletonManager.stop();
    }

    // Release every channel ownership lease so peers re-route immediately
    // instead of waiting for the dcore FailureDetector deadTimeout. Runs
    // BEFORE clusterAdapter.shutdown so the entity-registry release messages
    // can still propagate over gossip.
    if (this._channelRouter) {
      try { await this._channelRouter.releaseAll(); } catch (err) {
        log.warn({ err: err.message }, 'channelRouter.releaseAll failed');
      }
    }

    // Stop distributed-core cluster (graceful leave)
    if (this.dependencies.clusterAdapter) {
      await this.dependencies.clusterAdapter.shutdown();
    }

    // Stop RoomMembership before tearing down the redis wrapper it shares.
    if (this.dependencies.roomMembership && this.dependencies.roomMembership.close) {
      try { await this.dependencies.roomMembership.close(); } catch (_) {}
    }

    // Disconnect channel metadata Redis
    if (this.dependencies.channelRedis && this.dependencies.channelRedis.disconnect) {
      await this.dependencies.channelRedis.disconnect();
    }

    // Close every mediasoup worker. The pool also stops any respawn loop
    // so a retry cannot spawn a worker mid-teardown. `worker` is only the
    // primary-worker alias; closing it alone left the others running.
    if (this.dependencies.workerPool) {
      try { await this.dependencies.workerPool.close(); } catch (err) {
        log.warn({ err: err.message }, 'workerPool.close failed');
      }
    } else if (this.dependencies.worker) {
      this.dependencies.worker.close();
    }

    // Close servers
    Object.values(this.servers).forEach(server => {
      if (server && server.close) {
        server.close();
      }
    });

    if (this.servers.webServer) {
      await this.servers.webServer.stop();
    }

    // Wave 8.9 — flush OTLP spans before process exit so the last batch
    // of traces is delivered to Tempo rather than dropped in-process.
    try {
      await require('./observability/tracing').shutdown();
    } catch (_) { /* tracing flush must never block shutdown */ }

    log.info('application shutdown complete');
  }

  getDependencies() {
    return this.dependencies;
  }

  getServers() {
    return this.servers;
  }

  /**
   * Public getter for the ChannelRouter primitive. Wired in
   * initializeCluster() — null before initialize() resolves. Consumed by
   * the /api/route/:arn + /api/cluster/topology handlers.
   * @returns {ChannelRouter | null}
   */
  getChannelRouter() {
    return this._channelRouter || null;
  }
}

module.exports = Application;
