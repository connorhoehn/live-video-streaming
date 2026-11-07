const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');

// Mock the keys module before requiring playbackAuth
const mockKeys = (() => {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const kid = crypto.createHash('sha256').update(publicKey).digest('hex').slice(0, 16);

  return {
    activeKey: { privateKey, publicKey, kid },
    allPublicKeys: [{ publicKey, kid }],
    load: function () {
      return this;
    },
  };
})();

// Inject mock into require cache before loading playbackAuth
require.cache[require.resolve('../src/auth/keys')] = {
  exports: mockKeys,
};

const playbackAuth = require('../src/auth/playbackAuth');
const { generatePlaybackToken, verifyPlaybackToken } = playbackAuth;

function makeMockChannelStore(channels = {}) {
  return {
    get: async (arn) => channels[arn] || null,
  };
}

// A `token` is sent the way players send it now — Authorization: Bearer.
// (?token= on HLS/WHEP is off by default since 2026-11-07; the query path is
// covered in test/auth/query-token-playback.test.js.)
function makeMockRequest(arn, { token, ...query } = {}) {
  return {
    params: { arn: encodeURIComponent(arn) },
    query,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  };
}

function makeMockResponse() {
  const res = {
    _status: null,
    _json: null,
    status: function (code) {
      this._status = code;
      return this;
    },
    json: function (data) {
      this._json = data;
      return this;
    },
  };
  return res;
}

describe('🧪 Playback Auth Tests', () => {
  it('generatePlaybackToken creates valid JWT with required claims', () => {
    const arn = 'arn:test:channel:123';
    const token = generatePlaybackToken(arn);

    assert.ok(token);
    assert.strictEqual(typeof token, 'string');

    const decoded = jwt.decode(token, { complete: true });
    assert.strictEqual(decoded.payload.channelArn, arn);
    assert.ok(decoded.payload.exp);
    assert.ok(decoded.payload.iat);
    assert.strictEqual(decoded.header.alg, 'RS256');
    assert.strictEqual(decoded.header.kid, mockKeys.activeKey.kid);
  });

  it('generatePlaybackToken defaults to 5 minute TTL (hub#1031)', () => {
    const arn = 'arn:test:channel:default-ttl';
    const token = generatePlaybackToken(arn);

    const decoded = jwt.decode(token);
    const expectedExp = Math.floor(Date.now() / 1000) + 300; // 5 minutes
    assert.ok(Math.abs(decoded.exp - expectedExp) <= 1); // Allow 1s drift
  });

  it('generatePlaybackToken respects ttlSeconds option', () => {
    const arn = 'arn:test:channel:ttl';
    const ttlSeconds = 600;
    const token = generatePlaybackToken(arn, { ttlSeconds });

    const decoded = jwt.decode(token);
    const expectedExp = Math.floor(Date.now() / 1000) + ttlSeconds;
    assert.ok(Math.abs(decoded.exp - expectedExp) <= 1); // Allow 1s drift
  });

  it('generatePlaybackToken includes audience and issuer claims (hub#1031)', () => {
    const arn = 'arn:test:channel:aud-iss';
    const token = generatePlaybackToken(arn);

    const decoded = jwt.decode(token);
    assert.strictEqual(decoded.aud, 'playback');
    assert.strictEqual(decoded.iss, 'live-video-streaming');
  });

  it('generatePlaybackToken includes viewerSession when provided', () => {
    const arn = 'arn:test:channel:session';
    const viewerSession = 'session_abc123';
    const token = generatePlaybackToken(arn, { viewerSession });

    const decoded = jwt.decode(token);
    assert.strictEqual(decoded.viewerSession, viewerSession);
  });

  it('verifyPlaybackToken validates signature', () => {
    const arn = 'arn:test:channel:verify';
    const token = generatePlaybackToken(arn);

    const decoded = verifyPlaybackToken(token);
    assert.ok(decoded);
    assert.strictEqual(decoded.channelArn, arn);
  });

  it('verifyPlaybackToken returns null for expired token', () => {
    const arn = 'arn:test:channel:expired';
    const payload = {
      channelArn: arn,
      exp: Math.floor(Date.now() / 1000) - 3600, // Expired 1 hour ago
      iat: Math.floor(Date.now() / 1000) - 7200,
    };

    const token = jwt.sign(payload, mockKeys.activeKey.privateKey, {
      algorithm: 'RS256',
      keyid: mockKeys.activeKey.kid,
    });

    const decoded = verifyPlaybackToken(token);
    assert.strictEqual(decoded, null);
  });

  it('verifyPlaybackToken returns null for tampered token', () => {
    const arn = 'arn:test:channel:tampered';
    const token = generatePlaybackToken(arn);

    // Tamper with the token by changing one character
    const tamperedToken = token.slice(0, -5) + 'AAAAA';

    const decoded = verifyPlaybackToken(tamperedToken);
    assert.strictEqual(decoded, null);
  });

  it('verifyPlaybackToken returns null for token with invalid signature', () => {
    const { privateKey } = crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    const payload = {
      channelArn: 'arn:test:channel:wrong-key',
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
    };

    const token = jwt.sign(payload, privateKey, { algorithm: 'RS256' });

    const decoded = verifyPlaybackToken(token);
    assert.strictEqual(decoded, null);
  });

  it('verifyPlaybackToken rejects tokens with wrong audience (hub#1031)', () => {
    const arn = 'arn:test:channel:wrong-aud';
    const payload = {
      channelArn: arn,
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      aud: 'admin', // Wrong audience
      iss: 'live-video-streaming',
    };

    const token = jwt.sign(payload, mockKeys.activeKey.privateKey, {
      algorithm: 'RS256',
      keyid: mockKeys.activeKey.kid,
    });

    const decoded = verifyPlaybackToken(token);
    assert.strictEqual(decoded, null);
  });

  it('verifyPlaybackToken rejects tokens with wrong issuer (hub#1031)', () => {
    const arn = 'arn:test:channel:wrong-iss';
    const payload = {
      channelArn: arn,
      exp: Math.floor(Date.now() / 1000) + 3600,
      iat: Math.floor(Date.now() / 1000),
      aud: 'playback',
      iss: 'evil-service', // Wrong issuer
    };

    const token = jwt.sign(payload, mockKeys.activeKey.privateKey, {
      algorithm: 'RS256',
      keyid: mockKeys.activeKey.kid,
    });

    const decoded = verifyPlaybackToken(token);
    assert.strictEqual(decoded, null);
  });

  it('middleware allows requests for public channels', async () => {
    const arn = 'arn:test:channel:public';
    const channelStore = makeMockChannelStore({
      [arn]: { arn, type: 'PUBLIC' },
    });

    const middleware = playbackAuth({ channelStore });
    const req = makeMockRequest(arn);
    const res = makeMockResponse();
    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };

    await middleware(req, res, next);

    assert.strictEqual(nextCalled, true);
    assert.strictEqual(res._status, null);
  });

  it('middleware allows requests for channels without authorized flag', async () => {
    const arn = 'arn:test:channel:no-auth';
    const channelStore = makeMockChannelStore({
      [arn]: { arn },
    });

    const middleware = playbackAuth({ channelStore });
    const req = makeMockRequest(arn);
    const res = makeMockResponse();
    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };

    await middleware(req, res, next);

    assert.strictEqual(nextCalled, true);
    assert.strictEqual(res._status, null);
  });

  it('middleware allows requests for nonexistent channels (404 handled by handler)', async () => {
    const arn = 'arn:test:channel:nonexistent';
    const channelStore = makeMockChannelStore({});

    const middleware = playbackAuth({ channelStore });
    const req = makeMockRequest(arn);
    const res = makeMockResponse();
    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };

    await middleware(req, res, next);

    assert.strictEqual(nextCalled, true);
    assert.strictEqual(res._status, null);
  });

  it('middleware blocks requests for private channels without token', async () => {
    const arn = 'arn:test:channel:private';
    const channelStore = makeMockChannelStore({
      [arn]: { arn, type: 'PRIVATE' },
    });

    const middleware = playbackAuth({ channelStore });
    const req = makeMockRequest(arn);
    const res = makeMockResponse();
    const next = () => {
      throw new Error('next() should not be called');
    };

    await middleware(req, res, next);

    assert.strictEqual(res._status, 403);
    assert.strictEqual(res._json.code, 'TOKEN_MISSING');
  });

  it('middleware blocks requests for authorized=true channels without token', async () => {
    const arn = 'arn:test:channel:authorized';
    const channelStore = makeMockChannelStore({
      [arn]: { arn, authorized: true },
    });

    const middleware = playbackAuth({ channelStore });
    const req = makeMockRequest(arn);
    const res = makeMockResponse();
    const next = () => {
      throw new Error('next() should not be called');
    };

    await middleware(req, res, next);

    assert.strictEqual(res._status, 403);
    assert.strictEqual(res._json.code, 'TOKEN_MISSING');
  });

  it('middleware blocks requests with invalid token', async () => {
    const arn = 'arn:test:channel:invalid-token';
    const channelStore = makeMockChannelStore({
      [arn]: { arn, authorized: true },
    });

    const middleware = playbackAuth({ channelStore });
    const req = makeMockRequest(arn, { token: 'invalid-token' });
    const res = makeMockResponse();
    const next = () => {
      throw new Error('next() should not be called');
    };

    await middleware(req, res, next);

    assert.strictEqual(res._status, 403);
    assert.strictEqual(res._json.code, 'TOKEN_INVALID');
  });

  it('middleware blocks requests with ARN mismatch', async () => {
    const arn = 'arn:test:channel:mismatch';
    const otherArn = 'arn:test:channel:other';
    const channelStore = makeMockChannelStore({
      [arn]: { arn, authorized: true },
    });

    const token = generatePlaybackToken(otherArn);

    const middleware = playbackAuth({ channelStore });
    const req = makeMockRequest(arn, { token });
    const res = makeMockResponse();
    const next = () => {
      throw new Error('next() should not be called');
    };

    await middleware(req, res, next);

    assert.strictEqual(res._status, 403);
    assert.strictEqual(res._json.code, 'TOKEN_ARN_MISMATCH');
  });

  it('middleware attaches decoded payload to req.playbackToken', async () => {
    const arn = 'arn:test:channel:attach';
    const viewerSession = 'viewer_xyz';
    const channelStore = makeMockChannelStore({
      [arn]: { arn, authorized: true },
    });

    const token = generatePlaybackToken(arn, { viewerSession });

    const middleware = playbackAuth({ channelStore });
    const req = makeMockRequest(arn, { token });
    const res = makeMockResponse();
    let nextCalled = false;
    const next = () => {
      nextCalled = true;
    };

    await middleware(req, res, next);

    assert.strictEqual(nextCalled, true);
    assert.ok(req.playbackToken);
    assert.strictEqual(req.playbackToken.channelArn, arn);
    assert.strictEqual(req.playbackToken.viewerSession, viewerSession);
  });

  it('middleware handles exceptions gracefully', async () => {
    const arn = 'arn:test:channel:error';
    const channelStore = {
      get: async () => {
        throw new Error('Redis connection failed');
      },
    };

    const middleware = playbackAuth({ channelStore });
    const req = makeMockRequest(arn);
    const res = makeMockResponse();
    const next = () => {
      throw new Error('next() should not be called');
    };

    await middleware(req, res, next);

    assert.strictEqual(res._status, 500);
    assert.ok(res._json.error);
  });
});

console.log('🧪 Playback Auth Tests\n');
