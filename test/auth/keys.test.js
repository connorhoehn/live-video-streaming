/**
 * Unit tests for auth/keys (hub#912).
 *
 * Tests RS256 keypair loading from disk, ephemeral generation fallback,
 * key rotation, and kid generation.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const os = require('os');

describe('auth/keys', () => {
  let keys;
  let originalEnv;
  let tempDir;
  let originalCache;

  beforeEach(() => {
    originalEnv = { ...process.env };
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'keys-test-'));
    process.env.JWT_KEY_DIR = tempDir;

    // Clear module cache to force fresh load
    originalCache = {};
    ['../../src/auth/keys'].forEach((mod) => {
      const resolved = require.resolve(mod);
      originalCache[resolved] = require.cache[resolved];
      delete require.cache[resolved];
    });
  });

  afterEach(() => {
    process.env = { ...originalEnv };

    // Clean up temp directory
    if (tempDir && fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }

    // Restore module cache
    Object.keys(originalCache).forEach((resolved) => {
      if (originalCache[resolved]) {
        require.cache[resolved] = originalCache[resolved];
      } else {
        delete require.cache[resolved];
      }
    });
  });

  describe('ephemeral keypair generation', () => {
    it('should generate ephemeral keypair when key directory missing', () => {
      process.env.JWT_KEY_DIR = '/nonexistent/path';
      delete require.cache[require.resolve('../../src/auth/keys')];
      keys = require('../../src/auth/keys');

      const active = keys.activeKey();
      assert.ok(active.privateKey);
      assert.ok(active.publicKey);
      assert.ok(active.kid);
      assert.strictEqual(typeof active.kid, 'string');
      assert.strictEqual(active.kid.length, 16); // SHA-256 first 16 chars
    });

    it('should generate ephemeral keypair when key directory empty', () => {
      // tempDir exists but is empty
      keys = require('../../src/auth/keys');

      const active = keys.activeKey();
      assert.ok(active.privateKey);
      assert.ok(active.publicKey);
      assert.ok(active.kid);
    });

    it('should cache ephemeral keypair across calls', () => {
      process.env.JWT_KEY_DIR = '/nonexistent/path';
      delete require.cache[require.resolve('../../src/auth/keys')];
      keys = require('../../src/auth/keys');

      const first = keys.activeKey();
      const second = keys.activeKey();

      assert.strictEqual(first.kid, second.kid);
      assert.strictEqual(first.privateKey, second.privateKey);
      assert.strictEqual(first.publicKey, second.publicKey);
    });

    it('should return single key in allPublicKeys for ephemeral', () => {
      process.env.JWT_KEY_DIR = '/nonexistent/path';
      delete require.cache[require.resolve('../../src/auth/keys')];
      keys = require('../../src/auth/keys');

      const all = keys.allPublicKeys();
      assert.ok(Array.isArray(all));
      assert.strictEqual(all.length, 1);
      assert.strictEqual(all[0].kid, keys.activeKey().kid);
      assert.strictEqual(all[0].publicKey, keys.activeKey().publicKey);
    });
  });

  describe('disk-backed keypair loading', () => {
    it('should load fixed keypair from private.pem + public.pem', () => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      fs.writeFileSync(path.join(tempDir, 'private.pem'), privateKey);
      fs.writeFileSync(path.join(tempDir, 'public.pem'), publicKey);

      keys = require('../../src/auth/keys');

      const active = keys.activeKey();
      assert.strictEqual(active.privateKey, privateKey);
      assert.strictEqual(active.publicKey, publicKey);
      assert.ok(active.kid);
    });

    it('should cache disk-loaded keypair across calls', () => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      fs.writeFileSync(path.join(tempDir, 'private.pem'), privateKey);
      fs.writeFileSync(path.join(tempDir, 'public.pem'), publicKey);

      keys = require('../../src/auth/keys');

      const first = keys.activeKey();
      const second = keys.activeKey();

      assert.strictEqual(first.kid, second.kid);
      assert.strictEqual(first.privateKey, second.privateKey);
    });

    it('should include only active key when no rotation keys', () => {
      const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      fs.writeFileSync(path.join(tempDir, 'private.pem'), privateKey);
      fs.writeFileSync(path.join(tempDir, 'public.pem'), publicKey);

      keys = require('../../src/auth/keys');

      const all = keys.allPublicKeys();
      assert.strictEqual(all.length, 1);
      assert.strictEqual(all[0].kid, keys.activeKey().kid);
    });
  });

  describe('key rotation', () => {
    it('should include rotation keys from private-*.pem files', () => {
      // Active keypair
      const { privateKey: activePriv, publicKey: activePub } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      // Rotation key
      const { privateKey: rotPriv } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      fs.writeFileSync(path.join(tempDir, 'private.pem'), activePriv);
      fs.writeFileSync(path.join(tempDir, 'public.pem'), activePub);
      fs.writeFileSync(path.join(tempDir, 'private-old.pem'), rotPriv);

      keys = require('../../src/auth/keys');

      const all = keys.allPublicKeys();
      assert.strictEqual(all.length, 2);

      const activeKid = keys.activeKey().kid;
      assert.ok(all.find((k) => k.kid === activeKid));
      assert.ok(all.find((k) => k.kid !== activeKid)); // rotation key
    });

    it('should use newest rotation key as active when no fixed pair', () => {
      // Only rotation keys, no private.pem + public.pem
      const { privateKey: rotPriv1 } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      fs.writeFileSync(path.join(tempDir, 'private-2024.pem'), rotPriv1);

      keys = require('../../src/auth/keys');

      const active = keys.activeKey();
      assert.ok(active.privateKey);
      assert.ok(active.publicKey);
      assert.ok(active.kid);

      // Derived public key should match
      const derivedPub = crypto.createPublicKey(rotPriv1).export({ type: 'spki', format: 'pem' });
      assert.strictEqual(active.publicKey, derivedPub);
    });

    it('should deduplicate rotation keys with same kid', () => {
      // Same key written twice with different filenames
      const { privateKey: priv, publicKey: pub } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      fs.writeFileSync(path.join(tempDir, 'private.pem'), priv);
      fs.writeFileSync(path.join(tempDir, 'public.pem'), pub);
      fs.writeFileSync(path.join(tempDir, 'private-duplicate.pem'), priv);

      keys = require('../../src/auth/keys');

      const all = keys.allPublicKeys();
      assert.strictEqual(all.length, 1); // deduplicated
    });

    it('should handle multiple independent rotation keys', () => {
      // Active keypair
      const { privateKey: activePriv, publicKey: activePub } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      // Two rotation keys
      const { privateKey: rot1 } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const { privateKey: rot2 } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      fs.writeFileSync(path.join(tempDir, 'private.pem'), activePriv);
      fs.writeFileSync(path.join(tempDir, 'public.pem'), activePub);
      fs.writeFileSync(path.join(tempDir, 'private-2024.pem'), rot1);
      fs.writeFileSync(path.join(tempDir, 'private-2025.pem'), rot2);

      keys = require('../../src/auth/keys');

      const all = keys.allPublicKeys();
      assert.strictEqual(all.length, 3); // active + 2 rotation

      const kids = all.map((k) => k.kid);
      assert.strictEqual(new Set(kids).size, 3); // all unique
    });
  });

  describe('kidFor()', () => {
    it('should generate consistent kid for same public key', () => {
      keys = require('../../src/auth/keys');

      const { publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      const kid1 = keys.kidFor(publicKey);
      const kid2 = keys.kidFor(publicKey);

      assert.strictEqual(kid1, kid2);
      assert.strictEqual(typeof kid1, 'string');
      assert.strictEqual(kid1.length, 16);
    });

    it('should generate different kids for different public keys', () => {
      keys = require('../../src/auth/keys');

      const { publicKey: pub1 } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });
      const { publicKey: pub2 } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      const kid1 = keys.kidFor(pub1);
      const kid2 = keys.kidFor(pub2);

      assert.notStrictEqual(kid1, kid2);
    });

    it('should use SHA-256 hash prefix', () => {
      keys = require('../../src/auth/keys');

      const { publicKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      });

      const kid = keys.kidFor(publicKey);
      const fullHash = crypto.createHash('sha256').update(publicKey).digest('hex');

      assert.strictEqual(kid, fullHash.slice(0, 16));
    });
  });

  describe('activeKey()', () => {
    it('should return object with privateKey, publicKey, and kid', () => {
      keys = require('../../src/auth/keys');

      const active = keys.activeKey();

      assert.ok(active.privateKey);
      assert.ok(active.publicKey);
      assert.ok(active.kid);
      assert.strictEqual(typeof active.privateKey, 'string');
      assert.strictEqual(typeof active.publicKey, 'string');
      assert.strictEqual(typeof active.kid, 'string');
    });

    it('should return valid RSA keypair usable for signing', () => {
      keys = require('../../src/auth/keys');

      const active = keys.activeKey();
      const data = 'test data';

      const signature = crypto.sign('sha256', Buffer.from(data), {
        key: active.privateKey,
        padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
      });

      const verified = crypto.verify(
        'sha256',
        Buffer.from(data),
        {
          key: active.publicKey,
          padding: crypto.constants.RSA_PKCS1_PSS_PADDING,
        },
        signature
      );

      assert.strictEqual(verified, true);
    });
  });

  describe('allPublicKeys()', () => {
    it('should return array of objects with publicKey and kid', () => {
      keys = require('../../src/auth/keys');

      const all = keys.allPublicKeys();

      assert.ok(Array.isArray(all));
      assert.ok(all.length > 0);

      for (const key of all) {
        assert.ok(key.publicKey);
        assert.ok(key.kid);
        assert.strictEqual(typeof key.publicKey, 'string');
        assert.strictEqual(typeof key.kid, 'string');
      }
    });

    it('should include active key in allPublicKeys', () => {
      keys = require('../../src/auth/keys');

      const active = keys.activeKey();
      const all = keys.allPublicKeys();

      const match = all.find((k) => k.kid === active.kid);
      assert.ok(match);
      assert.strictEqual(match.publicKey, active.publicKey);
    });
  });
});
