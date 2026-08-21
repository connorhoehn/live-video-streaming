/**
 * Unit tests for auth/participantTokens (hub#908).
 *
 * Tests IVS Stages participant token generation and IVS Chat token generation,
 * including RS256 signing, verification, key rotation, and capability validation.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const jwt = require('jsonwebtoken');

describe('auth/participantTokens', () => {
  let participantTokens;
  let keys;
  let originalCache;

  beforeEach(() => {
    // Clear module cache to get fresh ephemeral keys for each test
    originalCache = {};
    ['../../src/auth/participantTokens', '../../src/auth/keys', '../../src/observability/cluster-metrics'].forEach((mod) => {
      const resolved = require.resolve(mod);
      originalCache[resolved] = require.cache[resolved];
      delete require.cache[resolved];
    });

    participantTokens = require('../../src/auth/participantTokens');
    keys = require('../../src/auth/keys');
  });

  afterEach(() => {
    // Restore module cache
    Object.keys(originalCache).forEach((resolved) => {
      if (originalCache[resolved]) {
        require.cache[resolved] = originalCache[resolved];
      } else {
        delete require.cache[resolved];
      }
    });
  });

  describe('sign() - stage participant tokens', () => {
    it('should generate valid RS256 token for publisher role', () => {
      const token = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
        ttlSeconds: 3600,
      });

      assert.ok(token);
      assert.strictEqual(typeof token, 'string');

      const decoded = jwt.decode(token, { complete: true });
      assert.strictEqual(decoded.header.alg, 'RS256');
      assert.strictEqual(decoded.header.kid, keys.activeKey().kid);
      assert.strictEqual(decoded.payload.arn, 'arn:aws:ivs:us-west-2:123:stage/abc');
      assert.strictEqual(decoded.payload.role, 'publisher');
      assert.ok(decoded.payload.exp);
    });

    it('should generate valid RS256 token for subscriber role', () => {
      const token = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/xyz',
        role: 'subscriber',
        ttlSeconds: 7200,
      });

      const decoded = jwt.decode(token, { complete: true });
      assert.strictEqual(decoded.payload.arn, 'arn:aws:ivs:us-west-2:123:stage/xyz');
      assert.strictEqual(decoded.payload.role, 'subscriber');
    });

    it('F4: should carry a trimmed, bounded displayName claim when provided', () => {
      const token = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
        displayName: '  Connor H  ',
        ttlSeconds: 3600,
      });
      const decoded = jwt.decode(token);
      assert.strictEqual(decoded.displayName, 'Connor H');

      const long = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
        displayName: 'x'.repeat(500),
        ttlSeconds: 3600,
      });
      assert.strictEqual(jwt.decode(long).displayName.length, 80);
    });

    it('F4: verify() round-trips the displayName claim (whitelist regression)', () => {
      const token = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
        userId: 'u-1',
        displayName: 'Hank Anderson',
        ttlSeconds: 3600,
      });
      const verified = participantTokens.verify(token);
      assert.strictEqual(verified.displayName, 'Hank Anderson');
      // And absent stays absent — no empty-string leakage.
      const plain = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
        ttlSeconds: 3600,
      });
      assert.ok(!('displayName' in participantTokens.verify(plain)));
    });

    it('F4: should omit displayName claim when absent or blank', () => {
      for (const displayName of [undefined, '', '   ', 42]) {
        const token = participantTokens.sign({
          arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
          role: 'publisher',
          displayName,
          ttlSeconds: 3600,
        });
        assert.ok(!('displayName' in jwt.decode(token)));
      }
    });

    it('should reject missing arn', () => {
      assert.throws(
        () => participantTokens.sign({ role: 'publisher' }),
        { message: 'arn required' }
      );
    });

    it('should reject invalid role', () => {
      assert.throws(
        () => participantTokens.sign({ arn: 'arn:aws:ivs:us-west-2:123:stage/abc', role: 'admin' }),
        { message: 'invalid role' }
      );
    });

    it('should use default ttl of 3600 seconds', () => {
      const before = Math.floor(Date.now() / 1000);
      const token = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
      });
      const after = Math.floor(Date.now() / 1000);

      const decoded = jwt.decode(token);
      assert.ok(decoded.exp >= before + 3600);
      assert.ok(decoded.exp <= after + 3600);
    });

    it('should respect custom ttlSeconds', () => {
      const before = Math.floor(Date.now() / 1000);
      const token = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
        ttlSeconds: 1800,
      });
      const after = Math.floor(Date.now() / 1000);

      const decoded = jwt.decode(token);
      assert.ok(decoded.exp >= before + 1800);
      assert.ok(decoded.exp <= after + 1800);
    });

    // ── Wave 5: userId + mid claims ────────────────────────────────────
    it('Wave 5 — userId is stamped as `sub` claim when provided', () => {
      const token = participantTokens.sign({
        arn: 'arn:test:wave5-sub',
        role: 'publisher',
        userId: 'cognito-sub-alice',
      });
      const decoded = jwt.decode(token);
      assert.strictEqual(decoded.sub, 'cognito-sub-alice');
    });

    it('Wave 5 — `mid` is deterministic per (arn, userId)', () => {
      const t1 = participantTokens.sign({ arn: 'arn:test:mid', role: 'publisher', userId: 'u-1' });
      const t2 = participantTokens.sign({ arn: 'arn:test:mid', role: 'subscriber', userId: 'u-1' });
      const t3 = participantTokens.sign({ arn: 'arn:test:mid', role: 'publisher', userId: 'u-2' });
      assert.strictEqual(jwt.decode(t1).mid, jwt.decode(t2).mid, 'same arn+userId → same mid (across role)');
      assert.notStrictEqual(jwt.decode(t1).mid, jwt.decode(t3).mid, 'different userId → different mid');
      // mid is a valid UUID v5 (the deriveMemberId contract)
      assert.match(jwt.decode(t1).mid, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    });

    it('Wave 5 — backward-compat: participantId claim aliased to mid when userId present', () => {
      const token = participantTokens.sign({
        arn: 'arn:test:legacy-alias',
        role: 'publisher',
        userId: 'u-x',
      });
      const decoded = jwt.decode(token);
      // participantId claim is preserved for legacy clients; equals the derived mid.
      assert.strictEqual(decoded.participantId, decoded.mid);
    });

    it('Wave 5 — caller-supplied participantId still wins when userId omitted', () => {
      const token = participantTokens.sign({
        arn: 'arn:test:legacy-pid',
        role: 'subscriber',
        participantId: 'legacy-tab-123',
      });
      const decoded = jwt.decode(token);
      assert.strictEqual(decoded.participantId, 'legacy-tab-123');
      assert.strictEqual(decoded.sub, undefined);
      assert.strictEqual(decoded.mid, undefined);
    });

    it('Wave 5 — verify() exposes mid alongside legacy fields', () => {
      const token = participantTokens.sign({
        arn: 'arn:test:verify',
        role: 'publisher',
        userId: 'verify-user',
      });
      const out = participantTokens.verify(token);
      assert.strictEqual(out.sub, 'verify-user');
      assert.ok(out.mid);
      assert.strictEqual(out.participantId, out.mid, 'legacy participantId = mid in alias window');
    });
  });

  describe('signChat() - IVS Chat tokens', () => {
    it('should generate valid chat token with default capabilities', () => {
      const token = participantTokens.signChat({
        arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
        userId: 'user-123',
      });

      const decoded = jwt.decode(token, { complete: true });
      assert.strictEqual(decoded.header.alg, 'RS256');
      assert.strictEqual(decoded.payload.arn, 'arn:aws:ivs:us-west-2:123:channel/abc');
      assert.strictEqual(decoded.payload.sub, 'user-123');
      assert.ok(Array.isArray(decoded.payload.capabilities));
      assert.ok(decoded.payload.capabilities.includes('VIEW_MESSAGES'));
    });

    it('should include requested capabilities plus VIEW_MESSAGES', () => {
      const token = participantTokens.signChat({
        arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
        userId: 'user-456',
        capabilities: ['SEND_MESSAGE', 'DELETE_MESSAGE'],
      });

      const decoded = jwt.decode(token);
      assert.ok(decoded.capabilities.includes('VIEW_MESSAGES'));
      assert.ok(decoded.capabilities.includes('SEND_MESSAGE'));
      assert.ok(decoded.capabilities.includes('DELETE_MESSAGE'));
      assert.strictEqual(decoded.capabilities.length, 3);
    });

    it('should filter out invalid capabilities', () => {
      const token = participantTokens.signChat({
        arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
        userId: 'user-789',
        capabilities: ['SEND_MESSAGE', 'INVALID_CAP', 'ALSO_INVALID'],
      });

      const decoded = jwt.decode(token);
      assert.ok(decoded.capabilities.includes('VIEW_MESSAGES'));
      assert.ok(decoded.capabilities.includes('SEND_MESSAGE'));
      assert.ok(!decoded.capabilities.includes('INVALID_CAP'));
      assert.ok(!decoded.capabilities.includes('ALSO_INVALID'));
    });

    it('should include attributes when provided', () => {
      const token = participantTokens.signChat({
        arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
        userId: 'user-999',
        attributes: { displayName: 'Test User', avatar: 'https://example.com/avatar.png' },
      });

      const decoded = jwt.decode(token);
      assert.deepStrictEqual(decoded.attributes, {
        displayName: 'Test User',
        avatar: 'https://example.com/avatar.png',
      });
    });

    it('should reject missing arn', () => {
      assert.throws(
        () => participantTokens.signChat({ userId: 'user-123' }),
        { message: 'arn required' }
      );
    });

    it('should reject missing userId', () => {
      assert.throws(
        () => participantTokens.signChat({ arn: 'arn:aws:ivs:us-west-2:123:channel/abc' }),
        { message: 'userId required' }
      );
    });

    it('should stringify non-string userId', () => {
      const token = participantTokens.signChat({
        arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
        userId: 12345,
      });

      const decoded = jwt.decode(token);
      assert.strictEqual(decoded.sub, '12345');
      assert.strictEqual(typeof decoded.sub, 'string');
    });

    it('should deduplicate capabilities', () => {
      const token = participantTokens.signChat({
        arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
        userId: 'user-dupe',
        capabilities: ['SEND_MESSAGE', 'SEND_MESSAGE', 'VIEW_MESSAGES'],
      });

      const decoded = jwt.decode(token);
      const sendCount = decoded.capabilities.filter((c) => c === 'SEND_MESSAGE').length;
      const viewCount = decoded.capabilities.filter((c) => c === 'VIEW_MESSAGES').length;
      assert.strictEqual(sendCount, 1);
      assert.strictEqual(viewCount, 1);
    });

    it('should use custom ttlSeconds', () => {
      const before = Math.floor(Date.now() / 1000);
      const token = participantTokens.signChat({
        arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
        userId: 'user-ttl',
        ttlSeconds: 600,
      });
      const after = Math.floor(Date.now() / 1000);

      const decoded = jwt.decode(token);
      assert.ok(decoded.exp >= before + 600);
      assert.ok(decoded.exp <= after + 600);
    });
  });

  describe('verify()', () => {
    it('should verify stage participant token signed by current key', () => {
      const token = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
      });

      const result = participantTokens.verify(token);
      assert.strictEqual(result.arn, 'arn:aws:ivs:us-west-2:123:stage/abc');
      assert.strictEqual(result.role, 'publisher');
      assert.strictEqual(result.kid, keys.activeKey().kid);
      assert.ok(result.exp);
    });

    it('should verify chat token signed by current key', () => {
      const token = participantTokens.signChat({
        arn: 'arn:aws:ivs:us-west-2:123:channel/abc',
        userId: 'user-verify',
        capabilities: ['SEND_MESSAGE'],
        attributes: { name: 'Test' },
      });

      const result = participantTokens.verify(token);
      assert.strictEqual(result.arn, 'arn:aws:ivs:us-west-2:123:channel/abc');
      assert.strictEqual(result.sub, 'user-verify');
      assert.ok(result.capabilities.includes('SEND_MESSAGE'));
      assert.deepStrictEqual(result.attributes, { name: 'Test' });
    });

    it('should reject token with wrong signature', () => {
      const otherPrivateKey = require('crypto').generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      }).privateKey;

      const token = jwt.sign(
        { arn: 'arn:aws:ivs:us-west-2:123:stage/abc', role: 'publisher' },
        otherPrivateKey,
        { algorithm: 'RS256', keyid: 'fake-kid', expiresIn: 3600 }
      );

      assert.throws(() => participantTokens.verify(token));
    });

    it('should reject malformed token', () => {
      assert.throws(() => participantTokens.verify('not.a.valid.jwt'));
    });

    it('should reject empty token', () => {
      assert.throws(() => participantTokens.verify(''));
    });

    it('should normalize empty capabilities array', () => {
      const token = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
      });

      const result = participantTokens.verify(token);
      assert.ok(Array.isArray(result.capabilities));
      assert.strictEqual(result.capabilities.length, 0);
    });

    it('should normalize missing attributes', () => {
      const token = participantTokens.sign({
        arn: 'arn:aws:ivs:us-west-2:123:stage/abc',
        role: 'publisher',
      });

      const result = participantTokens.verify(token);
      assert.deepStrictEqual(result.attributes, {});
    });
  });

  describe('hasCapability()', () => {
    it('should return true when capability exists', () => {
      const payload = { capabilities: ['SEND_MESSAGE', 'DELETE_MESSAGE'] };
      assert.strictEqual(participantTokens.hasCapability(payload, 'SEND_MESSAGE'), true);
    });

    it('should return false when capability does not exist', () => {
      const payload = { capabilities: ['SEND_MESSAGE'] };
      assert.strictEqual(participantTokens.hasCapability(payload, 'DELETE_MESSAGE'), false);
    });

    it('should return false when capabilities is not an array', () => {
      const payload = { capabilities: 'SEND_MESSAGE' };
      assert.strictEqual(participantTokens.hasCapability(payload, 'SEND_MESSAGE'), false);
    });

    it('should return false when capabilities is missing', () => {
      const payload = {};
      assert.strictEqual(participantTokens.hasCapability(payload, 'SEND_MESSAGE'), false);
    });

    it('should return false when payload is null', () => {
      assert.strictEqual(participantTokens.hasCapability(null, 'SEND_MESSAGE'), false);
    });
  });

  describe('hasChatCapability()', () => {
    it('should return true for VIEW_MESSAGES', () => {
      const payload = { capabilities: ['VIEW_MESSAGES'] };
      assert.strictEqual(participantTokens.hasChatCapability(payload), true);
    });

    it('should return true for SEND_MESSAGE', () => {
      const payload = { capabilities: ['SEND_MESSAGE'] };
      assert.strictEqual(participantTokens.hasChatCapability(payload), true);
    });

    it('should return true for DELETE_MESSAGE', () => {
      const payload = { capabilities: ['DELETE_MESSAGE'] };
      assert.strictEqual(participantTokens.hasChatCapability(payload), true);
    });

    it('should return true for DISCONNECT_USER', () => {
      const payload = { capabilities: ['DISCONNECT_USER'] };
      assert.strictEqual(participantTokens.hasChatCapability(payload), true);
    });

    it('should return false for non-chat capabilities', () => {
      const payload = { capabilities: ['SOME_OTHER_CAP'] };
      assert.strictEqual(participantTokens.hasChatCapability(payload), false);
    });

    it('should return false when capabilities is not an array', () => {
      const payload = { capabilities: 'SEND_MESSAGE' };
      assert.strictEqual(participantTokens.hasChatCapability(payload), false);
    });

    it('should return false when capabilities is missing', () => {
      const payload = {};
      assert.strictEqual(participantTokens.hasChatCapability(payload), false);
    });

    it('should return false when payload is null', () => {
      assert.strictEqual(participantTokens.hasChatCapability(null), false);
    });

    it('should return true when multiple capabilities include a chat one', () => {
      const payload = { capabilities: ['INVALID_CAP', 'SEND_MESSAGE', 'ANOTHER_INVALID'] };
      assert.strictEqual(participantTokens.hasChatCapability(payload), true);
    });
  });

  describe('CHAT_CAPABILITIES constant', () => {
    it('should expose expected chat capabilities', () => {
      assert.ok(participantTokens.CHAT_CAPABILITIES.has('SEND_MESSAGE'));
      assert.ok(participantTokens.CHAT_CAPABILITIES.has('DELETE_MESSAGE'));
      assert.ok(participantTokens.CHAT_CAPABILITIES.has('DISCONNECT_USER'));
      assert.ok(participantTokens.CHAT_CAPABILITIES.has('VIEW_MESSAGES'));
      assert.strictEqual(participantTokens.CHAT_CAPABILITIES.size, 4);
    });
  });
});
