// Quota enforcement middleware for WHIP, WHEP, and HLS endpoints.
// Checks concurrent stream/viewer limits before allowing connections.

const log = require('../log').child({ subsystem: 'quota-middleware' });

/**
 * Middleware to check concurrent stream quota before WHIP ingest
 * @param {object} deps - Application dependencies
 * @param {object} deps.quotaEnforcer - QuotaEnforcer instance
 * @returns {Function} Express middleware
 */
function checkStreamQuota(deps) {
  return async (req, res, next) => {
    try {
      if (!deps.quotaEnforcer) return next();

      // Extract account from channel or use default
      const arn = decodeURIComponent(req.params.arn);
      const account = 'default'; // TODO: extract from channel metadata or JWT claims

      const check = await deps.quotaEnforcer.checkConcurrentStreams(account);
      if (!check.allowed) {
        log.info({ arn, account, current: check.current, limit: check.limit }, 'stream quota exceeded');
        return res.status(429)
          .set('Retry-After', '60')
          .type('text/plain')
          .send(`Concurrent stream limit exceeded (${check.current}/${check.limit})`);
      }

      // Attach account to request for use in handler
      req.quotaAccount = account;
      next();
    } catch (err) {
      log.error({ err: err.message }, 'checkStreamQuota failed');
      // Fail open - allow request if quota check fails
      next();
    }
  };
}

/**
 * Middleware to check viewer quota before WHEP/HLS connections
 * @param {object} deps - Application dependencies
 * @param {object} deps.quotaEnforcer - QuotaEnforcer instance
 * @returns {Function} Express middleware
 */
function checkViewerQuota(deps) {
  return async (req, res, next) => {
    try {
      if (!deps.quotaEnforcer) return next();

      const arn = decodeURIComponent(req.params.arn);
      const account = 'default'; // TODO: extract from channel metadata or JWT claims

      const check = await deps.quotaEnforcer.checkViewerLimit(arn, account);
      if (!check.allowed) {
        log.info({ arn, account, current: check.current, limit: check.limit }, 'viewer quota exceeded');
        return res.status(429)
          .set('Retry-After', '30')
          .type('text/plain')
          .send(`Viewer limit exceeded for this channel (${check.current}/${check.limit})`);
      }

      req.quotaAccount = account;
      next();
    } catch (err) {
      log.error({ err: err.message }, 'checkViewerQuota failed');
      // Fail open
      next();
    }
  };
}

module.exports = {
  checkStreamQuota,
  checkViewerQuota
};
