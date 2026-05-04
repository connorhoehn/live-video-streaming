// Admin quota management endpoints
const log = require('../../log').child({ subsystem: 'admin-quotas' });

/**
 * GET /api/admin/quotas — Get quota usage for all accounts
 */
const getQuotas = (deps) => async (req, res) => {
  try {
    if (!deps.quotaEnforcer) {
      return res.status(503).json({ error: 'Quota enforcer not available' });
    }

    const account = req.query.account || 'default';
    const usage = await deps.quotaEnforcer.getUsage(account);

    res.json(usage);
  } catch (err) {
    log.error({ err: err.message }, 'getQuotas failed');
    res.status(500).json({ error: err.message });
  }
};

/**
 * PUT /api/admin/quotas — Set quota limits for an account
 * Body: { account: string, limits: { MAX_CONCURRENT_STREAMS?, MAX_VIEWERS_PER_CHANNEL? } }
 */
const setQuotas = (deps) => async (req, res) => {
  try {
    if (!deps.quotaEnforcer) {
      return res.status(503).json({ error: 'Quota enforcer not available' });
    }

    const { account, limits } = req.body || {};
    if (!account || !limits) {
      return res.status(400).json({ error: 'account and limits required' });
    }

    deps.quotaEnforcer.setAccountQuota(account, limits);

    res.json({
      ok: true,
      account,
      limits
    });
  } catch (err) {
    log.error({ err: err.message }, 'setQuotas failed');
    res.status(500).json({ error: err.message });
  }
};

module.exports = {
  getQuotas,
  setQuotas
};
