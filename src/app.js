const express = require('express');
const cors = require('cors');
const path = require('path');
const mediasoup = require('mediasoup');
const log = require('./log').child({ subsystem: 'app' });

// Core components
const ClusterCoordinator = require('./core/ClusterCoordinator');
const WebServer = require('./core/WebServer');

// Managers
const PeerManager = require('./managers/PeerManager');
const MetricsManager = require('./managers/MetricsManager');
const RoomManager = require('./managers/RoomManager');
const TransportManager = require('./managers/TransportManager');
const RouterManager = require('./managers/RouterManager');

// Services
const RedisMeshState = require('./services/redis-mesh-state');
const ClusterAdapter = require('./services/cluster-adapter');
const EntityRegistryMeshAdapter = require('./services/entity-registry-mesh-adapter');
const ChannelStore = require('./services/channelStore');
const QoeCollector = require('./services/qoeCollector');
const WebhookDispatcher = require('./services/webhookDispatcher');
const RtmpIngestServer = require('./rtmp/RtmpIngestServer');
const SrtIngestServer = require('./srt/SrtIngestServer');
const HlsMuxer = require('./hls/HlsMuxer');
const { TimedMetadataQueue } = require('./hls/TimedMetadata');
const RecordingGc = require('./workers/recording-gc');
const RecordingManager = require('./recording/RecordingManager');
const ThumbnailManager = require('./thumbnails/ThumbnailManager');
const ClipManager = require('./clips/ClipManager');
const ViewerTracker = require('./services/ViewerTracker');
const QuotaEnforcer = require('./services/quotaEnforcer');
const TapManager = require('./taps/TapManager');
const StreamEventsHub = require('./ws/streamEvents');
const CloudWatchExporter = require('./exporters/CloudWatchExporter');

// Utils and handlers
const { makeHttpRequest } = require('./utils/http');
const MeshCoordinator = require('./mesh/index');
const MeshPipeManager = require('./mesh/MeshPipeManager');
const WebSocketHandler = require('./websocket/index');
const apiRoutes = require('./handlers/api/index');
const jwksHandler = require('./api/jwks');
const ChatHub = require('./chat/ChatHub');
const chatWsServer = require('./chat/chatWsServer');
const lifecycle = require('./cluster/lifecycle');
const buildCoordination = require('./cluster/coordination');
const PeerLoadGossip = require('./cluster/peerLoad');
const { defaultLoadSampler } = require('./cluster/peerLoad');
const buildKernel = require('./cluster/kernel');
const SingletonManager = require('./cluster/singletons');
const flags = require('./config/flags');

// Load cluster config from config.json (for distributed-core settings)
const clusterConfig = (() => {
  try { return require('../config.json').cluster || {}; } catch { return {}; }
})();

class Application {
  constructor() {
    this.config = this.loadConfig();
    this.dependencies = {};
    this.servers = {};
    this.isInitialized = false;
    // Phase 1: Enable distributed-core by default (hub#792)
    // Can be disabled with USE_DISTRIBUTED_CORE=false for rollback
    this.useDistributedCore = process.env.USE_DISTRIBUTED_CORE !== 'false';
  }

  loadConfig() {
    return {
      nodeId: process.env.NODE_ID || 'sfu1',
      sfuPort: parseInt(process.env.PORT) || 3001,
      webPort: parseInt(process.env.WEB_PORT) || 2020,
      coordinatorPort: parseInt(process.env.COORDINATOR_PORT) || 4000,
      host: process.env.MESH_HOST || process.env.HOST || 'localhost',
      redisUrl: process.env.REDIS_URL || 'redis://localhost:6377',
      coordinatorUrl: process.env.COORDINATOR_URL || 'http://localhost:4000',
      signalingUrl: process.env.SIGNALING_SERVER || 'http://localhost:3000',
      mediasoupLogLevel: process.env.DEBUG ? 'debug' : 'warn',
      mediasoupAnnouncedIp: process.env.MEDIASOUP_ANNOUNCED_IP || '127.0.0.1',
      iceServers: this.loadIceServers(),
      // distributed-core cluster settings
      clusterPort: (clusterConfig.baseClusterPort || 4100) + ((parseInt(process.env.PORT) || 3001) - 3000),
      seedNodes: process.env.SEED_NODES
        ? process.env.SEED_NODES.split(',')
        : (clusterConfig.seedNodes || []),
      failureDetection: clusterConfig.failureDetection || {},
      registryType: clusterConfig.registry || 'crdt',
    };
  }

  /**
   * Build a mediasoup-compatible iceServers array from env.
   * Priority:
   *   1. ICE_SERVERS_URL — full JSON array ([{urls, username, credential}, ...])
   *   2. TURN_URL + TURN_USER + TURN_PASS — simple single-server shortcut
   *   3. null (no iceServers configured)
   */
  loadIceServers() {
    const raw = process.env.ICE_SERVERS_URL;
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length > 0) return parsed;
      } catch (err) {
        log.warn({ err: err.message }, 'ICE_SERVERS_URL is not valid JSON');
      }
    }
    const turnUrl = process.env.TURN_URL;
    if (turnUrl) {
      const entry = { urls: turnUrl };
      if (process.env.TURN_USER) entry.username = process.env.TURN_USER;
      if (process.env.TURN_PASS) entry.credential = process.env.TURN_PASS;
      return [entry];
    }
    return null;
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
        await this.initializeDistributedCore();
      }

      // Initialize mesh coordination (HLS, recording, pipes, etc.)
      await this.initializeMeshCoordination();

      // Initialize servers
      await this.initializeServers();

      if (this.useDistributedCore) {
        this.startMetricsPublishing();
        this.startClusterMetricsEventListeners();

        // Phase 4: start singleton manager (leader-elected tasks)
        if (this.dependencies.singletonManager) {
          await this.dependencies.singletonManager.start();
          log.info('singleton manager started');
        }
      }

      // Register with cluster coordinator (legacy path)
      await this.registerWithCluster();
      
      this.isInitialized = true;
      log.info({ nodeId: this.config.nodeId }, 'application initialized successfully');
      
    } catch (error) {
      log.error({ err: error.message }, 'application initialization failed');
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
            clockRate: 48000,
            channels: 2
          },
          {
            kind: 'video',
            mimeType: 'video/VP8',
            clockRate: 90000,
            parameters: { 'x-google-start-bitrate': 1000 }
          },
          {
            kind: 'video',
            mimeType: 'video/VP9',
            clockRate: 90000,
            parameters: { 'profile-id': 2, 'x-google-start-bitrate': 1000 }
          },
          {
            kind: 'video',
            mimeType: 'video/h264',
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
        preferUdp: process.env.ENABLE_UDP !== 'false',
        iceServers: this.config.iceServers || undefined
      }
    };

    if (this.config.iceServers) {
      log.info({ count: this.config.iceServers.length }, 'iceServers configured — will be attached to WebRtcTransports');
    }

    // Create MediaSoup worker
    this.dependencies.worker = await mediasoup.createWorker(mediasoupConfig.worker);

    // Attach crash detection handler
    this.dependencies.worker.on('died', () => {
      log.error({ pid: this.dependencies.worker.pid }, 'mediasoup worker died');
      this.restartWorker();
    });

    // Create router
    this.dependencies.router = await this.dependencies.worker.createRouter({
      mediaCodecs: mediasoupConfig.router.mediaCodecs
    });

    this.dependencies.mediasoupConfig = mediasoupConfig;

    log.info({ nodeId: this.config.nodeId }, 'mediasoup worker and router created');
  }

  async restartWorker() {
    try {
      log.info('restarting mediasoup worker');

      const newWorker = await mediasoup.createWorker(this.dependencies.mediasoupConfig.worker);

      newWorker.on('died', () => {
        log.error({ pid: newWorker.pid }, 'mediasoup worker died');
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

      log.info({ pid: newWorker.pid }, 'mediasoup worker restarted successfully');
    } catch (error) {
      log.error({ err: error.message }, 'failed to restart mediasoup worker');
      setTimeout(() => this.restartWorker(), 5000);
    }
  }

  initializeManagers() {
    this.dependencies.peerManager = new PeerManager();
    this.dependencies.metricsManager = new MetricsManager(this.config.nodeId);
    this.dependencies.clusterCoordinator = new ClusterCoordinator();
    
    // Initialize streams collection
    this.dependencies.streams = new Map();
    
    log.info('managers initialized');
  }

  async initializeServices() {
    // Initialize Redis mesh state
    this.dependencies.redisMesh = new RedisMeshState({
      nodeId: this.config.nodeId,
      redisUrl: this.config.redisUrl
    });
    
    try {
      await this.dependencies.redisMesh.connect();
      // Clear old state for this node on startup
      await this.dependencies.redisMesh.clearNodeState();
      log.info('redis mesh state connected');
    } catch (error) {
      log.warn({ err: error.message }, 'redis mesh state connection failed');
    }
    
    this.dependencies.roomManager = new RoomManager();
    this.dependencies.channelStore = new ChannelStore({
      redisMesh: this.dependencies.redisMesh
    });
    this.dependencies.webhookDispatcher = new WebhookDispatcher({
      channelStore: this.dependencies.channelStore,
      redisMesh: this.dependencies.redisMesh
    });
    this.dependencies.streamEventsHub = new StreamEventsHub();
    this.dependencies.chatHub = new ChatHub({ redisMesh: this.dependencies.redisMesh });
    if (this.dependencies.redisMesh && this.dependencies.redisMesh.connected) {
      this.dependencies.webhookDispatcher.startRetryWorker();
    }
    this.dependencies.transportManager = new TransportManager(
      this.dependencies.router,
      this.dependencies.mediasoupConfig
    );
    this.dependencies.routerManager = new RouterManager(
      [this.dependencies.worker], // Pass as array
      this.dependencies.mediasoupConfig
    );
    
    // Register the main router with the RouterManager
    await this.dependencies.routerManager.addRouter(this.dependencies.router, {
      isDefault: true,
      workerId: this.dependencies.worker.pid
    });

    // Bind admin cleanup helpers onto deps so the coordination façade's
    // cleanup.* methods work (TD-19). Same code paths the HTTP admin
    // endpoints use; one seam, two callers.
    try {
      const { bindCleanup } = require('./api/admin/cleanup');
      this.dependencies.cleanup = bindCleanup(this.dependencies);
    } catch (err) {
      log.warn({ err: err.message }, 'cleanup helpers not available');
    }

    // Quota enforcer (hub#798) — concurrent stream and viewer limits
    this.dependencies.quotaEnforcer = new QuotaEnforcer({
      redisMesh: this.dependencies.redisMesh,
      rateLimiter: null // TODO: wire distributed-core RateLimiter when available
    });

    // Coordination façade — single seam for cluster-state reads/writes.
    // See docs/proposals/distributed-core-integration/MIGRATION-READINESS.md §1.
    // Initialized last so it can read every other service in deps.
    this.dependencies.coordination = buildCoordination(this.dependencies);

    // Phase-0: distributed-core kernel boot, gated on COORDINATION_KERNEL flag.
    // Off by default so the existing Redis-backed coordination remains the
    // source of truth. When `on`, we construct + start the kernel but no other
    // code reads from it yet — phase 1 swaps `/api/endpoints` and the cluster
    // metrics over to it. Failures are logged but do NOT block startup.
    if (flags.COORDINATION_KERNEL) {
      try {
        this.dependencies.kernel = await buildKernel({
          nodeId: this.config.nodeId,
          redisUrl: this.config.redisUrl,
        });
        await this.dependencies.kernel.start();
        log.info({ nodeId: this.config.nodeId, topic: 'live-video:cluster' }, 'cluster kernel started');
      } catch (err) {
        log.warn({ err: err.message }, 'cluster kernel boot failed (continuing without)');
        this.dependencies.kernel = null;
      }
    }

    log.info('services initialized');
  }

  /**
   * Initialize distributed-core Cluster for peer-to-peer coordination.
   * When active, replaces RedisMeshState with EntityRegistryMeshAdapter and
   * wires ClusterAdapter into the coordination facade and room lifecycle.
   */
  async initializeDistributedCore() {
    const clusterAdapter = new ClusterAdapter(this.config.nodeId, {
      redisUrl: this.config.redisUrl,
      clusterPort: this.config.clusterPort,
      seedNodes: this.config.seedNodes,
      failureDetection: this.config.failureDetection,
      registryType: this.config.registryType,
    });

    await clusterAdapter.initialize();
    this.dependencies.clusterAdapter = clusterAdapter;

    // Replace RedisMeshState with EntityRegistryMeshAdapter — same API, backed
    // by distributed-core's EntityRegistry scopes instead of Redis hashes.
    // All consuming code reads dependencies.redisMesh, so the swap is transparent.
    const meshAdapter = new EntityRegistryMeshAdapter(clusterAdapter);
    this.dependencies.redisMesh = meshAdapter;

    // Bridge MetricsManager to distributed-core MetricsRegistry
    this.dependencies.metricsManager._dcMetrics = clusterAdapter.metrics;

    // Wire ClusterAdapter into the coordination facade for membership queries
    if (this.dependencies.coordination) {
      this.dependencies.coordination._clusterAdapter = clusterAdapter;
    }

    // Handle room reclaim after node failure
    clusterAdapter.onRoomReclaimed = (roomId, metadata) => {
      log.info({ roomId }, 'reclaim: re-creating room shell');
      const roomManager = this.dependencies.roomManager;
      if (roomManager && !roomManager.getRoom(roomId)) {
        roomManager.createRoom({ roomId, metadata: metadata || {} })
          .catch(err => log.error({ roomId, err: err.message }, 'reclaim: failed to re-create room'));
      }
    };

    // Phase 4: Leader election for singleton tasks (hub#812)
    // SingletonManager wraps recording-gc, cloudWatch exporter, and future
    // singletons with ClusterLeaderElection. Only the leader runs these tasks.
    // Will be populated with workers in initializeServices after they're created.
    this.dependencies.singletonManager = new SingletonManager({
      clusterAdapter: this.dependencies.clusterAdapter,
      // recordingGc and cloudWatchExporter will be set in initializeServices
    });

    log.info('distributed-core cluster initialized');
  }

  /**
   * Periodic metrics publishing via distributed-core PubSub.
   * Runs alongside legacy stats reporting when both paths are active.
   */
  startMetricsPublishing() {
    setInterval(() => {
      try {
        const metrics = this.dependencies.metricsManager.getMetrics();
        const load = metrics.nodeStats.load;
        this.dependencies.clusterAdapter.publishLoad(load);
      } catch (error) {
        log.error({ err: error.message }, 'failed to publish metrics');
      }
    }, 5000);
  }

  /**
   * Update dcore_* cluster-state metrics immediately. Called both on kernel
   * events (node-failed, node-suspected, node-recovered) and via 30s polling
   * fallback. hub#259 (Phase 0 completion).
   */
  async refreshClusterMetrics() {
    if (!this.dependencies.redisMesh || !this.dependencies.redisMesh.connected) {
      return;
    }
    try {
      const clusterMetrics = require('./observability/cluster-metrics');
      const { updateClusterMetrics } = require('./cluster/metrics-bridge');
      await updateClusterMetrics({
        kernel: this.dependencies.kernel,
        redisMesh: this.dependencies.redisMesh,
        channelOwnership: this.dependencies.channelOwnership,
        clusterMetrics,
      });
    } catch (e) {
      // Metrics are best-effort. Log once but don't crash.
      if (!this._clusterMetricsWarned) {
        log.warn({ err: e.message }, 'cluster-metrics update failed');
        this._clusterMetricsWarned = true;
      }
    }
  }

  /**
   * Wire kernel.failureDetector events to trigger immediate metrics refresh.
   * Supplements 30s polling fallback. hub#259 (Phase 0 completion).
   */
  startClusterMetricsEventListeners() {
    const kernel = this.dependencies.kernel;
    if (!kernel || !kernel.failureDetector) {
      log.debug('kernel.failureDetector unavailable; skipping event-driven cluster metrics');
      return;
    }

    const fd = kernel.failureDetector;
    const handler = (eventName) => async (nodeId, ...args) => {
      log.debug({ event: eventName, nodeId }, 'dcore event triggered metrics refresh');
      await this.refreshClusterMetrics();
    };

    fd.on('node-failed', handler('node-failed'));
    fd.on('node-suspected', handler('node-suspected'));
    fd.on('node-recovered', handler('node-recovered'));

    log.info('kernel event-driven cluster metrics active (node-failed, node-suspected, node-recovered)');
  }

  async initializeMeshCoordination() {
    this.dependencies.meshCoordinator = new MeshCoordinator(
      this.config.nodeId,
      this.config.coordinatorUrl,
      this.config.signalingUrl
    );

    if (this.config.nodeId !== 'coordinator' && !flags.IS_COORDINATOR) {
      this.dependencies.meshPipeManager = new MeshPipeManager({
        nodeId: this.config.nodeId,
        router: this.dependencies.router,
        transportManager: this.dependencies.transportManager,
        redisMesh: this.dependencies.redisMesh,
        coordination: this.dependencies.coordination
      });
    }

    // HLS muxer — per-channel ffmpeg pipeline producing playlist.m3u8 + .ts segments.
    // Timed-metadata queue (hub#141 strategic-refresh deliverable).
    // Inlined into served HLS playlists as #EXT-X-DATERANGE entries, AND
    // (hub#148, when HLS_INBAND_METADATA_ENABLED=true) consumed by the HLS
    // segment-write hook to mux ID3 frames into the .ts segments.
    this.dependencies.timedMetadataQueue = new TimedMetadataQueue();

    this.dependencies.hlsMuxer = new HlsMuxer({
      router: this.dependencies.router,
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
      timedMetadataQueue: this.dependencies.timedMetadataQueue,
      outputDir: process.env.HLS_OUTPUT_DIR || '/tmp/hls'
    });

    // Recording manager — per-channel ffmpeg writing fragmented MP4 to disk (and S3 on stop).
    this.dependencies.recordingDir = process.env.RECORDING_OUTPUT_DIR || '/tmp/recordings';
    this.dependencies.recordingManager = new RecordingManager({
      router: this.dependencies.router,
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
      webhookDispatcher: this.dependencies.webhookDispatcher,
      coordination: this.dependencies.coordination,    // TD-6 epoch stamp source
      outputDir: this.dependencies.recordingDir
    });
    this.dependencies.recordingManager.startTickLoop(
      parseInt(process.env.RECORDING_TICK_MS) || 3000
    );

    // Thumbnail manager (Phase F1) — per-channel ffmpeg writing single overwriting JPEG.
    this.dependencies.thumbnailManager = new ThumbnailManager({
      router: this.dependencies.router,
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
      webhookDispatcher: this.dependencies.webhookDispatcher,
      outputDir: process.env.THUMBNAIL_OUTPUT_DIR || '/tmp/thumbnails'
    });
    this.dependencies.thumbnailManager.startTickLoop(
      parseInt(process.env.THUMBNAIL_TICK_MS) || 3000
    );

    // Clip manager (hub#791) — create clips from live or recorded segments
    this.dependencies.clipManager = new ClipManager({
      channelStore: this.dependencies.channelStore,
      hlsMuxer: this.dependencies.hlsMuxer,
      recordingManager: this.dependencies.recordingManager,
      storage: this.dependencies.storage || require('./storage').createBackend('local', {
        baseDir: process.env.CLIP_OUTPUT_DIR || '/tmp/clips'
      }),
      redis: this.dependencies.redisMesh.client,
      coordination: this.dependencies.coordination,    // DC Phase 5: distributed locks (hub#909)
      clipBufferMinutes: parseInt(process.env.CLIP_BUFFER_MINUTES) || 5,
      tempDir: process.env.CLIP_TEMP_DIR || '/tmp/clip-processing'
    });

    // Viewer tracker (hub#800) — track concurrent viewers for ConcurrentViews metric
    this.dependencies.viewerTracker = new ViewerTracker({
      redis: this.dependencies.redisMesh.client,
      transportManager: this.dependencies.transportManager,
      ttlSeconds: parseInt(process.env.VIEWER_TTL_SECONDS) || 300
    });
    this.dependencies.viewerTracker.startTTLRefresh(60000); // 1 minute

    // Tap manager (Phase F3) — fan producers out to RTP / webhook-PCM / WHIP.
    this.dependencies.tapManager = new TapManager({
      router: this.dependencies.router,
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager,
      redisMesh: this.dependencies.redisMesh
    });

    // QoE collector — periodic poll of producer/consumer getStats() for /metrics.
    this.dependencies.qoeCollector = new QoeCollector({ nodeId: this.config.nodeId });

    // CloudWatch exporter (Phase G4) — only active if CLOUDWATCH_NAMESPACE env is set.
    // Phase 4: leader-elected singleton (hub#812) — do NOT start() here; the
    // singleton manager will start it on the elected leader.
    if (process.env.CLOUDWATCH_NAMESPACE) {
      this.dependencies.cloudWatchExporter = new CloudWatchExporter({
        qoeCollector: this.dependencies.qoeCollector,
        namespace: process.env.CLOUDWATCH_NAMESPACE,
        region: process.env.AWS_REGION || process.env.CLOUDWATCH_REGION
      });
      // Wire into singleton manager if it exists
      if (this.dependencies.singletonManager) {
        this.dependencies.singletonManager.deps.cloudWatchExporter = this.dependencies.cloudWatchExporter;
      }
    }

    // RTMP ingest — skip on coordinator and when explicitly disabled.
    const isCoordinator = this.config.nodeId === 'coordinator' || flags.IS_COORDINATOR;
    if (!isCoordinator && process.env.RTMP_ENABLED !== 'false') {
      this.dependencies.rtmpServer = new RtmpIngestServer({
        port: parseInt(process.env.RTMP_PORT) || 1935,
        router: this.dependencies.router,
        transportManager: this.dependencies.transportManager,
        channelStore: this.dependencies.channelStore,
        roomManager: this.dependencies.roomManager,
        meshPipeManager: this.dependencies.meshPipeManager,
        nodeId: this.config.nodeId,
        announcedIp: this.config.mediasoupAnnouncedIp
      });
      this.dependencies.rtmpServer.start();
    }

    // SRT ingest (hub#795) — same pattern as RTMP
    if (!isCoordinator && process.env.SRT_ENABLED === 'true') {
      this.dependencies.srtIngestServer = new SrtIngestServer({
        port: parseInt(process.env.SRT_PORT) || 9710,
        router: this.dependencies.router,
        transportManager: this.dependencies.transportManager,
        channelStore: this.dependencies.channelStore,
        roomManager: this.dependencies.roomManager,
        meshPipeManager: this.dependencies.meshPipeManager,
        nodeId: this.config.nodeId,
        announcedIp: this.config.mediasoupAnnouncedIp
      });
      this.dependencies.srtIngestServer.start();
    }

    log.info('mesh coordination initialized');
  }

  async initializeServers() {
    // Create SFU server
    const sfuApp = express();
    sfuApp.use(cors());
    sfuApp.use(express.json());

    // Ops dashboard SPA (Phase F2) — also served from each SFU pod so
    // port-forwarding sfu-N:3001 works without going through the coordinator.
    // Includes /admin/studio.html (Phase G7) — browser-based broadcast studio.
    sfuApp.use('/admin', express.static(path.join(__dirname, '..', 'public', 'admin')));

    // SDK shims (Phase G7) — let the studio page (or any other in-cluster
    // browser app) import the same shims used by tests / docs.
    sfuApp.use('/sdk/web-broadcast', express.static(path.join(__dirname, '..', 'web-broadcast-shim', 'src')));
    sfuApp.use('/sdk/player', express.static(path.join(__dirname, '..', 'player-shim', 'src')));

    // JWKS at well-known path (RFC 7517) — must mount above /api so it's at root.
    sfuApp.get('/.well-known/jwks.json', jwksHandler(this.dependencies));

    // Mount API routes
    sfuApp.use('/api', apiRoutes({
      ...this.dependencies,
      nodeId: this.config.nodeId
    }));
    
    // Add dependency injection for routes
    this.dependencies.nodeId = this.config.nodeId;
    
    this.servers.sfuServer = sfuApp.listen(this.config.sfuPort, () => {
      log.info({ port: this.config.sfuPort }, 'SFU server running');
    });
    
    // Initialize WebSocket handler
    this.dependencies.webSocketHandler = new WebSocketHandler(
      this.servers.sfuServer,
      this.dependencies
    );
    this.dependencies.webSocketHandler.initialize();

    // Cluster visualization endpoint (every node can serve it when distributed-core active)
    if (this.useDistributedCore && this.dependencies.clusterAdapter) {
      sfuApp.get('/api/visualization', (req, res) => {
        res.json(this.dependencies.clusterAdapter.getVisualizationData());
      });
    }

    // IVS-compatible chat WebSocket on the same HTTP server (Phase G6).
    this.servers.chatWss = chatWsServer.attach(this.servers.sfuServer, {
      chatHub: this.dependencies.chatHub
    });
    log.info({ path: '/api/channels/:arn/chat/socket' }, 'chat WebSocket attached');

    // Create web server only on coordinator node
    if (this.config.nodeId === 'coordinator' || flags.IS_COORDINATOR) {
      // Start node timeout enforcement (60s timeout from config.json)
      this.dependencies.clusterCoordinator.startTimeoutEnforcement(60000);

      this.servers.webServer = new WebServer({
        port: this.config.webPort,
        coordinatorUrl: this.config.coordinatorUrl
      });
      await this.servers.webServer.start();
      
      // Create cluster coordinator server
      await this.startClusterCoordinator();
    }
  }

  async startClusterCoordinator() {
    const coordinatorApp = express();
    coordinatorApp.use(cors());
    coordinatorApp.use(express.json());
    
    // Import and use coordinator API handler
    const coordinatorApiHandler = require('./handlers/api/coordinator');
    coordinatorApp.use('/api', coordinatorApiHandler(this.dependencies.clusterCoordinator));
    
    this.servers.coordinatorServer = coordinatorApp.listen(this.config.coordinatorPort, () => {
      log.info({ port: this.config.coordinatorPort }, 'cluster coordinator running');
    });
  }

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
        
        // Start periodic stats reporting
        this.startStatsReporting();

        // Recording-retention GC (hub#144). Off by default so existing
        // dev/test workflows are unaffected; flip RECORDING_GC_ENABLED=true
        // (or set RECORDING_TTL_DAYS) to turn on.
        // Phase 4: leader-elected singleton (hub#812) — do NOT start() here; the
        // singleton manager will start it on the elected leader.
        if (flags.RECORDING_GC_ENABLED) {
          this.dependencies.recordingGc = new RecordingGc({
            redisMesh: this.dependencies.redisMesh,
            outputDir: this.dependencies.recordingDir,
            nodeId: this.config.nodeId,
          });
          // Wire into singleton manager if it exists
          if (this.dependencies.singletonManager) {
            this.dependencies.singletonManager.deps.recordingGc = this.dependencies.recordingGc;
          }
          log.info({ ttlMs: this.dependencies.recordingGc.ttlMs }, 'recording-gc enabled (leader-elected)');
        }

        if (this.dependencies.meshPipeManager) {
          this.dependencies.meshPipeManager.start();
          log.info('MeshPipeManager started');
        }

        if (this.dependencies.tapManager) {
          this.dependencies.tapManager.restoreFromRedis()
            .catch(err => log.warn({ err: err.message }, 'tap restoreFromRedis failed'));
        }

        if (this.dependencies.qoeCollector) {
          this.dependencies.qoeCollector.start({
            transportManager: this.dependencies.transportManager,
            meshPipeManager: this.dependencies.meshPipeManager,
            intervalMs: parseInt(process.env.QOE_INTERVAL_MS) || 5000
          });
        }

      } catch (error) {
        log.warn({ err: error.message }, 'failed to register with cluster');
      }
    }
  }

  startStatsReporting() {
    // TD-20: per-pod peer-load gossip over Redis. Pre-wires the data source
    // for upstream `RebalancePolicy({ peerLoadProvider })` without taking a
    // distributed-core dependency yet. No-op when redisMesh is absent.
    if (!this.dependencies.peerLoadGossip && this.dependencies.redisMesh) {
      const gossip = new PeerLoadGossip({
        redisMesh: this.dependencies.redisMesh,
        nodeId: this.config.nodeId
      });
      gossip.start(defaultLoadSampler.bind(null, this.dependencies));
      this.dependencies.peerLoadGossip = gossip;
    }

    setInterval(async () => {
      try {
        const stats = {
          load: this.dependencies.metricsManager.getMetrics().nodeStats.load,
          rooms: this.dependencies.roomManager.getAllRooms().length,
          participants: this.dependencies.peerManager.getAllPeers().length
        };
        
        await this.dependencies.meshCoordinator.updateStats(stats);
        
        // Also update node status in Redis
        if (this.dependencies.redisMesh && this.dependencies.redisMesh.connected) {
          await this.dependencies.redisMesh.updateNodeStatus({
            id: this.config.nodeId,
            host: this.config.host,
            port: this.config.sfuPort,
            rooms: stats.rooms,
            participants: stats.participants
          });

          // TD-14 / hub#128 + hub#259: populate dcore_* cluster-state metrics.
          // Event-driven updates (node-failed, node-suspected, node-recovered)
          // refresh immediately; this 30s poll is a fallback in case events are
          // missed or kernel is off.
          await this.refreshClusterMetrics();

          // Reconcile: prune stale Redis pipe entries that no longer
          // correspond to live in-memory pipe transports on this node
          if (this.dependencies.transportManager) {
            const validIds = Array.from(this.dependencies.transportManager.pipeTransports.keys());
            await this.dependencies.redisMesh.validatePipeTransports(this.config.nodeId, validIds);
          }
        }
      } catch (error) {
        log.error({ err: error.message }, 'failed to report stats');
      }
    }, 30000); // hub#259: 30s fallback polling (event-driven updates handle sub-second refresh)
  }

  async shutdown() {
    log.info('shutting down application');

    // TD-20: stop peer-load gossip early so the key is gone from Redis well
    // before the lastSeen-based reaper would notice the node is down.
    if (this.dependencies.peerLoadGossip) {
      try {
        await this.dependencies.peerLoadGossip.stop();
      } catch (err) {
        log.warn({ err: err.message }, 'peerLoadGossip.stop failed');
      }
    }

    // Drain before teardown: flip the draining flag so WHIP/WHEP POST start
    // returning 503, release every channel ownership claim this pod holds,
    // and give active recordings up to DRAIN_TIMEOUT_MS to flush their
    // trailing MP4 fragment. See src/cluster/lifecycle.js + MIGRATION-READINESS §3.
    try {
      await lifecycle.gracefulShutdown(this.dependencies);
    } catch (err) {
      log.warn({ err: err.message }, 'gracefulShutdown drain step failed');
    }

    // Phase 4: stop singleton manager first (leader-elected workers)
    if (this.dependencies.singletonManager) {
      try {
        await this.dependencies.singletonManager.stop();
      } catch (err) {
        log.warn({ err: err.message }, 'singletonManager stop failed');
      }
    }

    // Stop distributed-core cluster (graceful leave)
    if (this.dependencies.clusterAdapter) {
      try {
        await this.dependencies.clusterAdapter.shutdown();
      } catch (err) {
        log.warn({ err: err.message }, 'clusterAdapter shutdown failed');
      }
    }

    // Phase-0: stop the cluster kernel after drain. Releases its members,
    // resources, and pubsub subscriptions. Safe to call even when the
    // kernel never started (we null-guard above).
    if (this.dependencies.kernel) {
      try {
        await this.dependencies.kernel.stop();
      } catch (err) {
        log.warn({ err: err.message }, 'cluster kernel stop failed');
      }
    }

    if (this.dependencies.clusterCoordinator) {
      this.dependencies.clusterCoordinator.stopTimeoutEnforcement();
    }

    if (this.dependencies.rtmpServer) {
      this.dependencies.rtmpServer.stop();
    }

    if (this.dependencies.hlsMuxer) {
      try { await this.dependencies.hlsMuxer.stopAll(); } catch (_) {}
    }

    if (this.dependencies.recordingGc) {
      try { await this.dependencies.recordingGc.stop(); } catch (_) {}
    }

    if (this.dependencies.recordingManager) {
      try { await this.dependencies.recordingManager.stopAll(); } catch (_) {}
    }

    if (this.dependencies.thumbnailManager) {
      try { await this.dependencies.thumbnailManager.stopAll(); } catch (_) {}
    }

    if (this.dependencies.tapManager) {
      try { await this.dependencies.tapManager.stopAll(); } catch (_) {}
    }

    if (this.dependencies.webhookDispatcher) {
      this.dependencies.webhookDispatcher.stop();
    }

    if (this.dependencies.qoeCollector) {
      this.dependencies.qoeCollector.stop();
    }

    if (this.dependencies.cloudWatchExporter) {
      this.dependencies.cloudWatchExporter.stop();
    }

    if (this.dependencies.meshPipeManager) {
      try {
        await this.dependencies.meshPipeManager.broadcastShutdown();
      } catch (err) {
        log.warn({ err: err.message }, 'broadcastShutdown failed');
      }
      this.dependencies.meshPipeManager.stop();
    }

    // Remove this node from Redis so peer scans treat us as gone immediately,
    // rather than waiting for the 30s lastSeen cutoff in getActiveNodes().
    if (this.dependencies.redisMesh && this.dependencies.redisMesh.connected) {
      try {
        await this.dependencies.redisMesh.client.del(`node:${this.config.nodeId}`);
      } catch (err) {
        log.warn({ nodeId: this.config.nodeId, err: err.message }, 'failed to delete node key from Redis');
      }
    }

    // Disconnect from Redis
    if (this.dependencies.redisMesh) {
      await this.dependencies.redisMesh.disconnect();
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
