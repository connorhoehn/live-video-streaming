const log = require('../../log').child({ subsystem: 'api-transports' });

module.exports = (dependencies) => {
  return async (req, res) => {
    try {
      const { transportId } = req.body;
      const { dtlsParameters } = req.body;
    const { transportManager } = dependencies;
    
    // Validate DTLS parameters
    if (!dtlsParameters || !dtlsParameters.fingerprints || dtlsParameters.fingerprints.length === 0) {
      return res.status(400).json({ error: 'Invalid DTLS parameters' });
    }
    
    // Get transport from manager
    const transportInfo = transportManager.getTransport(transportId);
    if (!transportInfo) {
      return res.status(404).json({ error: 'Transport not found' });
    }
    
    log.info({ transportId }, 'connecting transport');
    log.debug({ dtlsParameters }, 'DTLS parameters');
    await transportManager.connectTransport(transportId, dtlsParameters);
    
    res.json({ success: true });
  } catch (error) {
    log.error({ err: error.message }, 'error connecting transport');
    res.status(500).json({ error: error.message });
  }
  };
};
