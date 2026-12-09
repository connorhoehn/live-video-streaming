// Quota enforcement middleware for WHIP, WHEP, and HLS endpoints.
// Checks concurrent stream/viewer limits before allowing connections.

const log = require('../log').child({ subsystem: 'quota-middleware' });
const { streamSlot } = require('../services/quotaEnforcer');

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
async function resolveQuotaAccount(req, channelStore, arn, channel) {
  try {
    const ch = channel !== undefined ? channel : (channelStore && arn ? await channelStore.get(arn) : null);
    if (ch && ch.accountId) return ch.accountId;
  } catch (_) { /* fall through */ }
  if (req.token && req.token.accountId) return req.token.accountId;
  return 'default';
}

// Payload of a bearer JWT, NOT verified (this runs before WHIP auth). Used
// only to predict which publisher identity the request will take; see
// whipPublisherId. null for anything that is not a JWT.
function unverifiedJwtPayload(req) {
  const m = /^Bearer\s+(\S+)$/i.exec((req.headers && req.headers.authorization) || '');
  const parts = m ? m[1].split('.') : [];
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload && typeof payload === 'object' ? payload : null;
  } catch (_) {
    return null;
  }
}

/**
 * The participant id a WHIP request will publish under, predicted before
 * authentication, by the same rules as the WHIP handler
 * (src/api/channels/index.js):
 *   - participant JWT (not an `arn: '*'` admin JWT): `?memberId` /
 *     `?participantId` if given (the handler 403s it unless the token owns
 *     it), else the token's participantId, else its mid;
 *   - stream key / admin: the query id if given, else the fixed
 *     STREAM_KEY_PUBLISHER_ID on a single-publisher (broadcast) channel,
 *     else a fresh `whip-<ms>` id — which can never be a re-publish: null.
 * The prediction is unverified, and it is only ever used to exempt a
 * request from the stream limit when a live session under exactly that id
 * exists on this pod — the session the handler will supersede once auth has
 * fixed the identity. A request whose credential then fails gets its 401/403
 * and creates nothing.
 */
function whipPublisherId(req, channel) {
  const q = req.query || {};
  const requested = q.memberId || q.participantId;
  const jwt = unverifiedJwtPayload(req);
  if (jwt && jwt.arn !== '*') {
    if (typeof requested === 'string' && requested) return requested;
    const claimed = [jwt.participantId, jwt.mid].find((id) => typeof id === 'string' && id.trim());
    return claimed || null;
  }
  if (typeof requested === 'string' && requested) return requested;
  // Lazy: the channel routes module requires this one.
  const { isSinglePublisherChannel, STREAM_KEY_PUBLISHER_ID } = require('../api/channels');
  return isSinglePublisherChannel(channel) ? STREAM_KEY_PUBLISHER_ID : null;
}

/**
 * Live WHIP sessions on this pod that a publish as `participantId` on `arn`
 * will supersede (src/api/channels/supersedePublisher.js closes every
 * producer transport of that participant on the channel). Only transports a
 * WHIP POST created carry `releaseStreamQuota`, i.e. were charged.
 *
 * Sessions charged as a publisher slot (`streamQuotaSlot`, set by the WHIP
 * handler) are not counted: the reconnect re-takes that slot, which the
 * enforcer's held-slot check already admits. Discounting them as well would
 * admit one stream too many whenever the slot itself is gone (expired, or
 * Redis lost it) — the session is then not in the count to begin with.
 * Only sessions charged on the plain counter remain to be counted here.
 */
function sessionsSupersededBy(transportManager, arn, participantId) {
  if (!participantId || !transportManager || !transportManager.transports) return 0;
  let n = 0;
  for (const [, entry] of transportManager.transports) {
    if (!entry || entry.type !== 'producer') continue;
    if (entry.roomId !== arn || entry.participantId !== participantId) continue;
    if (typeof entry.releaseStreamQuota !== 'function') continue;
    if (entry.streamQuotaSlot) continue;
    if (entry.transport && entry.transport.closed) continue;
    n += 1;
  }
  return n;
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
      let channel = null;
      try { channel = deps.channelStore ? await deps.channelStore.get(arn) : null; } catch (_) { channel = null; }
      const account = await resolveQuotaAccount(req, deps.channelStore, arn, channel);

      // A reconnecting publisher (same channel, same identity) supersedes
      // its previous session in the handler; that session must not count
      // against this request, or an account at its limit cannot reconnect
      // until the old session times out.
      const participantId = whipPublisherId(req, channel);
      const slot = streamSlot(arn, participantId);
      const supersedes = sessionsSupersededBy(deps.transportManager, arn, participantId);

      const check = await deps.quotaEnforcer.checkConcurrentStreams(account, { slot, supersedes });
      if (!check.allowed) {
        log.info({ arn, account, current: check.current, limit: check.limit }, 'stream quota exceeded');
        return res.status(429)
          .set('Retry-After', '60')
          .type('text/plain')
          .send(`Concurrent stream limit exceeded (${check.current}/${check.limit})`);
      }
      if (supersedes > 0) {
        log.info({ arn, account, participantId, supersedes, current: check.current, limit: check.limit },
          'stream quota: reconnect admitted — its previous session is superseded');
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
 * Middleware that resolves viewer-quota context for WHEP/HLS connections
 * and attaches it to req for the handler's atomic CHECK-AND-INCR.
 *
 * hub#1231: the old pattern did a GET-based snapshot check here and the
 * handler INCR'd later — those two operations across pods were not atomic
 * and over-admitted at limit-1 under concurrency. The middleware no longer
 * gates; it just resolves the account and the effective limit, attaches
 * both to req, and lets the handler decide via tryIncrementViewers (which
 * collapses the gate to one round-trip via Lua).
 *
 * Sets:
 *   req.quotaAccount       — string ('default' or tenant id)
 *   req.viewerQuotaLimit   — number (0 means unlimited; handler short-circuits)
 *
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

      // Resolve the effective limit so the handler can short-circuit
      // unlimited (0) and call tryIncrementViewers with a concrete cap.
      // We do NOT gate here — that's the whole point of hub#1231.
      let limit = 0;
      try {
        limit = await deps.quotaEnforcer.resolveQuota(account, 'MAX_VIEWERS_PER_CHANNEL');
      } catch (err) {
        // Fall open: limit stays 0 (unlimited). matches the prior failure
        // mode when checkViewerLimit threw — we never blocked there either.
        log.error({ err: err.message, arn, account }, 'resolveQuota(viewers) failed; admitting unlimited');
      }

      req.quotaAccount = account;
      req.viewerQuotaLimit = limit;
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
  whipPublisherId,
  sessionsSupersededBy,
};
