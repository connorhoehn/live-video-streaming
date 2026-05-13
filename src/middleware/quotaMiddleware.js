// Quota enforcement middleware for WHIP, WHEP, and HLS endpoints.
// Checks concurrent stream/viewer limits before allowing connections.

const log = require('../log').child({ subsystem: 'quota-middleware' });

/**
 * Resolve the quota account for a request, in priority order:
 *   1. Channel metadata (`channel.accountId`) — set at channel-create time
 *      by multi-tenant adopters. Single-tenant deployments leave this unset.
 *   2. JWT claim (`req.token.accountId`) — populated when bearer auth ran
 *      before this middleware (e.g. WHEP playbackAuthMiddleware).
 *   3. `'default'` — single-tenant fallback. The quota system treats every
 *      request as the same logical tenant.
 *
 * The channel lookup is best-effort: any error falls through to the JWT
 * claim or default. This middleware should never reject because of a
 * resolution failure — quota enforcement itself is the only gate.
 */
async function resolveQuotaAccount(req, channelStore, arn) {
  try {
    if (channelStore && arn) {
      const ch = await channelStore.get(arn);
      if (ch && ch.accountId) return ch.accountId;
    }
  } catch (_) { /* fall through */ }
  if (req.token && req.token.accountId) return req.token.accountId;
  return 'default';
}

/**
 * Middleware to check concurrent stream quota before WHIP ingest
 * @param {object} deps - Application dependencies
 * @param {object} deps.quotaEnforcer - QuotaEnforcer instance
 * @param {object} [deps.channelStore] - ChannelStore for tenant lookup
 * @returns {Function} Express middleware
 */
function checkStreamQuota(deps) {
  return async (req, res, next) => {
    try {
      if (!deps.quotaEnforcer) return next();

      const arn = decodeURIComponent(req.params.arn);
      const account = await resolveQuotaAccount(req, deps.channelStore, arn);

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
 * @param {object} [deps.channelStore] - ChannelStore for tenant lookup
 * @returns {Function} Express middleware
 */
function checkViewerQuota(deps) {
  return async (req, res, next) => {
    try {
      if (!deps.quotaEnforcer) return next();

      const arn = decodeURIComponent(req.params.arn);
      const account = await resolveQuotaAccount(req, deps.channelStore, arn);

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
  checkViewerQuota,
  resolveQuotaAccount,
};
