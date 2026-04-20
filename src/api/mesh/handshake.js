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
    console.error('[MESH] handshake failed:', err);
    res.status(500).json({ error: err.message });
  }
};
