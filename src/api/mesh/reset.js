// POST /api/mesh/pipe/reset { sourceNodeId }
// Called by a peer that has just (re)started; we evict any pipe we hold to that
// peer so the background scan can re-establish a fresh one against the peer's
// new pod IP / mediasoup transport.
module.exports = ({ meshPipeManager }) => (req, res) => {
  try {
    const { sourceNodeId } = req.body || {};
    if (!sourceNodeId) return res.status(400).json({ error: 'Missing sourceNodeId' });
    if (meshPipeManager) {
      meshPipeManager.evictPipe(sourceNodeId, `peer ${sourceNodeId} broadcast reset`);
    }
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
