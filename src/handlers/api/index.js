const log = require('../../log').child({ subsystem: 'api-handler' });
// Central API router that mounts all sub-routers
const express = require('express');
const router = express.Router();
const path = require('path');

// Import individual API route handlers
const createProducerTransport = require('../../api/transports/createProducerTransport');
const createConsumerTransport = require('../../api/transports/createConsumerTransport');
const connectTransport = require('../../api/transports/connectTransport');
const produce = require('../../api/transports/produce');
const consume = require('../../api/transports/consume');

const createPipeTransport = require('../../api/pipe-transports/create');
const connectPipeTransport = require('../../api/pipe-transports/connect');
const producePipe = require('../../api/pipe-transports/produce');
const consumePipe = require('../../api/pipe-transports/consume');
const pipeProducePipe = require('../../api/pipe-transports/pipe-produce');
const cleanupPipe = require('../../api/pipe-transports/cleanup');

const proxyHandler = require('../../api/proxy');
const meshHandshake = require('../../api/mesh/handshake');
const meshProduce = require('../../api/mesh/produce');
const meshList = require('../../api/mesh/list');
const meshReset = require('../../api/mesh/reset');

const testIngest = require('../../api/test/ingest');
const testIngestTeardown = require('../../api/test/ingest-teardown');
const testEgress = require('../../api/test/egress');

const channelsRouter = require('../../api/channels');
const srtRouter = require('../../api/srt');

const createRoom = require('../../api/rooms/createRoom');
const joinRoom = require('../../api/rooms/joinRoom');
const getRoomInfo = require('../../api/rooms/getRoomInfo');
const deleteRoom = require('../../api/rooms/deleteRoom');

const getStats = require('../../api/stats/getStats');

const createStream = require('../../api/streams/createStream');
const getStreams = require('../../api/streams/getStreams');

const getProducers = require('../../api/producers/index');

const metricsHandler = require('../../api/metrics');
const qoeStreamsHandler = require('../../api/qoeStreams');
const { createHealthHandler } = require('../../api/health');

// Admin endpoints
const adminFlags = require('../../api/admin/flags');
const adminCleanup = require('../../api/admin/cleanup');

// Browser-facing pod discovery
const endpointsHandler = require('../../api/endpoints');

// Import signaling API handler
const signalingApi = require('./signaling');

module.exports = (dependencies) => {
  // Mount signaling API routes
  router.use('/signaling', signalingApi(dependencies));

  // Router RTP capabilities
  router.get('/router-rtp-capabilities', (req, res) => {
    res.json(dependencies.router.rtpCapabilities);
  });

  // Health check endpoint — actually round-trips through every mediasoup
  // worker (each call wrapped in a 1s timeout, the verdict cached for 2s) so
  // a wedged event loop or hung worker shows up as 503 here. See
  // src/api/health.js for the rationale.
  router.get('/health', createHealthHandler(dependencies));

  // SFU node registration (from signaling server)
  router.post('/register-sfu', (req, res) => {
    const { nodeId, port, capabilities } = req.body;
    
    dependencies.metricsManager.addSfuNode(nodeId, {
      port,
      capabilities,
      connections: 0,
      status: 'active'
    });
    
    log.info({ nodeId, port }, 'SFU node registered');
    
    // Broadcast to monitoring dashboard if websocket available
    if (dependencies.webSocketHandler) {
      dependencies.webSocketHandler.broadcastToAll('sfu-registered', { nodeId, port, capabilities });
    }
    
    res.json({ success: true, nodeId });
  });

  // Smart SFU node selection for multi-node streaming
  router.post('/select-sfu-node', (req, res) => {
    try {
      const { streamId, operation, excludeNodes = [] } = req.body;
      
      const selectedNode = dependencies.metricsManager.selectBestSfuNode(excludeNodes);
      
      if (!selectedNode) {
        return res.status(503).json({ error: 'No SFU nodes available' });
      }
      
      res.json({
        nodeId: selectedNode.nodeId,
        host: 'localhost',
        port: selectedNode.port,
        capabilities: selectedNode.capabilities
      });
    } catch (error) {
      log.error({ err: error.message }, 'error selecting SFU node');
      res.status(500).json({ error: error.message });
    }
  });

  // Legacy endpoints for backward compatibility
  router.post('/create-transport', (req, res) => {
    const { type } = req.body;
    if (type === 'producer') {
      return createProducerTransport(dependencies)(req, res);
    } else if (type === 'consumer') {
      return createConsumerTransport(dependencies)(req, res);
    } else {
      return res.status(400).json({ error: 'Invalid transport type' });
    }
  });

  router.post('/connect-transport', connectTransport(dependencies));
  router.post('/produce', produce(dependencies));
  router.post('/consume', consume(dependencies));

  // Modern transport endpoints
  router.post('/transports/producer', createProducerTransport(dependencies));
  router.post('/transports/consumer', createConsumerTransport(dependencies));
  router.post('/transports/connect', connectTransport(dependencies));
  router.post('/transports/produce', produce(dependencies));
  router.post('/transports/consume', consume(dependencies));

  // Pipe transport endpoints (static paths before parameterized paths to avoid :transportId capturing "create"/"cleanup")
  router.post('/pipe-transports/create', createPipeTransport(dependencies.transportManager, dependencies.routerManager));
  router.post('/pipe-transports/cleanup', cleanupPipe(dependencies));
  router.post('/pipe-transports/:transportId/connect', connectPipeTransport(dependencies.transportManager));
  router.post('/pipe-transports/:transportId/produce', producePipe(dependencies.transportManager));
  router.post('/pipe-transports/:transportId/consume', consumePipe(dependencies));
  router.post('/pipe-transports/:transportId/pipe-produce', pipeProducePipe(dependencies));

  // Mesh pipe coordination (cross-node piping between SFU processes)
  router.post('/mesh/pipe/handshake', meshHandshake(dependencies));
  router.post('/mesh/pipe/produce', meshProduce(dependencies));
  router.post('/mesh/pipe/reset', meshReset(dependencies));
  router.get('/mesh/pipe/producers', meshList(dependencies));

  // Data-plane test endpoints (PlainTransport ingress/egress for ffmpeg)
  router.post('/test/ingest', testIngest(dependencies));
  router.post('/test/ingest-teardown', testIngestTeardown(dependencies));
  router.post('/test/egress', testEgress(dependencies));

  // IVS-shaped Channels resource (CRUD + stream keys)
  router.use('/channels', channelsRouter(dependencies));
  router.use('/srt', srtRouter(dependencies));

  // Cluster-wide tap view (Redis-backed). Aggregates all pods.
  router.get('/taps', async (req, res) => {
    try {
      if (!dependencies.tapManager) return res.json([]);
      const arn = req.query.arn ? decodeURIComponent(req.query.arn) : null;
      const all = await dependencies.tapManager.listAllFromRedis(arn);
      res.json(all);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  // Room management endpoints
  router.get('/rooms', (req, res) => {
    try {
      const rooms = dependencies.roomManager.getAllRooms();
      res.json(rooms);
    } catch (error) {
      log.error({ err: error.message }, 'error getting rooms');
      res.status(500).json({ error: error.message });
    }
  });
  router.post('/rooms/create', createRoom(dependencies));
  router.post('/rooms/join', joinRoom(dependencies));
  router.get('/rooms/:roomId', getRoomInfo(dependencies));
  router.delete('/rooms/:roomId', deleteRoom(dependencies));

  // Statistics endpoints
  router.get('/stats', getStats(dependencies));
  router.get('/stats/node', (req, res) => {
    const metrics = dependencies.metricsManager.getMetrics();
    res.json(metrics.nodeStats);
  });

  router.get('/stats/transport', (req, res) => {
    const metrics = dependencies.metricsManager.getMetrics();
    res.json(metrics.transportStats);
  });

  router.get('/stats/router', (req, res) => {
    const metrics = dependencies.metricsManager.getMetrics();
    res.json(metrics.routerStats);
  });

  // Node information endpoint
  router.get('/info', (req, res) => {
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
      timestamp: new Date().toISOString()
    });
  });

  // Prometheus metrics + QoE JSON snapshot (Phase C4)
  router.get('/metrics', metricsHandler(dependencies));
  router.get('/qoe/streams', qoeStreamsHandler(dependencies));

  // Stream management endpoints
  router.post('/streams/create', createStream(dependencies.streams, dependencies.metricsManager));
  router.get('/streams', getStreams(dependencies));

  // Producer management endpoints
  router.get('/producers', getProducers(dependencies));

  // Browser-facing proxy: forwards GETs to peer SFUs by node id (resolved
  // via Redis). Lets the dashboard run inside one pod's port-forward and
  // still probe peers without exposing every pod IP to the host.
  router.get('/proxy/:nodeId/*', proxyHandler(dependencies));

  // Admin: read-only feature-flag state for this pod
  router.get('/admin/flags', adminFlags());

  // Admin: lifecycle cleanup (dry-run + nodes/recordings/all). Bearer-auth'd.
  router.use('/admin/cleanup', adminCleanup(dependencies));

  // Admin: quota management endpoints (hub#798)
  {
    const { getQuotas, setQuotas } = require('../../api/admin/quotas');
    router.get('/admin/quotas', getQuotas(dependencies));
    router.put('/admin/quotas', express.json({ limit: '4kb' }), setQuotas(dependencies));
  }

  // Admin: moderation kick endpoints (hub#142).
  // - DisconnectParticipant (Stages):  DELETE /admin/channels/:arn/participants/:participantId
  // - DisconnectUser (Chat):           DELETE /admin/channels/:arn/chat-users/:userId
  {
    const { disconnectParticipant, disconnectChatUser } = require('../../api/admin/disconnect');
    router.delete(
      '/admin/channels/:arn/participants/:participantId',
      express.json({ limit: '4kb' }),
      disconnectParticipant(dependencies)
    );
    router.delete(
      '/admin/channels/:arn/chat-users/:userId',
      express.json({ limit: '4kb' }),
      disconnectChatUser(dependencies)
    );
  }

  // Browser-facing pod discovery — drives the dashboard's WHIP target picker.
  router.get('/endpoints', endpointsHandler(dependencies));

  // ICE servers for browser WebRTC clients.
  router.get('/ice-servers', (req, res) => {
    const servers = [];
    const turnPublicUrl = process.env.TURN_PUBLIC_URL;
    if (turnPublicUrl) {
      const entry = { urls: turnPublicUrl };
      if (process.env.TURN_PUBLIC_USER) entry.username = process.env.TURN_PUBLIC_USER;
      if (process.env.TURN_PUBLIC_PASS) entry.credential = process.env.TURN_PUBLIC_PASS;
      servers.push(entry);
    }
    res.json({ iceServers: servers, iceTransportPolicy: process.env.ICE_TRANSPORT_POLICY || 'all' });
  });

  // Cluster snapshot — operator-facing JSON view of dcore_* state (hub#133).
  router.get('/cluster/snapshot', require('../../api/cluster/snapshot')(dependencies));

  // Cluster coordinator endpoints (moved from cluster-coordinator.js).
  // Prefer the coordination façade (works on every SFU pod, not just the
  // coordinator). Falls back to in-process state if the façade has no
  // backend connected (dev / single-pod).
  router.get('/nodes', async (req, res) => {
    try {
      // Prefer distributed-core cluster membership when available
      if (dependencies.clusterAdapter && dependencies.clusterAdapter._started) {
        return res.json(dependencies.clusterAdapter.getAliveNodes());
      }
      if (dependencies.coordination && dependencies.coordination.isConnected()) {
        const nodes = await dependencies.coordination.getMembers();
        return res.json(nodes);
      }
      const nodes = dependencies.clusterCoordinator
        ? dependencies.clusterCoordinator.getNodes()
        : dependencies.metricsManager.getAllSfuNodes();
      res.json(nodes);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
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

  router.get('/peers/stats', (req, res) => {
    const stats = dependencies.peerManager.getConnectionStats();
    res.json(stats);
  });

  // Stream mapping endpoints
  router.get('/stream-mappings', (req, res) => {
    const mappings = dependencies.peerManager.getAllStreamMappings();
    res.json(mappings);
  });

  // MediaSoup client bundle (from web-server.js)
  router.get('/mediasoup-client.js', (req, res) => {
    res.type('application/javascript');
    res.send(`
// Simple MediaSoup Client wrapper with robust error handling
window.mediasoupClient = {
  Device: class Device {
    constructor() {
      this.loaded = false;
      this.rtpCapabilities = null;
      this._id = 'device_' + Math.random().toString(36).substr(2, 9);
      console.log(\`📱 MediaSoup Device created: \${this._id}\`);
    }
    
    async load(options) {
      try {
        if (!options || !options.routerRtpCapabilities) {
          throw new Error('Invalid router RTP capabilities');
        }
        
        this.rtpCapabilities = options.routerRtpCapabilities;
        this.loaded = true;
        log.info({ deviceId: this._id }, 'MediaSoup device loaded successfully');

        await new Promise(resolve => setTimeout(resolve, 100));
      } catch (error) {
        log.error({ err: error.message }, 'device load failed');
        throw error;
      }
    }
    
    canProduce(kind) {
      if (!this.loaded) {
        log.warn({ kind }, 'device not loaded, cannot produce');
        return false;
      }
      return kind === 'video' || kind === 'audio';
    }
    
    async createSendTransport(transportOptions) {
      if (!this.loaded) {
        throw new Error('Device not loaded');
      }
      
      return new SendTransport(transportOptions);
    }
    
    async createRecvTransport(transportOptions) {
      if (!this.loaded) {
        throw new Error('Device not loaded');
      }
      
      return new RecvTransport(transportOptions);
    }
  },
  
  // Mock transport classes for testing
  SendTransport: class SendTransport {
    constructor(options) {
      this.id = options.id;
      this.iceParameters = options.iceParameters;
      this.iceCandidates = options.iceCandidates;
      this.dtlsParameters = options.dtlsParameters;
      this.closed = false;
    }
    
    async produce(options) {
      if (this.closed) throw new Error('Transport closed');
      return new Producer(options);
    }
    
    close() {
      this.closed = true;
    }
  },
  
  RecvTransport: class RecvTransport {
    constructor(options) {
      this.id = options.id;
      this.iceParameters = options.iceParameters;
      this.iceCandidates = options.iceCandidates;
      this.dtlsParameters = options.dtlsParameters;
      this.closed = false;
    }
    
    async consume(options) {
      if (this.closed) throw new Error('Transport closed');
      return new Consumer(options);
    }
    
    close() {
      this.closed = true;
    }
  }
};

// Mock Producer and Consumer classes
class Producer {
  constructor(options) {
    this.id = 'producer_' + Math.random().toString(36).substr(2, 9);
    this.kind = options.kind;
    this.track = options.track;
    this.closed = false;
  }
  
  close() {
    this.closed = true;
  }
}

class Consumer {
  constructor(options) {
    this.id = options.id;
    this.kind = options.kind;
    this.rtpParameters = options.rtpParameters;
    this.closed = false;
  }
  
  close() {
    this.closed = true;
  }
}
`);
  });

  return router;
};
