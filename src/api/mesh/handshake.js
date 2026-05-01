const log = require('../../log').child({ subsystem: 'api-mesh' });

module.exports = ({ meshPipeManager }) => async (req, res) => {
  try {
    const { sourceNodeId, ip, port, srtpParameters } = req.body;
    if (!sourceNodeId || !ip || !port) {
      return res.status(400).json({ error: 'Missing sourceNodeId/ip/port' });
    }
    const result = await meshPipeManager.handleHandshake({
      sourceNodeId, ip, port, srtpParameters
    });
    res.json(result);
  } catch (err) {
    log.error({ err: err.message }, 'handshake failed');
    res.status(500).json({ error: err.message });
  }
};
