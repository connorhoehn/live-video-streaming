const express = require('express');
const cors = require('cors');
const path = require('path');
const os = require('os');
const mediasoup = require('mediasoup');

// Core components (legacy — used only when USE_DISTRIBUTED_CORE is false)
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
const SessionStore = require('./services/sessionStore');
const LobbyStore = require('./services/lobbyStore');
const PoolService = require('./services/poolService');
const PoolReplenishWorker = require('./workers/pool-replenish');
const ScheduledSessionTracker = require('./workers/scheduled-session-tracker');
const PollService = require('./services/pollService');
const QAService = require('./services/qaService');
const RsvpService = require('./services/rsvpService');
const { RecordingTranscodeWorker } = require('./workers/recording-transcode');
const { ClipExtractorWorker } = require('./workers/clip-extractor');
const { EventBus } = require('./events/eventBus');
const FollowService = require('./services/followService');
const GroupService = require('./services/groupService');
const ChatHub = require('./chat/ChatHub');
const chatWsServer = require('./chat/chatWsServer');
const notificationWsServer = require('./websocket/notificationWsServer');

// Config
const mediaCodecs = require('./config/mediaCodecs');

// Recording
const RecordingManager = require('./recording/RecordingManager');
const RecordingGc = require('./workers/recording-gc');
const SingletonManager = require('./cluster/singletons');

// HLS
const HlsMuxer = require('./hls/HlsMuxer');

// Utils and handlers
const { makeHttpRequest } = require('./utils/http');
const MeshCoordinator = require('./mesh/index');
const PipePullHandler = require('./mesh/PipePullHandler');
const WebSocketHandler = require('./websocket/index');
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

    // Derive cluster port from node ordinal (sfu-0→4101, sfu-1→4102, sfu-2→4103)
    // In k8s all pods use the same PORT so we extract ordinal from NODE_ID.
    const ordinalMatch = nodeId.match(/(\d+)$/);
    const portOffset = ordinalMatch ? parseInt(ordinalMatch[1]) + 1 : (sfuPort - 3000);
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
      pubsubType: process.env.CLUSTER_PUBSUB || 'memory',
    };
  }

  async initialize() {
    if (this.isInitialized) return;

    try {
      const mode = this.useDistributedCore ? 'distributed-core' : 'legacy coordinator';
      console.log(`Initializing application ${this.config.nodeId} [${mode}]...`);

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

      // Initialize recording (gated by RECORDING_ENABLED, default true)
      this.initializeRecording();

      // Initialize HLS muxer (gated by HLS_ENABLED, default true)
      this.initializeHls();

      // Initialize servers
      await this.initializeServers();

      if (this.useDistributedCore) {
        // Start metrics publishing loop (replaces registerWithCluster + startStatsReporting)
        this.startMetricsPublishing();
      } else {
        // Legacy: register with central coordinator
        await this.registerWithCluster();
      }

      this.isInitialized = true;
      console.log(`Application ${this.config.nodeId} initialized successfully`);

    } catch (error) {
      console.error('Application initialization failed:', error);
      throw error;
    }
  }

  async initializeMediaSoup() {
    const portOffset = (this.config.sfuPort - 3000) * 1000;
    const numWorkers = parseInt(process.env.NUM_WORKERS) || os.cpus().length;
    const mediasoupConfig = {
      worker: {
        rtcMinPort: Math.max(10000 + portOffset, 10000),
        rtcMaxPort: Math.min(10000 + portOffset + 999, 65535),
        logLevel: this.config.mediasoupLogLevel,
        logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp']
      },
      router: {
        mediaCodecs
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

    // Multi-worker: create numWorkers workers, each with its own router and
    // WebRtcServer on sequential ports starting from MEDIASOUP_RTC_TCP_PORT.
    const baseTcpPort = parseInt(process.env.MEDIASOUP_RTC_TCP_PORT) || 40001;
    const baseUdpPort = parseInt(process.env.MEDIASOUP_RTC_PORT) || 40000;

    this.dependencies.workers = [];
    this.dependencies.routers = [];
    this.dependencies.webRtcServers = [];
    this._workerRoundRobinIndex = 0;

    for (let i = 0; i < numWorkers; i++) {
      const worker = await mediasoup.createWorker(mediasoupConfig.worker);

      // Attach crash detection handler
      const workerIndex = i;
      worker.on('died', () => {
        console.error(`MediaSoup worker ${workerIndex} died [pid:${worker.pid}]`);
        this.restartWorkerAt(workerIndex);
      });

      // Create router on this worker
      const router = await worker.createRouter({
        mediaCodecs: mediasoupConfig.router.mediaCodecs
      });

      // WebRtcServer: each worker gets its own port pair (sequential from base).
      const tcpPort = baseTcpPort + i;
      const listenInfos = [
        { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: this.config.mediasoupAnnouncedIp, port: tcpPort },
      ];
      if (process.env.ENABLE_UDP !== 'false') {
        const udpPort = baseUdpPort + i;
        listenInfos.unshift({ protocol: 'udp', ip: '0.0.0.0', announcedAddress: this.config.mediasoupAnnouncedIp, port: udpPort });
      }
      const webRtcServer = await worker.createWebRtcServer({ listenInfos });

      this.dependencies.workers.push(worker);
      this.dependencies.routers.push(router);
      this.dependencies.webRtcServers.push(webRtcServer);
    }

    // Backward-compat: expose the first worker/router as singular deps
    this.dependencies.worker = this.dependencies.workers[0];
    this.dependencies.router = this.dependencies.routers[0];
    this.dependencies.webRtcServer = this.dependencies.webRtcServers[0];
    mediasoupConfig.webRtcServer = this.dependencies.webRtcServer;

    this.dependencies.mediasoupConfig = mediasoupConfig;
    this.dependencies.numWorkers = numWorkers;

    console.log(`MediaSoup ${numWorkers} worker(s) and router(s) created for ${this.config.nodeId}`);
  }

  async restartWorkerAt(index) {
    try {
      console.log(`Restarting MediaSoup worker ${index}...`);

      const baseTcpPort = parseInt(process.env.MEDIASOUP_RTC_TCP_PORT) || 40001;
      const baseUdpPort = parseInt(process.env.MEDIASOUP_RTC_PORT) || 40000;

      const newWorker = await mediasoup.createWorker(this.dependencies.mediasoupConfig.worker);

      newWorker.on('died', () => {
        console.error(`MediaSoup worker ${index} died [pid:${newWorker.pid}]`);
        this.restartWorkerAt(index);
      });

      const newRouter = await newWorker.createRouter({
        mediaCodecs: this.dependencies.mediasoupConfig.router.mediaCodecs
      });

      // Re-create WebRtcServer on the same port pair
      const tcpPort = baseTcpPort + index;
      const listenInfos = [
        { protocol: 'tcp', ip: '0.0.0.0', announcedAddress: this.config.mediasoupAnnouncedIp, port: tcpPort },
      ];
      if (process.env.ENABLE_UDP !== 'false') {
        const udpPort = baseUdpPort + index;
        listenInfos.unshift({ protocol: 'udp', ip: '0.0.0.0', announcedAddress: this.config.mediasoupAnnouncedIp, port: udpPort });
      }
      const webRtcServer = await newWorker.createWebRtcServer({ listenInfos });

      this.dependencies.workers[index] = newWorker;
      this.dependencies.routers[index] = newRouter;
      this.dependencies.webRtcServers[index] = webRtcServer;

      // Keep backward-compat singular refs pointing at index 0
      if (index === 0) {
        this.dependencies.worker = newWorker;
        this.dependencies.router = newRouter;
        this.dependencies.webRtcServer = webRtcServer;
      }

      await this.dependencies.routerManager.addRouter(newRouter, {
        isDefault: index === 0,
        workerId: newWorker.pid
      });

      console.log(`MediaSoup worker ${index} restarted successfully [pid:${newWorker.pid}]`);
    } catch (error) {
      console.error(`Failed to restart MediaSoup worker ${index}:`, error);
      setTimeout(() => this.restartWorkerAt(index), 5000);
    }
  }

  // Legacy compat alias
  async restartWorker() {
    return this.restartWorkerAt(0);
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

    console.log('Managers initialized');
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
        console.log('Redis mesh state connected');
      } catch (error) {
        console.warn('Redis mesh state connection failed:', error.message);
      }
    }
    // When useDistributedCore is true, redisMesh is wired as
    // EntityRegistryMeshAdapter in initializeCluster() after the cluster starts.

    this.dependencies.eventBus = new EventBus({ redisMesh: this.dependencies.redisMesh });
    this.dependencies.eventBus.start().catch(err => console.warn('eventBus start failed:', err.message));

    this.dependencies.channelStore = new ChannelStore({
      redisMesh: this.dependencies.redisMesh,
      ingestEndpoint: `http://localhost:${this.config.sfuPort}`,
      playbackBase: `http://localhost:${this.config.sfuPort}`
    });

    this.dependencies.sessionStore = new SessionStore({ redisMesh: this.dependencies.redisMesh });
    this.dependencies.lobbyStore = new LobbyStore({ redisMesh: this.dependencies.redisMesh });

    const channelStore = this.dependencies.channelStore;
    this.dependencies.poolService = new PoolService({
      redisMesh: this.dependencies.redisMesh,
      creators: {
        CHANNEL: async () => { const ch = await channelStore.create({ name: `pool-${Date.now()}` }); return ch.arn; },
        STAGE: async () => { const { randomUUID } = require('crypto'); return `stage_${randomUUID()}`; },
        ROOM: async () => { const { randomUUID } = require('crypto'); return `room_${randomUUID()}`; },
      },
    });

    const poolEnabled = (process.env.POOL_ENABLED || 'true') !== 'false';
    if (poolEnabled) {
      this.dependencies.poolReplenishWorker = new PoolReplenishWorker({
        poolService: this.dependencies.poolService,
        channelStore: this.dependencies.channelStore,
      });
      this.dependencies.poolReplenishWorker.start();
    }

    this.dependencies.scheduledSessionTracker = new ScheduledSessionTracker({
      sessionStore: this.dependencies.sessionStore,
      webhookDispatcher: this.dependencies.webhookDispatcher,
      poolService: this.dependencies.poolService,
      redisMesh: this.dependencies.redisMesh,
    });
    this.dependencies.scheduledSessionTracker.start();

    this.dependencies.pollService = new PollService({ redisMesh: this.dependencies.redisMesh });
    this.dependencies.qaService = new QAService({ redisMesh: this.dependencies.redisMesh });
    this.dependencies.rsvpService = new RsvpService({ redisMesh: this.dependencies.redisMesh });
    this.dependencies.followService = new FollowService({ redisMesh: this.dependencies.redisMesh });
    this.dependencies.groupService = new GroupService({ redisMesh: this.dependencies.redisMesh });
    this.dependencies.chatHub = new ChatHub({ redisMesh: this.dependencies.redisMesh });

    const transcodeEnabled = (process.env.TRANSCODE_ENABLED || 'true') !== 'false';
    if (transcodeEnabled) {
      this.dependencies.recordingTranscodeWorker = new RecordingTranscodeWorker({
        redisMesh: this.dependencies.redisMesh,
        tempDir: this.dependencies.recordingDir,
      });
      this.dependencies.recordingTranscodeWorker.start();
    }

    this.dependencies.clipExtractorWorker = new ClipExtractorWorker({
      redisMesh: this.dependencies.redisMesh,
      recordingDir: this.dependencies.recordingDir,
    });
    this.dependencies.clipExtractorWorker.start();

    this.dependencies.roomManager = new RoomManager();

    // Create one TransportManager per worker/router so each has its own
    // WebRtcServer for port isolation. Round-robin selection is handled by
    // getNextTransportManager().
    this.dependencies.transportManagers = this.dependencies.routers.map((router, i) => {
      const cfg = {
        ...this.dependencies.mediasoupConfig,
        webRtcServer: this.dependencies.webRtcServers[i],
      };
      return new TransportManager(router, cfg);
    });
    // Backward-compat: singular transportManager points at index 0
    this.dependencies.transportManager = this.dependencies.transportManagers[0];

    this.dependencies.routerManager = new RouterManager(
      this.dependencies.workers,
      {
        nodeId: this.config.nodeId,
        ...this.dependencies.mediasoupConfig,
      }
    );

    // Register all routers with the RouterManager
    for (let i = 0; i < this.dependencies.routers.length; i++) {
      await this.dependencies.routerManager.addRouter(this.dependencies.routers[i], {
        isDefault: i === 0,
        workerId: this.dependencies.workers[i].pid
      });
    }

    console.log('Services initialized');
  }

  /**
   * Initialize RecordingManager when RECORDING_ENABLED is not "false".
   * Wires into dependencies so the WHIP handler auto-starts recording
   * when producers are created.
   */
  initializeRecording() {
    const enabled = (process.env.RECORDING_ENABLED || 'true') !== 'false';
    if (!enabled) {
      console.log('Recording disabled (RECORDING_ENABLED=false)');
      return;
    }

    this.dependencies.recordingManager = new RecordingManager({
      router: this.dependencies.router,
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager || null,
      webhookDispatcher: this.dependencies.webhookDispatcher || null,
      coordination: this.dependencies.coordination || null,
      outputDir: '/tmp/recordings',
    });

    // Start tick loop to auto-stop recordings when producers disconnect
    this.dependencies.recordingManager.startTickLoop(3000);
    console.log('RecordingManager initialized (output: /tmp/recordings)');
  }

  initializeHls() {
    const enabled = (process.env.HLS_ENABLED || 'true') !== 'false';
    if (!enabled) {
      console.log('HLS disabled (HLS_ENABLED=false)');
      return;
    }

    this.dependencies.hlsMuxer = new HlsMuxer({
      router: this.dependencies.router,
      transportManager: this.dependencies.transportManager,
      channelStore: this.dependencies.channelStore,
      roomManager: this.dependencies.roomManager,
      meshPipeManager: this.dependencies.meshPipeManager || null,
      timedMetadataQueue: this.dependencies.timedMetadataQueue || null,
      outputDir: '/tmp/hls',
    });

    console.log('HlsMuxer initialized (output: /tmp/hls)');
  }

  /**
   * New path: initialize distributed-core Cluster for peer-to-peer coordination.
   * Replaces initializeMeshCoordination + registerWithCluster.
   */
  async initializeCluster() {
    // Filter out self from seed nodes — prevents unnecessary self-connection.
    // Matches when the seed hostname starts with this node's ID (e.g. sfu-0
    // filters out "sfu-0.sfu.live-streaming.svc.cluster.local:4101").
    const nodeId = this.config.nodeId;
    const seedNodes = (this.config.seedNodes || []).filter(seed => {
      const host = seed.split(':')[0];
      return !host.startsWith(nodeId + '.');
    });

    const clusterAdapter = new ClusterAdapter(this.config.nodeId, {
      redisUrl: this.config.redisUrl,
      clusterPort: this.config.clusterPort,
      seedNodes,
      failureDetection: this.config.failureDetection,
      registryType: this.config.registryType,
      pubsubType: this.config.pubsubType,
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

    // Handle room reclaim after node failure: re-create the room shell so new
    // participants are routed here. Existing participants on the dead node must
    // reconnect (MediaSoup transports are not transferable).
    clusterAdapter.onRoomReclaimed = (roomId, metadata) => {
      console.log(`[Reclaim] Re-creating room shell: ${roomId}`);
      const roomManager = this.dependencies.roomManager;
      if (!roomManager.getRoom(roomId)) {
        roomManager.createRoom({
          roomId,
          metadata: metadata || {},
        }).catch(err => {
          console.error(`[Reclaim] Failed to re-create room ${roomId}:`, err.message);
        });
      }
    };

    // Also expose on dependencies for API handlers
    this.dependencies.nodeId = this.config.nodeId;

    // Wire PipePullHandler for on-demand cross-pod producer piping.
    // When a WHEP viewer lands on a pod missing the producer, the handler
    // on the owner pod responds with piped RTP params.
    if (clusterAdapter.peer && this.dependencies.meshPipeManager) {
      const pipePullHandler = new PipePullHandler({
        clusterAdapter,
        meshPipeManager: this.dependencies.meshPipeManager,
        transportManager: this.dependencies.transportManager,
        router: this.dependencies.router,
        nodeId: this.config.nodeId,
      });
      pipePullHandler.setRoomManager(this.dependencies.roomManager);
      pipePullHandler.start();
      this.dependencies.pipePullHandler = pipePullHandler;
    }

    // Orphan cleanup: when distributed-core detects orphaned srcproducers
    // entities (e.g. owner pod died), release them from the registry.
    if (clusterAdapter.cluster && clusterAdapter.cluster.router) {
      clusterAdapter.cluster.router.on('resource:orphaned', (handle) => {
        const resourceId = handle.resourceId || handle.entityId;
        if (resourceId && resourceId.startsWith('srcproducers:')) {
          clusterAdapter.sourceProducerScope.release(
            resourceId.replace('srcproducers:', '')
          ).catch(() => {});
        }
      });
    }

    // Wire RecordingGc + SingletonManager (leader-elected retention worker)
    const recordingGc = new RecordingGc({
      redisMesh: this.dependencies.redisMesh,
      nodeId: this.config.nodeId,
    });
    const singletonManager = new SingletonManager({
      clusterAdapter,
      recordingGc,
    });
    await singletonManager.start();
    this.dependencies.singletonManager = singletonManager;
    this.dependencies.recordingGc = recordingGc;

    console.log('distributed-core cluster initialized');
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

    console.log('Mesh coordination initialized');
  }

  async initializeServers() {
    // Expose round-robin transport selection and total count on dependencies
    // so handlers (WHIP, WHEP) can distribute load across workers.
    this.dependencies.getNextTransportManager = () => this.getNextTransportManager();
    this.dependencies.getTotalTransportCount = () => this.getTotalTransportCount();
    this.dependencies.maxConnections = parseInt(process.env.MAX_CONNECTIONS) || 200;

    // Create SFU server
    const sfuApp = express();
    sfuApp.use(cors());
    sfuApp.use(express.json());

    // Mount API routes
    sfuApp.use('/api', apiRoutes({
      ...this.dependencies,
      nodeId: this.config.nodeId
    }));

    this.dependencies.nodeId = this.config.nodeId;

    // React SPA served at /ui (built into public/ui by the Docker ui-build stage)
    sfuApp.use('/ui', express.static(path.join(__dirname, '..', 'public', 'ui')));
    sfuApp.get('/ui/*', (req, res) => {
      res.sendFile(path.join(__dirname, '..', 'public', 'ui', 'index.html'));
    });

    this.servers.sfuServer = sfuApp.listen(this.config.sfuPort, () => {
      console.log(`SFU server running on port ${this.config.sfuPort}`);
    });

    // Initialize WebSocket handler
    this.dependencies.webSocketHandler = new WebSocketHandler(
      this.servers.sfuServer,
      this.dependencies
    );
    this.dependencies.webSocketHandler.initialize();

    // IVS-compatible chat WebSocket + per-user notification WebSocket
    chatWsServer.attach(this.servers.sfuServer, {
      chatHub: this.dependencies.chatHub,
      secret: process.env.JWT_SECRET,
    });
    notificationWsServer.attach(this.servers.sfuServer, {
      redisMesh: this.dependencies.redisMesh,
      secret: process.env.JWT_SECRET,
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
  }

  async startClusterCoordinator() {
    const coordinatorApp = express();
    coordinatorApp.use(cors());
    coordinatorApp.use(express.json());

    const coordinatorApiHandler = require('./handlers/api/coordinator');
    coordinatorApp.use('/api', coordinatorApiHandler(this.dependencies.clusterCoordinator));

    this.servers.coordinatorServer = coordinatorApp.listen(this.config.coordinatorPort, () => {
      console.log(`Cluster Coordinator running on port ${this.config.coordinatorPort}`);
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
        console.warn('Failed to register with cluster:', error.message);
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
        console.error('Failed to report stats:', error.message);
      }
    }, 5000);
  }

  /**
   * New path: periodic metrics publishing via distributed-core PubSub.
   * Replaces startStatsReporting + registerWithCluster.
   */
  startMetricsPublishing() {
    setInterval(() => {
      try {
        // Compute current metrics (also updates MetricsRegistry gauges via bridge)
        const metrics = this.dependencies.metricsManager.getMetrics();
        const load = metrics.nodeStats.load;

        // Publish load to cluster so other nodes can make placement decisions
        this.dependencies.clusterAdapter.publishLoad(load);
      } catch (error) {
        console.error('Failed to publish metrics:', error.message);
      }
    }, 5000);
  }

  /**
   * Round-robin: return the next TransportManager (and its associated router)
   * for distributing new transports across workers.
   */
  getNextTransportManager() {
    const tms = this.dependencies.transportManagers;
    const idx = this._workerRoundRobinIndex % tms.length;
    this._workerRoundRobinIndex++;
    return { transportManager: tms[idx], router: this.dependencies.routers[idx], index: idx };
  }

  /**
   * Get the total transport count across all TransportManagers.
   */
  getTotalTransportCount() {
    let total = 0;
    for (const tm of this.dependencies.transportManagers) {
      total += tm.getTransportCount();
    }
    return total;
  }

  async shutdown() {
    console.log('Shutting down application...');

    // Drain: release ownership, signal cluster leave, wait for recordings
    const lifecycle = require('./cluster/lifecycle');
    await lifecycle.gracefulShutdown(this.dependencies).catch(err => {
      console.error('Drain error (non-fatal):', err.message);
    });

    // Stop singleton workers before cluster leaves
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

    // Stop active recordings so ffmpeg flushes final segments
    if (this.dependencies.recordingManager) {
      await this.dependencies.recordingManager.stopAll();
    }

    // Stop event bus
    if (this.dependencies.eventBus) {
      await this.dependencies.eventBus.stop();
    }

    // Disconnect from Redis (legacy path only; EntityRegistryMeshAdapter is a no-op)
    if (this.dependencies.redisMesh && this.dependencies.redisMesh.disconnect) {
      await this.dependencies.redisMesh.disconnect();
    }

    // Close all MediaSoup workers
    if (this.dependencies.workers) {
      for (const worker of this.dependencies.workers) {
        if (worker && !worker.closed) worker.close();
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

    console.log('Application shutdown complete');
  }

  getDependencies() {
    return this.dependencies;
  }

  getServers() {
    return this.servers;
  }
}

module.exports = Application;
