'use strict';
/**
 * Cognito JWT auth middleware — validates RS256 Bearer tokens issued by an
 * Amazon Cognito User Pool. Used on /api/sessions so gateway→LVS calls carry
 * a verifiable identity without passing raw credentials.
 *
 * Env config:
 *   COGNITO_USER_POOL_ID   required  — e.g. us-east-1_XXXXXXXXX
 *   COGNITO_REGION         optional  — default us-east-1
 *   COGNITO_CLIENT_ID      optional  — when set, `aud` claim is validated
 *
 * Dev bypass:
 *   LVS_AUTH_BYPASS=true + NODE_ENV != production
 *   Logs a WARN on every bypassed request. Never active in production.
 *
 * On failure: 401 { error: 'auth_failed', reason: '...' }
 */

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

// ── Middleware factory (called once at mount time) ─────────────────────────

function cognitoAuth(req, res, next) {
  const region = process.env.COGNITO_REGION || 'us-east-1';
  const userPoolId = process.env.COGNITO_USER_POOL_ID;
  const clientId = process.env.COGNITO_CLIENT_ID || null;
  const bypass = process.env.LVS_AUTH_BYPASS === 'true' && process.env.NODE_ENV !== 'production';

  // Dev bypass path — never active in production.
  if (bypass) {
    log.warn({ path: req.path }, 'LVS_AUTH_BYPASS active — skipping Cognito JWT validation');
    return next();
  }

  if (!userPoolId) {
    log.error('COGNITO_USER_POOL_ID not configured');
    return res.status(500).json({ error: 'auth_config_error', reason: 'COGNITO_USER_POOL_ID not set' });
  }

  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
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
  if (clientId) {
    verifyOptions.audience = clientId;
  }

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
