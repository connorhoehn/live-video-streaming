const log = require('../../log').child({ subsystem: 'api-pipe' });

// Connect pipe transport endpoint
module.exports = (transportManager) => async (req, res) => {
  try {
    const { transportId } = req.params;
    const { ip, port, srtpParameters } = req.body;

    // Get pipe transport from transport manager
    const pipeTransport = transportManager.getPipeTransport(transportId);

    if (!pipeTransport) {
      return res.status(404).json({ error: `Pipe transport ${transportId} not found` });
    }

    // Connect pipe transport through manager
    await transportManager.connectPipeTransport(transportId, { ip, port, srtpParameters });

    log.info(`🚇 [PIPE] Connected pipe transport ${transportId} to ${ip}:${port}`);
    res.status(200).json({ success: true });
  } catch (error) {
    log.error('Error connecting pipe transport:', error);
    res.status(500).json({ error: error.message });
  }
};
