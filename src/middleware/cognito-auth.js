'use strict';
/**
 * Cognito JWT auth middleware — validates RS256 Bearer tokens issued by an
 * Amazon Cognito User Pool. No route mounts it any more: /api/sessions takes
 * only the service token (src/api/sessions/index.js uses `isServiceToken`
 * from here), because a user token there bypassed platform-api's lobby
 * rules. Kept for callers that need Cognito verification.
 *
 * Env config:
 *   COGNITO_USER_POOL_ID   required  — e.g. us-east-1_XXXXXXXXX
 *   COGNITO_REGION         optional  — default us-east-1
 *   COGNITO_CLIENT_ID      optional  — when set, `aud` claim is validated
 *   LVS_SERVICE_TOKEN      optional  — a service credential. A caller that
 *                          presents `Bearer <LVS_SERVICE_TOKEN>` (constant-time
 *                          compare) passes as a SERVICE, not a user: sets
 *                          req.serviceCaller = true, no cognito claims. This is
 *                          how platform-api calls these routes without
 *                          forwarding its user's bearer (the OrgIQ deployment
 *                          mints it as `orgiq-social-sfu-service-token`).
 *                          Unset → only Cognito tokens (unchanged). The
 *                          identity these routes act on comes from the body
 *                          (creatorId / userId), which the service fills from
 *                          its own verified principal.
 *
 * Dev bypass:
 *   LVS_AUTH_BYPASS=true + INSECURE_DEV_MODE=true (NODE_ENV != production)
 *   Logs a WARN on every bypassed request. Never active in production.
 *
 * On failure: 401 { error: 'auth_failed', reason: '...' }
 */

const crypto = require('crypto');
const { insecureDevMode } = require('../config/insecureDev');
const { createRemoteJWKSet, jwtVerify } = require('jose');
const log = require('../log').child({ subsystem: 'cognito-auth' });

// ── JWKS cache (one per process; refreshed by jose automatically) ──────────

let _jwks = null;

function getJwks(issuer) {
  if (!_jwks) {
    const jwksUri = new URL(`${issuer}/.well-known/jwks.json`);
    _jwks = createRemoteJWKSet(jwksUri);
  }
  return _jwks;
}

// ── Derive issuer URL from pool config ─────────────────────────────────────

function buildIssuer(region, userPoolId) {
  return `https://cognito-idp.${region}.amazonaws.com/${userPoolId}`;
}

// ── Service token (LVS_SERVICE_TOKEN) ───────────────────────────────────────

/** Constant-time: does `presented` equal the configured service token? */
function isServiceToken(presented) {
  const expected = (process.env.LVS_SERVICE_TOKEN || '').trim();
  if (!expected || !presented) return false;
  const a = crypto.createHash('sha256').update(expected).digest();
  const b = crypto.createHash('sha256').update(presented).digest();
  return crypto.timingSafeEqual(a, b);
}

// ── Middleware factory (called once at mount time) ─────────────────────────

function cognitoAuth(req, res, next) {
  const region = process.env.COGNITO_REGION || 'us-east-1';
  const userPoolId = process.env.COGNITO_USER_POOL_ID;
  const clientId = process.env.COGNITO_CLIENT_ID || null;
  const bypass = process.env.LVS_AUTH_BYPASS === 'true' && insecureDevMode();

  // Dev bypass path — never active in production.
  if (bypass) {
    log.warn({ path: req.path }, 'LVS_AUTH_BYPASS active — skipping Cognito JWT validation');
    return next();
  }

  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);

  // Service path first: it needs no Cognito pool at all.
  if (match && isServiceToken(match[1].trim())) {
    req.serviceCaller = true;
    req.authMode = 'service';
    log.info({ path: req.path }, 'service token accepted (no user bearer)');
    return next();
  }

  if (!userPoolId) {
    log.error('COGNITO_USER_POOL_ID not configured');
    return res.status(500).json({ error: 'auth_config_error', reason: 'COGNITO_USER_POOL_ID not set' });
  }

  if (!clientId) {
    // Without an audience check any token from the pool would pass.
    log.error('COGNITO_CLIENT_ID not configured — refusing user tokens');
    return res.status(503).json({ error: 'auth_config_error', reason: 'COGNITO_CLIENT_ID not set' });
  }

  if (!match) {
    return res.status(401).json({ error: 'auth_failed', reason: 'missing Bearer token' });
  }

  const token = match[1].trim();
  const issuer = buildIssuer(region, userPoolId);
  const jwks = getJwks(issuer);

  const verifyOptions = {
    issuer,
    algorithms: ['RS256'],
  };
  verifyOptions.audience = clientId;

  jwtVerify(token, jwks, verifyOptions)
    .then(({ payload }) => {
      // Attach decoded claims for downstream handlers.
      req.cognitoClaims = payload;
      req.cognitoSub = payload.sub;
      next();
    })
    .catch((err) => {
      log.warn({ reason: err.message, path: req.path }, 'Cognito JWT verification failed');
      return res.status(401).json({ error: 'auth_failed', reason: err.message });
    });
}

module.exports = cognitoAuth;

// Expose for testing — allows resetting the JWKS cache between tests.
cognitoAuth._resetJwksCache = function () { _jwks = null; };
cognitoAuth.isServiceToken = isServiceToken;
