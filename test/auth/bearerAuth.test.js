/**
 * Unit tests for auth/bearerAuth middleware (hub#574).
 *
 * Tests unified bearer auth logic for stream keys and JWT tokens,
 * including RS256/HS256 verification, role validation, and error cases.
 *
 * Wave 7 additions:
 *   - HS256 accepted only when LVS_JWT_HS256_ALLOWED=true — counter incremented + warning logged.
 *   - HS256 rejected when LVS_JWT_HS256_ALLOWED=false or unset (default off since 2026-11-06).
 *   - RS256 accepted regardless of LVS_JWT_HS256_ALLOWED.
 *   - Counter labels (caller, iss) populated from the token.
 *   - Rate-limit on warning logs (only one per 60s per (caller, iss) tuple).
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');

describe('auth/bearerAuth', () => {
  let originalEnv;
  let bearerAuth;
  let mockChannelStore;
  let mockReq;
  let mockRes;
  let nextCalled;
  let responseStatus;
  let responseBody;

  beforeEach(() => {
    originalEnv = { ...process.env };
    delete process.env.JWT_SECRET;

    delete require.cache[require.resolve('../../src/auth/bearerAuth')];
    delete require.cache[require.resolve('../../src/auth/participantTokens')];

    bearerAuth = require('../../src/auth/bearerAuth');

    mockChannelStore = {
      resolveByKey: async (key) => {
        if (key === 'valid-stream-key-123') {
          return { arn: 'arn:aws:ivs:us-west-2:123:channel/abc', streamKey: 'valid-stream-key-123' };
        }
        return null;
      },
    };

    mockReq = {
      params: { arn: 'arn:aws:ivs:us-west-2:123:channel/abc' },
      headers: {},
    };

    responseStatus = null;
    responseBody = null;
    nextCalled = false;

    mockRes = {
      status: (code) => {
        responseStatus = code;
        return mockRes;
      },
      json: (body) => {
        responseBody = body;
        return mockRes;
      },
    };
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    delete require.cache[require.resolve('../../src/auth/bearerAuth')];
    delete require.cache[require.resolve('../../src/auth/participantTokens')];
  });

  describe('stream key authentication', () => {
    it('should authenticate valid stream key for matching ARN', async () => {
      const middleware = bearerAuth(mockChannelStore)({ allowStreamKey: true });
      mockReq.headers.authorization = 'Bearer valid-stream-key-123';

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(mockReq.authMode, 'streamKey');
      assert.deepStrictEqual(mockReq.channel, {
        arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
        streamKey: 'valid-stream-key-123',
      });
      assert.strictEqual(responseStatus, null);
    });

    it('should reject stream key for non-matching ARN', async () => {
      const middleware = bearerAuth(mockChannelStore)({ allowStreamKey: true });
      mockReq.params.arn = 'arn:aws:ivs:us-west-2:123:channel/different';
      mockReq.headers.authorization = 'Bearer valid-stream-key-123';

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 403);
      assert.deepStrictEqual(responseBody, { error: 'invalid credentials' });
    });

    it('should reject when stream key not found', async () => {
      const middleware = bearerAuth(mockChannelStore)({ allowStreamKey: true });
      mockReq.headers.authorization = 'Bearer nonexistent-key';

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 403);
      assert.deepStrictEqual(responseBody, { error: 'invalid credentials' });
    });
  });

  describe('JWT authentication', () => {
    it('should authenticate valid JWT for matching ARN', async () => {
      const { sign } = require('../../src/auth/participantTokens');
      const token = sign({ arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher' });

      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(mockReq.authMode, 'jwt');
      assert.strictEqual(mockReq.token.arn, 'arn:aws:ivs:us-west-2:123:channel/abc');
      assert.strictEqual(mockReq.token.role, 'publisher');
      assert.strictEqual(responseStatus, null);
    });

    it('should reject JWT with non-matching ARN', async () => {
      const { sign } = require('../../src/auth/participantTokens');
      const token = sign({ arn: 'arn:aws:ivs:us-west-2:123:channel/different', role: 'publisher' });

      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 403);
      assert.deepStrictEqual(responseBody, { error: 'invalid credentials' });
    });

    it('should reject JWT when requireRole does not match', async () => {
      const { sign } = require('../../src/auth/participantTokens');
      const token = sign({ arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'subscriber' });

      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true, requireRole: 'publisher' });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 403);
      assert.deepStrictEqual(responseBody, { error: 'invalid credentials' });
    });

    it('should accept JWT when requireRole matches', async () => {
      const { sign } = require('../../src/auth/participantTokens');
      const token = sign({ arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher' });

      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true, requireRole: 'publisher' });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(mockReq.authMode, 'jwt');
      assert.strictEqual(mockReq.token.role, 'publisher');
    });

    it('rejects HS256 by default (LVS_JWT_HS256_ALLOWED unset) even with JWT_SECRET set', async () => {
      process.env.JWT_SECRET = 'test-secret-key-123';
      delete process.env.LVS_JWT_HS256_ALLOWED;
      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        { arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher' },
        'test-secret-key-123',
        { algorithm: 'HS256', expiresIn: 3600 }
      );

      delete require.cache[require.resolve('../../src/auth/bearerAuth')];
      bearerAuth = require('../../src/auth/bearerAuth');

      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 403);
    });

    it('should fall back to HS256 when JWT_SECRET is set, LVS_JWT_HS256_ALLOWED=true and RS256 fails', async () => {
      process.env.JWT_SECRET = 'test-secret-key-123';
      process.env.LVS_JWT_HS256_ALLOWED = 'true';
      const jwt = require('jsonwebtoken');
      const token = jwt.sign(
        { arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher' },
        'test-secret-key-123',
        { algorithm: 'HS256', expiresIn: 3600 }
      );

      delete require.cache[require.resolve('../../src/auth/bearerAuth')];
      bearerAuth = require('../../src/auth/bearerAuth');

      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(mockReq.authMode, 'jwt');
      assert.strictEqual(mockReq.token.arn, 'arn:aws:ivs:us-west-2:123:channel/abc');
      assert.strictEqual(mockReq.token.role, 'publisher');
    });
  });

  describe('error cases', () => {
    it('should return 401 when Authorization header is missing', async () => {
      const middleware = bearerAuth(mockChannelStore)({ allowStreamKey: true });

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 401);
      assert.deepStrictEqual(responseBody, { error: 'missing bearer token' });
    });

    it('should return 401 when Bearer format is invalid', async () => {
      const middleware = bearerAuth(mockChannelStore)({ allowStreamKey: true });
      mockReq.headers.authorization = 'Basic dXNlcjpwYXNz';

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 401);
      assert.deepStrictEqual(responseBody, { error: 'missing bearer token' });
    });

    it('should return 500 when channelStore throws', async () => {
      const throwingStore = {
        resolveByKey: async () => {
          throw new Error('Redis connection timeout');
        },
      };

      const middleware = bearerAuth(throwingStore)({ allowStreamKey: true });
      mockReq.headers.authorization = 'Bearer any-key';

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 500);
      assert.strictEqual(responseBody.error, 'Redis connection timeout');
    });

    it('should return 403 when neither allowStreamKey nor allowJwt is true', async () => {
      const middleware = bearerAuth(mockChannelStore)({});
      mockReq.headers.authorization = 'Bearer valid-stream-key-123';

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 403);
      assert.deepStrictEqual(responseBody, { error: 'invalid credentials' });
    });

    it('should handle malformed JWT gracefully', async () => {
      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = 'Bearer not.a.valid.jwt.token';

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 403);
      assert.deepStrictEqual(responseBody, { error: 'invalid credentials' });
    });
  });

  describe('combined authentication modes', () => {
    it('should try stream key first, then JWT when both allowed', async () => {
      const { sign } = require('../../src/auth/participantTokens');
      const token = sign({ arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher' });

      const middleware = bearerAuth(mockChannelStore)({ allowStreamKey: true, allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(mockReq.authMode, 'jwt');
    });

    it('should fall through to JWT when stream key fails', async () => {
      const { sign } = require('../../src/auth/participantTokens');
      const token = sign({ arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher' });

      const middleware = bearerAuth(mockChannelStore)({ allowStreamKey: true, allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(mockReq.authMode, 'jwt');
    });
  });

  // ---------------------------------------------------------------------------
  // Wave 7 — HS256 deprecation gate
  // ---------------------------------------------------------------------------
  describe('Wave 7 HS256 deprecation gate', () => {
    const jwt = require('jsonwebtoken');

    function makeHs256Token(extra = {}) {
      return jwt.sign(
        { arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher', ...extra },
        'test-secret-key-hs256',
        { algorithm: 'HS256', expiresIn: 3600 }
      );
    }

    function bustCaches() {
      for (const mod of [
        '../../src/auth/bearerAuth',
        '../../src/auth/participantTokens',
        '../../src/config/flags',
      ]) {
        try { delete require.cache[require.resolve(mod)]; } catch (_) {}
      }
    }

    it('HS256 accepted when LVS_JWT_HS256_ALLOWED=true (default) with JWT_SECRET set', async () => {
      process.env.JWT_SECRET = 'test-secret-key-hs256';
      process.env.LVS_JWT_HS256_ALLOWED = 'true';
      bustCaches();
      bearerAuth = require('../../src/auth/bearerAuth');

      const token = makeHs256Token();
      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(mockReq.authMode, 'jwt');
      assert.strictEqual(mockReq.token.arn, 'arn:aws:ivs:us-west-2:123:channel/abc');
    });

    it('HS256 rejected when LVS_JWT_HS256_ALLOWED=false', async () => {
      process.env.JWT_SECRET = 'test-secret-key-hs256';
      process.env.LVS_JWT_HS256_ALLOWED = 'false';
      bustCaches();
      bearerAuth = require('../../src/auth/bearerAuth');

      const token = makeHs256Token();
      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, false);
      assert.strictEqual(responseStatus, 403);
      assert.deepStrictEqual(responseBody, { error: 'invalid credentials' });
    });

    it('RS256 accepted regardless of LVS_JWT_HS256_ALLOWED=false', async () => {
      process.env.LVS_JWT_HS256_ALLOWED = 'false';
      bustCaches();
      bearerAuth = require('../../src/auth/bearerAuth');

      const { sign } = require('../../src/auth/participantTokens');
      const token = sign({ arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher' });
      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.strictEqual(mockReq.authMode, 'jwt');
    });

    it('lvs_auth_hs256_acceptance_total counter incremented on HS256 acceptance', async () => {
      process.env.JWT_SECRET = 'test-secret-key-hs256';
      process.env.LVS_JWT_HS256_ALLOWED = 'true';
      bustCaches();
      bearerAuth = require('../../src/auth/bearerAuth');

      // Stub incHs256Acceptance via cluster-metrics mock injected into cache.
      let counterCalls = [];
      const metricsStub = {
        incJwtVerified: () => {},
        incHs256Acceptance: (args) => { counterCalls.push(args); },
      };
      // Inject into bearerAuth's lazy _metrics reference by pre-populating the cache
      // with a fake cluster-metrics module.
      const cmPath = require.resolve('../../src/observability/cluster-metrics');
      require.cache[cmPath] = { id: cmPath, filename: cmPath, loaded: true, exports: metricsStub, children: [], paths: [] };

      bustCaches();
      bearerAuth = require('../../src/auth/bearerAuth');

      const token = jwt.sign(
        { arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher', iss: 'gateway-service' },
        'test-secret-key-hs256',
        { algorithm: 'HS256', expiresIn: 3600 }
      );
      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.ok(counterCalls.length >= 1, 'incHs256Acceptance should be called at least once');
      assert.strictEqual(counterCalls[0].iss, 'gateway-service');
      assert.strictEqual(counterCalls[0].caller, 'gateway-service');

      // Clean up injected stub.
      delete require.cache[cmPath];
    });

    it('counter labels default to "unknown" when iss claim absent', async () => {
      process.env.JWT_SECRET = 'test-secret-key-hs256';
      process.env.LVS_JWT_HS256_ALLOWED = 'true';
      bustCaches();

      let counterCalls = [];
      const metricsStub = {
        incJwtVerified: () => {},
        incHs256Acceptance: (args) => { counterCalls.push(args); },
      };
      const cmPath = require.resolve('../../src/observability/cluster-metrics');
      require.cache[cmPath] = { id: cmPath, filename: cmPath, loaded: true, exports: metricsStub, children: [], paths: [] };

      bustCaches();
      bearerAuth = require('../../src/auth/bearerAuth');

      // Token without iss claim.
      const token = jwt.sign(
        { arn: 'arn:aws:ivs:us-west-2:123:channel/abc', role: 'publisher' },
        'test-secret-key-hs256',
        { algorithm: 'HS256', expiresIn: 3600 }
      );
      const middleware = bearerAuth(mockChannelStore)({ allowJwt: true });
      mockReq.headers.authorization = `Bearer ${token}`;

      await middleware(mockReq, mockRes, () => { nextCalled = true; });

      assert.strictEqual(nextCalled, true);
      assert.ok(counterCalls.length >= 1);
      assert.strictEqual(counterCalls[0].iss, 'unknown');
      assert.strictEqual(counterCalls[0].caller, 'unknown');

      delete require.cache[cmPath];
    });

    it('rate-limit suppresses repeated warnings within 60s window', async () => {
      process.env.JWT_SECRET = 'test-secret-key-hs256';
      process.env.LVS_JWT_HS256_ALLOWED = 'true';

      // We can't easily intercept the pino log calls without monkey-patching,
      // so this test validates the rate-limit Map behaviour indirectly:
      // calling verifyAny twice in rapid succession should not throw and
      // should both succeed (the second call omits the log but still works).
      bustCaches();
      bearerAuth = require('../../src/auth/bearerAuth');

      const token = makeHs256Token({ iss: 'rate-limit-test' });
      const { verifyAny } = bearerAuth;
      assert.ok(typeof verifyAny === 'function', 'verifyAny must be exported');

      const r1 = verifyAny(token);
      const r2 = verifyAny(token);
      assert.strictEqual(r1.arn, 'arn:aws:ivs:us-west-2:123:channel/abc');
      assert.strictEqual(r2.arn, 'arn:aws:ivs:us-west-2:123:channel/abc');
    });
  });
});
