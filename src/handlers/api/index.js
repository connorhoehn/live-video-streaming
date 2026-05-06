const express = require('express');
const router = express.Router();
const { createHealthHandler } = require('../../api/health');

// Sub-routers
const channelsRouter = require('../../api/channels/index');
const transportsRouter = require('../../api/transports/index');
const pipeTransportsRouter = require('../../api/pipe-transports/index');
const nodesRouter = require('../../api/nodes/index');
const statsRouter = require('../../api/stats/index');
const peersRouter = require('../../api/peers/index');
const legacyRouter = require('../../api/legacy');

// Session and pool handlers
const sessionsRouter = require('../../api/sessions/index');
const poolReplenishAdmin = require('../../api/admin/pool');

// Single-endpoint handlers
const cleanupAdmin = require('../../api/admin/cleanup');
const disconnectAdmin = require('../../api/admin/disconnect');
const rotateKeysAdmin = require('../../api/admin/rotate-keys');
const clusterSnapshot = require('../../api/cluster/snapshot');
const crossPodProxy = require('../../api/cross-pod-proxy');
const diagHandler = require('../../api/diag');
const iceServersHandler = require('../../api/ice-servers');
const infoHandler = require('../../api/info');
const clientsHandler = require('../../api/clients');
const getProducers = require('../../api/producers/index');
const jwksHandler = require('../../api/jwks');
const signalingApi = require('./signaling');

module.exports = (dependencies) => {
  // Sub-routers
  router.use('/signaling', signalingApi(dependencies));
  router.use('/sessions', sessionsRouter(dependencies));
  router.use('/channels', channelsRouter(dependencies));
  router.use('/transports', transportsRouter(dependencies));
  router.use('/pipe-transports', pipeTransportsRouter(dependencies));
  router.use('/nodes', nodesRouter(dependencies));
  router.use('/stats', statsRouter(dependencies));
  router.use('/peers', peersRouter(dependencies));
  router.use('/admin/cleanup', cleanupAdmin(dependencies));
  router.post('/admin/rotate-keys', rotateKeysAdmin());
  router.post('/admin/pool/replenish', poolReplenishAdmin(dependencies));
  router.use('/admin', disconnectAdmin(dependencies));

  // Cluster
  router.get('/cluster/snapshot', clusterSnapshot(dependencies));

  // Cross-pod proxy
  router.all('/proxy/:nodeId/*', crossPodProxy(dependencies));

  // Single-endpoint mounts
  router.get('/router-rtp-capabilities', (req, res) => {
    res.json(dependencies.router.rtpCapabilities);
  });

  const healthHandler = createHealthHandler(dependencies);
  router.get('/health', async (req, res) => {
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

  router.get('/ice-servers', iceServersHandler());
  router.get('/endpoints', require('../../api/endpoints')(dependencies));
  router.get('/diag', diagHandler(dependencies));
  router.get('/info', infoHandler(dependencies));
  router.get('/clients', clientsHandler(dependencies));
  router.get('/producers', getProducers(dependencies));
  router.get('/.well-known/jwks.json', jwksHandler());
  router.get('/stream-mappings', (req, res) => {
    const mappings = dependencies.peerManager.getAllStreamMappings();
    res.json(mappings);
  });

  // Legacy deprecated endpoints (old signaling-style transport/room/stream routes)
  router.use('/', legacyRouter(dependencies));

  return router;
};
