// Central API router that mounts all sub-routers
const express = require('express');
const router = express.Router();
const path = require('path');
const { createHealthHandler } = require('../../api/health');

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

const createRoom = require('../../api/rooms/createRoom');
const joinRoom = require('../../api/rooms/joinRoom');
const getRoomInfo = require('../../api/rooms/getRoomInfo');
const deleteRoom = require('../../api/rooms/deleteRoom');

const getStats = require('../../api/stats/getStats');

const createStream = require('../../api/streams/createStream');
const getStreams = require('../../api/streams/getStreams');

const getProducers = require('../../api/producers/index');

// Import signaling API handler
const signalingApi = require('./signaling');

// Channels sub-router (WHIP, WHEP, chat, HLS, etc.)
const channelsRouter = require('../../api/channels/index');

module.exports = (dependencies) => {
  // Mount signaling API routes
  router.use('/signaling', signalingApi(dependencies));

  // Mount channels API
  router.use('/channels', channelsRouter(dependencies));

  // Router RTP capabilities
  router.get('/router-rtp-capabilities', (req, res) => {
    res.json(dependencies.router.rtpCapabilities);
  });

  // Health check endpoint — exercises every mediasoup worker with a 1s per-worker
  // timeout, caches result for 2s. Also reports unhealthy (503) at 80% of
  // MAX_CONNECTIONS for readiness-based load shedding.
  const healthHandler = createHealthHandler(dependencies);
  router.get('/health', async (req, res) => {
    // Capacity-based readiness: report unhealthy at 80% of MAX_CONNECTIONS
    const maxConn = dependencies.maxConnections || parseInt(process.env.MAX_CONNECTIONS) || 200;
    const totalTransports = dependencies.getTotalTransportCount
      ? dependencies.getTotalTransportCount()
      : (dependencies.transportManager ? dependencies.transportManager.getTransportCount() : 0);
    if (totalTransports >= Math.floor(maxConn * 0.8)) {
      return res.status(503).json({
        nodeId: req.nodeId || process.env.NODE_ID || 'unknown',
        status: 'unhealthy',
        reason: `at capacity (${totalTransports}/${maxConn} transports, 80% threshold)`,
        timestamp: new Date().toISOString(),
      });
    }
    return healthHandler(req, res);
  });

  // SFU node registration (from signaling server)
  router.post('/register-sfu', (req, res) => {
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

  // Smart SFU node selection for multi-node streaming
  router.post('/select-sfu-node', (req, res) => {
    try {
      const { streamId, operation, excludeNodes = [] } = req.body;

      // Use distributed-core placement if available
      if (dependencies.clusterAdapter) {
        const aliveNodes = dependencies.clusterAdapter.getAliveNodes();
        const candidates = aliveNodes
          .filter(n => !excludeNodes.includes(n.nodeId))
          .sort((a, b) => a.load - b.load);

        if (candidates.length === 0) {
          return res.status(503).json({ error: 'No SFU nodes available' });
        }

        const selected = candidates[0];
        return res.json({
          nodeId: selected.nodeId,
          host: selected.host,
          port: selected.port,
        });
      }

      // Legacy: use MetricsManager's discovered nodes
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
      console.error('Error selecting SFU node:', error);
      res.status(500).json({ error: error.message });
    }
  });

  // Legacy endpoints — DEPRECATED. Use /transports/* instead.
  router.post('/create-transport', (req, res) => {
    console.warn('[DEPRECATED] POST /api/create-transport — use POST /api/transports/producer or /api/transports/consumer');
    const { type } = req.body;
    if (type === 'producer') {
      return createProducerTransport(dependencies)(req, res);
    } else if (type === 'consumer') {
      return createConsumerTransport(dependencies)(req, res);
    } else {
      return res.status(400).json({ error: 'Invalid transport type' });
    }
  });

  router.post('/connect-transport', (req, res) => {
    console.warn('[DEPRECATED] POST /api/connect-transport — use POST /api/transports/connect');
    return connectTransport(dependencies)(req, res);
  });
  router.post('/produce', (req, res) => {
    console.warn('[DEPRECATED] POST /api/produce — use POST /api/transports/produce');
    return produce(dependencies)(req, res);
  });
  router.post('/consume', (req, res) => {
    console.warn('[DEPRECATED] POST /api/consume — use POST /api/transports/consume');
    return consume(dependencies)(req, res);
  });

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

  // Room management endpoints — DEPRECATED. Use /channels/* for IVS-style workflows.
  router.get('/rooms', (req, res) => {
    console.warn('[DEPRECATED] GET /api/rooms — use /api/channels for IVS-style workflows');
    try {
      const rooms = dependencies.roomManager.getAllRooms();
      res.json(rooms);
    } catch (error) {
      console.error('Error getting rooms:', error);
      res.status(500).json({ error: error.message });
    }
  });
  router.post('/rooms/create', (req, res) => {
    console.warn('[DEPRECATED] POST /api/rooms/create — use /api/channels for IVS-style workflows');
    return createRoom(dependencies)(req, res);
  });
  router.post('/rooms/join', (req, res) => {
    console.warn('[DEPRECATED] POST /api/rooms/join — use /api/channels for IVS-style workflows');
    return joinRoom(dependencies)(req, res);
  });
  router.get('/rooms/:roomId', (req, res) => {
    console.warn('[DEPRECATED] GET /api/rooms/:roomId — use /api/channels for IVS-style workflows');
    return getRoomInfo(dependencies)(req, res);
  });
  router.delete('/rooms/:roomId', (req, res) => {
    console.warn('[DEPRECATED] DELETE /api/rooms/:roomId — use /api/channels for IVS-style workflows');
    return deleteRoom(dependencies)(req, res);
  });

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

  // Stream management endpoints — DEPRECATED. Use /channels/* for IVS-style workflows.
  router.post('/streams/create', (req, res) => {
    console.warn('[DEPRECATED] POST /api/streams/create — use /api/channels for IVS-style workflows');
    return createStream(dependencies.streams, dependencies.metricsManager)(req, res);
  });
  router.get('/streams', (req, res) => {
    console.warn('[DEPRECATED] GET /api/streams — use /api/channels for IVS-style workflows');
    return getStreams(dependencies)(req, res);
  });

  // Producer management endpoints
  router.get('/producers', getProducers(dependencies));

  // Cluster node discovery
  router.get('/nodes', (req, res) => {
    if (dependencies.clusterAdapter) {
      return res.json(dependencies.clusterAdapter.getAliveNodes());
    }
    const nodes = dependencies.clusterCoordinator ?
      dependencies.clusterCoordinator.getNodes() :
      dependencies.metricsManager.getAllSfuNodes();
    // Always include self so local dev shows at least one node
    const nodeId = dependencies.nodeId || process.env.NODE_ID || 'unknown';
    const self = { id: nodeId, nodeId, host: process.env.POD_IP || '127.0.0.1', port: parseInt(process.env.PORT) || 3001, self: true };
    const hasMe = nodes.some(n => (n.id || n.nodeId) === nodeId);
    res.json(hasMe ? nodes : [self, ...nodes]);
  });

  // ICE servers config for WebRTC clients
  router.get('/ice-servers', (req, res) => {
    const servers = [];
    if (process.env.TURN_PUBLIC_URL) {
      servers.push({
        urls: process.env.TURN_PUBLIC_URL,
        username: process.env.TURN_PUBLIC_USER || '',
        credential: process.env.TURN_PUBLIC_PASS || ''
      });
    }
    res.json({
      iceServers: servers.length ? servers : [{ urls: 'stun:stun.l.google.com:19302' }],
      iceTransportPolicy: process.env.ICE_TRANSPORT_POLICY || 'all'
    });
  });

  // Endpoint discovery for multi-pod load balancing
  router.get('/endpoints', (req, res) => {
    const nodeId = dependencies.nodeId || process.env.NODE_ID || 'unknown';
    const port = parseInt(process.env.PORT) || 3001;
    res.json([{
      nodeId,
      url: `http://localhost:${port}`,
      connections: 0,
      self: true
    }]);
  });

  // Diagnostic: dump live transport/consumer/producer state
  router.get('/diag', async (req, res) => {
    const tm = dependencies.transportManager;
    const entries = [];
    for (const [id, info] of tm.transports) {
      const t = info.transport;
      const consumers = [];
      const producers = [];

      // Read from appData maps (populated by TransportManager.createProducer/createConsumer)
      const producerMap = (t.appData && t.appData.producers) || new Map();
      const consumerMap = (t.appData && t.appData.consumers) || new Map();

      for (const p of producerMap.values()) {
        producers.push({ id: p.id, kind: p.kind, paused: p.paused });
      }
      for (const c of consumerMap.values()) {
        consumers.push({ id: c.id, kind: c.kind, paused: c.paused, producerPaused: c.producerPaused });
      }

      // Try getStats
      let stats = null;
      try { stats = await t.getStats(); } catch (_) {}
      entries.push({
        id,
        type: info.type,
        iceState: t.iceState,
        dtlsState: t.dtlsState,
        producerCount: producers.length,
        consumerCount: consumers.length,
        producers,
        consumers,
        bytesRecv: stats?.[0]?.bytesReceived,
        bytesSent: stats?.[0]?.bytesSent
      });
    }
    res.json(entries);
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

  return router;
};
