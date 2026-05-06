'use strict';

// POST /api/admin/pool/replenish — manually trigger pool replenishment

module.exports = (deps) => async (req, res) => {
  try {
    const adminToken = process.env.ADMIN_TOKEN || 'admin';
    const m = (req.headers.authorization || '').match(/^Bearer\s+(.+)$/);
    if (!m || m[1].trim() !== adminToken) return res.status(401).json({ error: 'admin token required' });

    const { poolReplenishWorker, poolService } = deps;
    if (!poolService) return res.status(503).json({ error: 'pool service unavailable' });

    let result;
    if (poolReplenishWorker) {
      result = await poolReplenishWorker.run();
    } else {
      result = { depths: await poolService.allDepths() };
    }

    res.json({ ok: true, ...result });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
};
