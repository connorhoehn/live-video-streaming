const express = require('express');
const cors = require('cors');
const path = require('path');
const mediasoup = require('mediasoup');
const log = require('./log').child({ subsystem: 'app' });

// Core components (legacy — used only when USE_DISTRIBUTED_CORE is false)
const ClusterCoordinator = require('./core/ClusterCoordinator');
const WebServer = require('./core/WebServer');

// Managers
const PeerManager = require('./managers/PeerManager');
const MetricsManager = require('./managers/MetricsManager');
const RoomManager = require('./managers/RoomManager');
const TransportManager = require('./managers/TransportManager');
const RouterManager = require('./managers/RouterManager');
const CallManager = require('./managers/CallManager');

// Services
const RedisMeshState = require('./services/redis-mesh-state');
const ClusterAdapter = require('./services/cluster-adapter');
const EntityRegistryMeshAdapter = require('./services/entity-registry-mesh-adapter');
const ChannelStore = require('./services/channelStore');
const ChannelOwnershipRouter = require('./cluster/channel-ownership-router');
const buildCoordination = require('./cluster/coordination');
const QoeCollector = require('./services/qoeCollector');
const WebhookDispatcher = require('./services/webhookDispatcher');
const StreamHealthMonitor = require('./services/streamHealthMonitor');
const AccountLimitsService = require('./services/accountLimits');
const QuotaEnforcer = require('./services/quotaEnforcer');
const ClusterEventStream = require('./services/clusterEventStream');
const { AdmissionGate, RebalancePolicy } = require('distributed-core');
const PeerLoadGossip = require('./cluster/peerLoad');
const { defaultLoadSampler } = require('./cluster/peerLoad');

// Recording & media pipeline
const RecordingManager = require('./recording/RecordingManager');
const RecordingUploadRetry = require('./recording/recording-upload-retry');
const MeshPipeManager = require('./mesh/MeshPipeManager');
const ViewerTracker = require('./services/ViewerTracker');
const ThumbnailManager = require('./thumbnails/ThumbnailManager');
const HlsMuxer = require('./hls/HlsMuxer');

// Diagnostics
const { startTransportHealthLog, stopTransportHealthLog } = require('./diagnostics/transportHealthLog');
const { startTransportReaper, stopTransportReaper } = require('./diagnostics/transportReaper');

// Utils and handlers
const { makeHttpRequest } = require('./utils/http');
const MeshCoordinator = require('./mesh/index');
const WebSocketHandler = require('./websocket/index');
const StreamEventsHub = require('./ws/streamEvents');
const stageWsServer = require('./ws/stageWsServer');
const ChatHub = require('./chat/ChatHub');
const chatWsServer = require('./chat/chatWsServer');
const SingletonManager = require('./cluster/singletons');
const RecordingGc = require('./workers/recording-gc');
const ChannelReaper = require('./workers/channel-reaper');
const apiRoutes = require('./handlers/api/index');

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
    this.useDistributedCore = process.env.USE_DISTRIBUTED_CORE === 'true';
  }

  loadConfig() {
    const nodeId = process.env.NODE_ID || 'sfu1';
    const sfuPort = parseInt(process.env.PORT) || 3001;

    // Derive cluster port from SFU port offset (sfu1=4101, sfu2=4102, sfu3=4103)
    const portOffset = sfuPort - 3000;
    const clusterPort = (clusterConfig.baseClusterPort || 4100) + portOffset;

    return {
      nodeId,
      sfuPort,
      webPort: parseInt(process.env.WEB_PORT) || 2020,
      coordinatorPort: parseInt(process.env.COORDINATOR_PORT) || 4000,
      host: process.env.HOST || 'localhost',
      coordinatorUrl: process.env.COORDINATOR_URL || 'http://localhost:4000',
      signalingUrl: process.env.SIGNALING_SERVER || 'http://localhost:3000',
      mediasoupLogLevel: process.env.DEBUG ? 'debug' : 'warn',
      mediasoupAnnouncedIp: process.env.MEDIASOUP_ANNOUNCED_IP || '127.0.0.1',
      // distributed-core cluster settings
      clusterPort,
      redisUrl: process.env.REDIS_URL || clusterConfig.redisUrl || 'redis://localhost:6377',
      seedNodes: process.env.SEED_NODES
        ? process.env.SEED_NODES.split(',')
        : (clusterConfig.seedNodes || []),
      failureDetection: clusterConfig.failureDetection || {},
      registryType: clusterConfig.registry || 'crdt',
    };
  }

  async initialize() {
    if (this.isInitialized) return;

    try {
      const mode = this.useDistributedCore ? 'distributed-core' : 'legacy coordinator';
      log.info({ nodeId: this.config.nodeId, mode }, 'initializing application');

      // Initialize MediaSoup
      await this.initializeMediaSoup();

      // Initialize managers
      this.initializeManagers();

      // Initialize services
      await this.initializeServices();

      if (this.useDistributedCore) {
        // New path: peer-to-peer coordination via distributed-core
        await this.initializeCluster();
      } else {
        // Legacy path: central coordinator
        await this.initializeMeshCoordination();
      }

      // Initialize servers
      await this.initializeServers();

      if (this.useDistributedCore) {
        // Start metrics publishing loop (replaces registerWithCluster + startStatsReporting)
        this.startMetricsPublishing();
      } else {
        // Legacy: register with central coordinator
        await this.registerWithCluster();
      }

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
    const portOffset = (this.config.sfuPort - 3000) * 1000;
    const mediasoupConfig = {
      worker: {
        rtcMinPort: Math.max(10000 + portOffset, 10000),
        rtcMaxPort: Math.min(10000 + portOffset + 999, 65535),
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
        maxIncomingBitrate: 1500000,
        initialAvailableOutgoingBitrate: 1000000,
        minimumAvailableOutgoingBitrate: 600000,
        enableUdp: process.env.ENABLE_UDP !== 'false',
        enableTcp: true,
        preferUdp: process.env.ENABLE_UDP !== 'false'
      }
    };

    // Create MediaSoup worker
    this.dependencies.worker = await mediasoup.createWorker(mediasoupConfig.worker);

    // Attach crash detection handler
    this.dependencies.worker.on('died', () => {
      log.error({ pid: this.dependencies.worker.pid }, 'MediaSoup worker died');
      this.restartWorker();
    });

    // Create router
    this.dependencies.router = await this.dependencies.worker.createRouter({
      mediaCodecs: mediasoupConfig.router.mediaCodecs
    });

    // WebRtcServer: pin all transports to a single TCP port so
    // `kubectl port-forward` works.
    //
    // Per-pod port scheme (local dev):
    //   sfu-0 → bind+announce 40001 (port-forward 40001:40001)
    //   sfu-1 → bind+announce 40011 (port-forward 40011:40011)
    //   sfu-2 → bind+announce 40021 (port-forward 40021:40021)
    //
    // mediasoup's `listenInfo` does NOT support a separate
    // `announcedPort` (the announced port always equals the bound port),
    // so each pod must literally bind a different TCP port. The bind port
    // is derived from MEDIASOUP_RTC_TCP_PORT + ordinal*10 (override the
    // base with the env var, or with MEDIASOUP_RTC_TCP_PORT_PER_POD=false
    // to force the legacy uniform-port behavior for cloud deployments
    // where every pod has its own externally-routable IP).
    //
    // Split UDP/TCP announced addresses so the browser-publish path can
    // route through `127.0.0.1:<port-forward>` while cross-pod media stays
    // on the UDP pod-IP path. MEDIASOUP_ANNOUNCED_IP_TCP defaults to the
    // UDP announce IP for cloud deployments where there's no port-forward,
    // but local overlays set it to 127.0.0.1.
    const baseTcpPort = parseInt(process.env.MEDIASOUP_RTC_TCP_PORT) || 40001;
    const podOrdinalMatch = String(this.config.nodeId || '').match(/-(\d+)$/);
    const podOrdinal = podOrdinalMatch ? parseInt(podOrdinalMatch[1], 10) : 0;
    const perPodTcpPort = process.env.MEDIASOUP_RTC_TCP_PORT_PER_POD !== 'false';
    const rtcPort = perPodTcpPort ? baseTcpPort + podOrdinal * 10 : baseTcpPort;
    const tcpAnnouncedIp = process.env.MEDIASOUP_ANNOUNCED_IP_TCP || this.config.mediasoupAnnouncedIp;
    const listenInfos = [
      { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: tcpAnnouncedIp, port: rtcPort },
    ];
    if (process.env.ENABLE_UDP !== 'false') {
      const udpPort = parseInt(process.env.MEDIASOUP_RTC_PORT) || 40000;
      listenInfos.unshift({ protocol: 'udp', ip: '0.0.0.0', announcedAddress: this.config.mediasoupAnnouncedIp, port: udpPort });
    }
    this.dependencies.webRtcServer = await this.dependencies.worker.createWebRtcServer({ listenInfos });
    mediasoupConfig.webRtcServer = this.dependencies.webRtcServer;

    this.dependencies.mediasoupConfig = mediasoupConfig;

    log.info({ nodeId: this.config.nodeId }, 'MediaSoup worker and router created');
  }

  async restartWorker() {
    try {
      log.info('restarting MediaSoup worker');

      // Force-close every transport tied to the dead worker BEFORE spinning
      // up a new one. The old worker's router has already closed every
      // transport/producer/consumer handle on the C++ side; the JS-side
      // handles are orphaned (mediasoup raises 'transport.routerClosed'
      // but app code doesn't react). Without an explicit close() here,
      // WHIP/WHEP clients see successful HTTP responses and then hang
      // forever — no media, no error event, no chance to reconnect via
      // the LB. closeAll() propagates a clean `transport-closed` event
      // to every producer/consumer so the cleanup chain fires and clients
      // observe the disconnect.
      let closedTransports = 0;
      if (this.dependencies.transportManager &&
          typeof this.dependencies.transportManager.closeAll === 'function') {
        closedTransports = this.dependencies.transportManager.closeAll();
        log.info({ closedTransports }, 'force-closed orphaned transports before worker restart');
      }

      const newWorker = await mediasoup.createWorker(this.dependencies.mediasoupConfig.worker);

      newWorker.on('died', () => {
        log.error({ pid: newWorker.pid }, 'MediaSoup worker died');
        this.restartWorker();
      });

      const newRouter = await newWorker.createRouter({
        mediaCodecs: this.dependencies.mediasoupConfig.router.mediaCodecs
      });

      this.dependencies.worker = newWorker;
      this.dependencies.router = newRouter;

      await this.dependencies.routerManager.addRouter(newRouter, {
        isDefault: true,
        workerId: newWorker.pid
      });

      this.dependencies.transportManager.router = newRouter;

      try {
        const clusterMetrics = require('./observability/cluster-metrics');
        clusterMetrics.incWorkerRestart();
      } catch (err) {
        log.warn({ err: err.message }, 'failed to increment worker-restart counter');
      }

      log.info({
        pid: newWorker.pid,
        newRouterId: newRouter.id,
        closedTransports
      }, 'worker restart complete');
    } catch (error) {
      log.error({ err: error.message, stack: error.stack }, 'failed to restart MediaSoup worker');
      setTimeout(() => this.restartWorker(), 5000);
    }
  }

  initializeManagers() {
    this.dependencies.peerManager = new PeerManager();
    this.dependencies.streams = new Map();

    if (this.useDistributedCore) {
      // ClusterAdapter creates its own MetricsRegistry — pass it to MetricsManager
      // (ClusterAdapter is created later in initializeCluster; MetricsManager gets
      // the MetricsRegistry bridged in initializeCluster after construction.)
      this.dependencies.metricsManager = new MetricsManager(this.config.nodeId);
    } else {
      this.dependencies.metricsManager = new MetricsManager(this.config.nodeId);
      this.dependencies.clusterCoordinator = new ClusterCoordinator();
    }

    log.info('managers initialized');
  }

  async initializeServices() {
    if (!this.useDistributedCore) {
      // Legacy path: Redis-backed mesh state
      this.dependencies.redisMesh = new RedisMeshState({
        nodeId: this.config.nodeId,
        redisUrl: this.config.redisUrl,
      });

      try {
        await this.dependencies.redisMesh.connect();
        await this.dependencies.redisMesh.clearNodeState();
        log.info('Redis mesh state connected');
      } catch (error) {
        log.warn({ err: error.message }, 'Redis mesh state connection failed');
      }
    } else {
      // distributed-core mode still needs Redis for channel metadata (HASH store).
      // Connect a lightweight RedisMeshState for ChannelStore; pipe/room state
      // goes through EntityRegistryMeshAdapter (wired in initializeCluster).
      this.dependencies._channelRedis = new RedisMeshState({
        nodeId: this.config.nodeId,
        redisUrl: this.config.redisUrl,
      });
      try {
        await this.dependencies._channelRedis.connect();
        log.info('channel metadata Redis connected');
      } catch (error) {
        log.warn({ err: error.message }, 'channel metadata Redis connection failed');
      }
    }

    this.dependencies.channelStore = new ChannelStore({
      redisMesh: this.useDistributedCore ? this.dependencies._channelRedis : this.dependencies.redisMesh,
      ingestEndpoint: `http://localhost:${this.config.sfuPort}`,
      playbackBase: `http://localhost:${this.config.sfuPort}`
    });

    this.dependencies.roomManager = new RoomManager();

    // Per-channel realtime push hub. Consumed by:
    //  - WHIP / channel transport handlers (producer.added / removed)
    //  - stageWsServer (/api/channels/:arn/ws) — fan-out to Stage SDK clients
    this.dependencies.streamEventsHub = new StreamEventsHub();

    // IVS Chat-compatible hub. Cross-pod fan-out via redisMesh pub/sub when
    // present; in-process only when redisMesh is null (single-pod / tests).
    this.dependencies.chatHub = new ChatHub({
      redisMesh: this.dependencies.redisMesh,
    });

    this.dependencies.transportManager = new TransportManager(
      this.dependencies.router,
      this.dependencies.mediasoupConfig
    );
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
    const admissionCapacity = parseInt(process.env.ADMISSION_GATE_CAPACITY, 10) || 100;
    this.dependencies.admissionGate = new AdmissionGate({ maxConcurrent: admissionCapacity });

    // Webhook dispatcher — delivers stream lifecycle events
    const redisMeshForWebhooks = this.useDistributedCore
      ? this.dependencies._channelRedis
      : this.dependencies.redisMesh;
    this.dependencies.webhookDispatcher = new WebhookDispatcher({
      channelStore: this.dependencies.channelStore,
      redisMesh: redisMeshForWebhooks,
    });

    // Stream health monitor — emits health events based on QoE thresholds
    this.dependencies.streamHealthMonitor = new StreamHealthMonitor({
      webhookDispatcher: this.dependencies.webhookDispatcher,
      qoeCollector: this.dependencies.qoeCollector,
    });

    // Call manager — voice call lifecycle (ring, accept, hangup)
    this.dependencies.callManager = new CallManager({
      roomManager: this.dependencies.roomManager,
      transportManager: this.dependencies.transportManager,
      webhookDispatcher: this.dependencies.webhookDispatcher,
    });

    // MeshPipeManager — cross-node producer fan-out for multi-pod streaming
    this.dependencies.meshPipeManager = new MeshPipeManager({
      nodeId: this.config.nodeId,
      router: this.dependencies.router,
      transportManager: this.dependencies.transportManager,
      redisMesh: this.useDistributedCore ? this.dependencies._channelRedis : this.dependencies.redisMesh,
      coordination: this.dependencies.coordination || null,
      announcedIp: process.env.MESH_ANNOUNCED_IP || this.config.mediasoupAnnouncedIp,
    });

    // ViewerTracker — concurrent viewer counts per channel
    const viewerRedis = this.useDistributedCore
      ? this.dependencies._channelRedis
      : this.dependencies.redisMesh;
    this.dependencies.viewerTracker = new ViewerTracker({
      redis: viewerRedis,
      transportManager: this.dependencies.transportManager,
    });

    // AccountLimitsService (Block 23) — per-tenant quota overrides stored in
    // Redis hashes at `quota:account:<id>`. Read/written via /api/admin/quotas
    // and consulted by QuotaEnforcer on every WHIP/WHEP check. Prefer the
    // explicit channel-redis source (same probing pattern rateLimit.js uses).
    this.dependencies.accountLimits = new AccountLimitsService({
      channelRedis: this.dependencies._channelRedis || null,
      redisMesh: this.dependencies.redisMesh || null,
      cacheMs: parseInt(process.env.ACCOUNT_LIMITS_CACHE_MS, 10) || 30000,
    });

    // QuotaEnforcer — gates WHIP ingest + WHEP viewer count against per-account
    // limits. Defaults from env (MAX_CONCURRENT_STREAMS / MAX_VIEWERS_PER_CHANNEL),
    // overrides from AccountLimitsService take precedence.
    this.dependencies.quotaEnforcer = new QuotaEnforcer({
      redisMesh: this.useDistributedCore
        ? this.dependencies._channelRedis
        : this.dependencies.redisMesh,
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
      const retryRedis = this.dependencies._channelRedis || this.dependencies.redisMesh || null;
      const uploadRetry = new RecordingUploadRetry({
        redisMesh: retryRedis,
        nodeId: this.config.nodeId,
      });
      this.dependencies.recordingUploadRetry = uploadRetry;

      this.dependencies.recordingManager = new RecordingManager({
        router: this.dependencies.router,
        transportManager: this.dependencies.transportManager,
        channelStore: this.dependencies.channelStore,
        roomManager: this.dependencies.roomManager,
        meshPipeManager: this.dependencies.meshPipeManager,
        webhookDispatcher: this.dependencies.webhookDispatcher,
        coordination: this.dependencies.coordination || null,
        uploadRetry,
        outputDir: process.env.RECORDING_DIR || '/tmp/recordings',
      });
      this.dependencies.recordingManager.startTickLoop(3000);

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
    }

    // ThumbnailManager — periodic JPEG snapshots per channel for dashboard previews
    this.dependencies.thumbnailManager = new ThumbnailManager({
      router: this.dependencies.router,
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
      webhookDispatcher: this.dependencies.webhookDispatcher,
      outputDir: process.env.THUMBNAIL_DIR || '/tmp/thumbnails',
    });
    this.dependencies.thumbnailManager.startTickLoop(5000);

    // HlsMuxer — per-channel LL-HLS pipeline (PlainTransport → FFmpeg → .m3u8)
    this.dependencies.hlsMuxer = new HlsMuxer({
      router: this.dependencies.router,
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
    // All consuming code (webrtcEvents, produce.js, websocket/index.js) reads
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

    // Phase 2: Wire ChannelOwnershipRouter backed by ResourceRouter.
    // COORDINATION_OWNERSHIP=on activates; otherwise falls back to no-op
    // (channelOwnership is not set in distributed-core mode without this).
    const ownershipFlag = (process.env.COORDINATION_OWNERSHIP || 'on').toLowerCase();
    if (ownershipFlag === 'on' && clusterAdapter.router) {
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
        log.info({ arn, prevOwnerNodeId: handle.ownerNodeId }, 'phase2 — channel orphaned');
        const mpm = this.dependencies.meshPipeManager;
        if (mpm && typeof mpm.teardownPipesForRoom === 'function') {
          mpm.teardownPipesForRoom(arn).catch(err => {
            log.error({ arn, err: err.message }, 'phase2 — failed to tear down pipes for orphaned channel');
          });
        }
      });

      // Channel reclaim: when AutoReclaimPolicy claims a dead node's channel
      // on this node, log it. The channel won't have active media (mediasoup
      // transports aren't transferable), but ownership is preserved so the
      // next WHIP publish on this ARN doesn't 307 to a dead node.
      clusterAdapter.onChannelReclaimed = (arn, metadata) => {
        log.info({ arn, nodeId: this.config.nodeId }, 'phase2 — channel reclaimed');
      };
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
      redisMesh: this.dependencies._channelRedis || null,
      nodeId: this.config.nodeId,
    });
    this.dependencies.peerLoadGossip.start(() => defaultLoadSampler({
      transportManager: this.dependencies.transportManager,
      channelOwnership: this.dependencies.channelOwnership,
      qoeCollector: this.dependencies.qoeCollector,
    }));

    // ── RebalancePolicy (TD-20 phase 3) ─────────────────────────────────────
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
    if (clusterAdapter.router && clusterAdapter.placement) {
      const rebalanceIntervalMs = parseInt(process.env.REBALANCE_INTERVAL_MS, 10) || 30000;
      const rebalanceThreshold = (() => {
        const raw = parseFloat(process.env.REBALANCE_THRESHOLD_ABOVE_MEAN);
        return Number.isFinite(raw) && raw > 0 ? raw : 0.30;
      })();
      const rebalanceMaxTps = parseInt(process.env.REBALANCE_MAX_TRANSFERS_PER_SECOND, 10) || 2;
      this.dependencies.rebalancePolicy = new RebalancePolicy(clusterAdapter.router, {
        strategy: clusterAdapter.placement,
        trigger: 'periodic',
        periodicIntervalMs: rebalanceIntervalMs,
        jitterMs: 2000,
        maxTransfersPerSecond: rebalanceMaxTps,
        thresholdAboveMean: rebalanceThreshold,
        peerLoadProvider: this.dependencies.peerLoadGossip.peerLoadProvider.bind(this.dependencies.peerLoadGossip),
      });
      // Surface rebalance decisions in the logs so operators can see the
      // policy doing its job (or not). Emit at info level — these fire
      // every 30s and the pass-evaluated event is the heartbeat.
      const rp = this.dependencies.rebalancePolicy;
      rp.on('rebalance:evaluated', (e) => {
        log.info({ ...e }, 'rebalance pass complete');
      });
      rp.on('rebalance:transferred', (e) => {
        log.info({ ...e }, 'channel ownership transferred for load-balancing');
      });
      rp.on('rebalance:skipped', (e) => {
        // Below-threshold is the normal idle-cluster case; log at debug.
        // Other reasons (peer-load-unavailable, ideal-not-alive, etc.) are
        // operationally interesting.
        if (e && e.reason === 'below-threshold') {
          log.debug({ ...e }, 'rebalance skipped');
        } else {
          log.info({ ...e }, 'rebalance skipped');
        }
      });
      rp.on('rebalance:failed', (e) => {
        log.warn({ ...e }, 'rebalance transfer failed');
      });
      rp.start();
      log.info({
        trigger: 'periodic',
        intervalMs: rebalanceIntervalMs,
        thresholdAboveMean: rebalanceThreshold,
        maxTransfersPerSecond: rebalanceMaxTps,
      }, 'RebalancePolicy started');
    } else {
      log.info('RebalancePolicy NOT started (router or placement strategy missing)');
    }

    // Re-wire meshPipeManager with coordination now that it's available
    if (this.dependencies.meshPipeManager) {
      this.dependencies.meshPipeManager.coordination = this.dependencies.coordination;
      // Phase F: wire PeerMessaging + Dispatcher so MeshPipeManager.start()
      // can register handlers + route outbound RPC via distributed-core when
      // USE_DCORE_PEER_MESSAGING=true. Default-off behavior is unchanged.
      this.dependencies.meshPipeManager.peerMessaging = clusterAdapter.peerMessaging;
      this.dependencies.meshPipeManager.peerDispatcher = clusterAdapter.peerDispatcher;
      this.dependencies.meshPipeManager.useDcorePeer =
        clusterAdapter.peerMessaging !== null &&
        clusterAdapter.peerDispatcher !== null &&
        process.env.USE_DCORE_PEER_MESSAGING === 'true';
    }

    // Leader-elected singleton workers — only one pod in the cluster runs each.
    // RecordingGc: prunes expired recording entries past their TTL.
    // ChannelReaper: prunes ghost channels (no live owner key + age > 4h).
    // Both are no-ops on followers; election state flips drive start/stop.
    const recordingGc = new RecordingGc({
      redisMesh: this.dependencies.redisMesh,
      outputDir: '/tmp/recordings',
      nodeId: this.config.nodeId,
    });
    const channelReaper = new ChannelReaper({
      channelStore: this.dependencies.channelStore,
    });
    this.dependencies.recordingGc = recordingGc;
    this.dependencies.channelReaper = channelReaper;
    this.dependencies.singletonManager = new SingletonManager({
      clusterAdapter,
      recordingGc,
      channelReaper,
    });
    await this.dependencies.singletonManager.start();

    log.info('distributed-core cluster initialized');
  }

  /**
   * Legacy path: mesh coordination via central coordinator.
   */
  async initializeMeshCoordination() {
    this.dependencies.meshCoordinator = new MeshCoordinator(
      this.config.nodeId,
      this.config.coordinatorUrl,
      this.config.signalingUrl
    );

    log.info('mesh coordination initialized');
  }

  async initializeServers() {
    // Create SFU server
    const sfuApp = express();
    sfuApp.use(cors());
    sfuApp.use(express.json());

    // Mount API routes. Expose the distributed-core Cluster facade as
    // `kernel` so cluster/snapshot + metrics-bridge can read membership
    // from gossip instead of falling back to the redis-mesh view. Without
    // this, `dcore_cluster_size` stays at 0 even when gossip is healthy
    // and `source` reports `"redis"` despite the dcore flip being live.
    sfuApp.use('/api', apiRoutes({
      ...this.dependencies,
      kernel: this.dependencies.clusterAdapter && this.dependencies.clusterAdapter.cluster,
      nodeId: this.config.nodeId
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
    stageWsServer.attach(this.servers.sfuServer, {
      streamEventsHub: this.dependencies.streamEventsHub,
      // roomManager enables producer replay to late joiners (see stageWsServer).
      roomManager: this.dependencies.roomManager,
    });

    // IVS Chat-compatible WS — /api/channels/:arn/chat/socket. Disjoint path
    // from stageWsServer and Socket.IO, so they coexist on the same http server.
    chatWsServer.attach(this.servers.sfuServer, {
      chatHub: this.dependencies.chatHub,
    });

    // Initialize WebSocket handler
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

    if (this.useDistributedCore) {
      // Every node can serve visualization data — no dedicated coordinator needed
      sfuApp.get('/api/visualization', (req, res) => {
        res.json(this.dependencies.clusterAdapter.getVisualizationData());
      });

      // Optionally start the web dashboard server on this node
      if (process.env.IS_DASHBOARD === 'true') {
        this.servers.webServer = new WebServer({
          port: this.config.webPort,
          // Point dashboard proxy at this node's own SFU API
          coordinatorUrl: `http://localhost:${this.config.sfuPort}`,
        });
        await this.servers.webServer.start();
      }
    } else {
      // Legacy: coordinator-only web server and coordinator HTTP API
      if (this.config.nodeId === 'coordinator' || process.env.IS_COORDINATOR === 'true') {
        this.dependencies.clusterCoordinator.startTimeoutEnforcement(60000);

        this.servers.webServer = new WebServer({
          port: this.config.webPort,
          coordinatorUrl: this.config.coordinatorUrl
        });
        await this.servers.webServer.start();

        await this.startClusterCoordinator();
      }
    }

    // Start mesh pipe manager for cross-node fan-out
    if (this.dependencies.meshPipeManager) {
      this.dependencies.meshPipeManager.start();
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

  async startClusterCoordinator() {
    const coordinatorApp = express();
    coordinatorApp.use(cors());
    coordinatorApp.use(express.json());

    const coordinatorApiHandler = require('./handlers/api/coordinator');
    coordinatorApp.use('/api', coordinatorApiHandler(this.dependencies.clusterCoordinator));

    this.servers.coordinatorServer = coordinatorApp.listen(this.config.coordinatorPort, () => {
      log.info({ port: this.config.coordinatorPort }, 'cluster coordinator running');
    });
  }

  /**
   * Legacy: register with central coordinator.
   */
  async registerWithCluster() {
    if (this.config.nodeId !== 'coordinator') {
      try {
        await this.dependencies.meshCoordinator.registerWithCoordinator({
          host: this.config.host,
          port: this.config.sfuPort,
          capacity: 100
        });

        await this.dependencies.meshCoordinator.registerWithSignaling({
          port: this.config.sfuPort,
          capabilities: {
            audio: true,
            video: true,
            recording: false
          }
        });

        this.startStatsReporting();

      } catch (error) {
        log.warn({ err: error.message }, 'failed to register with cluster');
      }
    }
  }

  /**
   * Legacy: periodic stats reporting to central coordinator.
   */
  startStatsReporting() {
    setInterval(async () => {
      try {
        const stats = {
          load: this.dependencies.metricsManager.getMetrics().nodeStats.load,
          rooms: this.dependencies.roomManager.getAllRooms().length,
          participants: this.dependencies.peerManager.getAllPeers().length
        };

        await this.dependencies.meshCoordinator.updateStats(stats);

        if (this.dependencies.redisMesh && this.dependencies.redisMesh.connected) {
          await this.dependencies.redisMesh.updateNodeStatus({
            id: this.config.nodeId,
            host: this.config.host,
            port: this.config.sfuPort,
            rooms: stats.rooms,
            participants: stats.participants
          });

          if (this.dependencies.transportManager) {
            const validIds = Array.from(this.dependencies.transportManager.pipeTransports.keys());
            await this.dependencies.redisMesh.validatePipeTransports(this.config.nodeId, validIds);
          }
        }
      } catch (error) {
        log.error({ err: error.message }, 'failed to report stats');
      }
    }, 5000);
  }

  /**
   * New path: periodic metrics publishing via distributed-core PubSub.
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
    let _prevWorkerCpuSec = null;
    let _prevWorkerCpuTs = null;
    setInterval(() => {
      try {
        // Compute current metrics (also updates MetricsRegistry gauges via bridge)
        const metrics = this.dependencies.metricsManager.getMetrics();
        const load = metrics.nodeStats.load;

        // Publish load to cluster so other nodes can make placement decisions
        this.dependencies.clusterAdapter.publishLoad(load);

        if (this.dependencies.admissionGate) {
          const stats = this.dependencies.admissionGate.getStats();
          clusterMetrics.setAdmissionGateInflight(stats.inFlight);
          if (stats.maxConcurrent > 0) {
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
        if (this.dependencies.worker && typeof this.dependencies.worker.getResourceUsage === 'function') {
          this.dependencies.worker.getResourceUsage().then((usage) => {
            const userSec = (Number(usage.ru_utime) || 0) / 1000; // mediasoup returns ms
            const sysSec = (Number(usage.ru_stime) || 0) / 1000;
            const totalCpuSec = userSec + sysSec;
            const nowMs = Date.now();
            if (_prevWorkerCpuSec !== null && _prevWorkerCpuTs !== null) {
              const deltaCpuSec = Math.max(0, totalCpuSec - _prevWorkerCpuSec);
              const deltaWallSec = (nowMs - _prevWorkerCpuTs) / 1000;
              clusterMetrics.incMediasoupWorkerCpuSeconds(deltaCpuSec);
              if (deltaWallSec > 0) {
                // Fraction-of-one-core: 1.0 = one full core; >1.0 means
                // multiple cores saturated (multi-worker configs).
                clusterMetrics.setMediasoupWorkerCpuPct(deltaCpuSec / deltaWallSec);
              }
            }
            _prevWorkerCpuSec = totalCpuSec;
            _prevWorkerCpuTs = nowMs;
          }).catch(() => { /* worker may be restarting; skip this sample */ });
        }

        // Drive dcore_cluster_size + dcore_failure_node_status + owned-locally
        // from the dcore kernel (or redis fallback). Without this call, those
        // gauges stay at zero even when gossip is healthy — surfaced live
        // during the 2026-05-13 Block 9 verification on the colima cluster.
        updateClusterMetrics({
          kernel: this.dependencies.clusterAdapter && this.dependencies.clusterAdapter.cluster,
          redisMesh: this.dependencies.redisMesh,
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
    // Stop the retry-queue drain BEFORE recordingManager.stopAll() so a
    // last-second segment failure from the final flush doesn't race with
    // a partially-torn-down queue. The queue contents live in Redis and
    // survive — the next pod to boot picks up the drain.
    if (this.dependencies.recordingUploadRetry) {
      try { this.dependencies.recordingUploadRetry.stop(); } catch (_) {}
    }
    if (this.dependencies.recordingManager) await this.dependencies.recordingManager.stopAll();

    // Stop the rebalancer + peer-load gossip BEFORE the cluster shuts down,
    // so we don't issue transfers against a dying router or write a final
    // load sample that lingers in Redis after we're gone.
    if (this.dependencies.rebalancePolicy) {
      try { this.dependencies.rebalancePolicy.stop(); } catch (err) {
        log.warn({ err: err.message }, 'rebalancePolicy.stop failed');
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

    // Stop distributed-core cluster (graceful leave)
    if (this.dependencies.clusterAdapter) {
      await this.dependencies.clusterAdapter.shutdown();
    }

    // Stop legacy coordinator timeout enforcement
    if (this.dependencies.clusterCoordinator) {
      this.dependencies.clusterCoordinator.stopTimeoutEnforcement();
    }

    // Disconnect from Redis
    if (this.dependencies.redisMesh && this.dependencies.redisMesh.disconnect) {
      await this.dependencies.redisMesh.disconnect();
    }
    if (this.dependencies._channelRedis && this.dependencies._channelRedis.disconnect) {
      await this.dependencies._channelRedis.disconnect();
    }

    // Close MediaSoup worker
    if (this.dependencies.worker) {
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

    log.info('application shutdown complete');
  }

  getDependencies() {
    return this.dependencies;
  }

  getServers() {
    return this.servers;
  }
}

module.exports = Application;
