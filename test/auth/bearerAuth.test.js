/**
 * Unit tests for auth/bearerAuth middleware (hub#574).
 *
 * Tests unified bearer auth logic for stream keys and JWT tokens,
 * including RS256/HS256 verification, role validation, and error cases.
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

    it('should fall back to HS256 when JWT_SECRET is set and RS256 fails', async () => {
      process.env.JWT_SECRET = 'test-secret-key-123';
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
});
