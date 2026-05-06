const express = require('express');

module.exports = (dependencies) => {
  const router = express.Router();
  router.get('/', (req, res) => {
    const peers = dependencies.peerManager.getAllPeers();
    res.json(peers);
  });

  router.get('/stats', (req, res) => {
    const stats = dependencies.peerManager.getConnectionStats();
    res.json(stats);
  });

  // Stream mappings (logically related to peers)
  router.get('/stream-mappings', (req, res) => {
    const mappings = dependencies.peerManager.getAllStreamMappings();
    res.json(mappings);
  });

  return router;
};
