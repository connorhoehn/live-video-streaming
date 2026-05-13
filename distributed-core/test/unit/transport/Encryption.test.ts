import { Encryption, EncryptionOptions } from '../../../src/transport/Encryption';

describe('Encryption Module', () => {
  let encryption: Encryption;

  beforeEach(async () => {
    encryption = new Encryption();
    await encryption.initialize();
  });

  afterEach(() => {
    encryption.destroy();
  });

  describe('Basic Encryption/Decryption', () => {
    test('should encrypt and decrypt data successfully', () => {
      const plaintext = 'Hello, World!';
      
      const encrypted = encryption.encrypt(plaintext);
      expect(encrypted).toHaveProperty('data');
      expect(encrypted).toHaveProperty('iv');
      expect(encrypted).toHaveProperty('tag');
      expect(encrypted).toHaveProperty('keyVersion');
      expect(encrypted.algorithm).toBe('aes-256-gcm');

      const decrypted = encryption.decrypt(encrypted);
      expect(decrypted.toString('utf8')).toBe(plaintext);
    });

    test('should handle binary data', () => {
      const binaryData = Buffer.from([1, 2, 3, 4, 5]);
      
      const encrypted = encryption.encrypt(binaryData);
      const decrypted = encryption.decrypt(encrypted);
      
      expect(Buffer.compare(decrypted, binaryData)).toBe(0);
    });

    test('should use different IVs for each encryption', () => {
      const plaintext = 'same data';
      
      const encrypted1 = encryption.encrypt(plaintext);
      const encrypted2 = encryption.encrypt(plaintext);
      
      expect(Buffer.compare(encrypted1.iv, encrypted2.iv)).not.toBe(0);
      expect(Buffer.compare(encrypted1.data, encrypted2.data)).not.toBe(0);
    });
  });

  describe('Key Management', () => {
    test('should generate new keys', async () => {
      const keyId = await encryption.generateNewKey();
      expect(typeof keyId).toBe('string');
      expect(keyId).toMatch(/^key-/);
    });

    test('should handle key rotation', async () => {
      const initialKey = encryption.getCurrentKey();
      const newKeyId = await encryption.generateNewKey();
      const newKey = encryption.getCurrentKey();
      
      expect(newKey?.version).toBeGreaterThan(initialKey?.version || 0);
    });

    test('should maintain multiple key versions', async () => {
      await encryption.generateNewKey();
      await encryption.generateNewKey();
      
      const versions = encryption.getKeyVersions();
      expect(versions.length).toBeGreaterThanOrEqual(3);
    });
  });

  describe('HMAC Authentication', () => {
    test('should generate and verify HMAC', () => {
      const data = Buffer.from('test data');
      
      const hmac = encryption.generateHMAC(data);
      expect(hmac).toBeInstanceOf(Buffer);
      expect(hmac.length).toBe(32); // SHA-256 output
      
      const isValid = encryption.verifyHMAC(data, hmac);
      expect(isValid).toBe(true);
    });

    test('should reject invalid HMAC', () => {
      const data = Buffer.from('test data');
      const hmac = encryption.generateHMAC(data);
      
      // Modify the data
      const tamperedData = Buffer.from('tampered data');
      const isValid = encryption.verifyHMAC(tamperedData, hmac);
      expect(isValid).toBe(false);
    });
  });

  describe('Key Export/Import', () => {
    test('should export and import keys', () => {
      const transportKey = Buffer.from('01234567890123456789012345678901');
      const currentKey = encryption.getCurrentKey();
      
      if (currentKey) {
        const exported = encryption.exportKey(currentKey.id, transportKey);
        expect(exported).toBeInstanceOf(Buffer);
        
        // Clear current key and import
        encryption.destroy();
        const newEncryption = new Encryption();
        const importedKeyId = newEncryption.importKey(exported, transportKey);
        expect(typeof importedKeyId).toBe('string');
        
        newEncryption.destroy();
      }
    });
  });

  describe('Error Handling', () => {
    test('should throw error when not initialized', () => {
      const newEncryption = new Encryption();
      expect(() => newEncryption.encrypt('test')).toThrow();
      newEncryption.destroy();
    });

    test('should throw error for invalid key version', () => {
      const encrypted = encryption.encrypt('test');
      encrypted.keyVersion = 9999; // Invalid version

      expect(() => encryption.decrypt(encrypted)).toThrow();
    });
  });

  describe('initialize() with master key', () => {
    test('accepts a hex string master key', async () => {
      const enc = new Encryption({ enableKeyRotation: false });
      const hexKey = Buffer.from('a'.repeat(32)).toString('hex'); // 32 bytes
      await enc.initialize(hexKey);
      const current = enc.getCurrentKey();
      expect(current?.id).toBe('master');
      enc.destroy();
    });

    test('accepts a Buffer master key', async () => {
      const enc = new Encryption({ enableKeyRotation: false });
      const keyBuffer = crypto.randomBytes(32);
      await enc.initialize(keyBuffer);
      expect(enc.getCurrentKey()?.id).toBe('master');
      enc.destroy();
    });

    test('generates a random key when no master key is provided', async () => {
      const enc = new Encryption({ enableKeyRotation: false });
      await enc.initialize();
      expect(enc.getCurrentKey()).not.toBeNull();
      enc.destroy();
    });
  });

  describe('addKey() validation', () => {
    test('throws when key size does not match configured keySize', async () => {
      const wrongSizeKey = Buffer.alloc(16); // Expected 32
      await expect(encryption.addKey('bad-key', wrongSizeKey)).rejects.toThrow('Key size must be');
    });
  });

  describe('ChaCha20-Poly1305', () => {
    let chachaEnc: Encryption;

    beforeEach(async () => {
      chachaEnc = new Encryption({ algorithm: 'chacha20-poly1305', ivSize: 12, enableKeyRotation: false });
      await chachaEnc.initialize();
    });

    afterEach(() => {
      chachaEnc.destroy();
    });

    test('encrypts and decrypts successfully with chacha20-poly1305', () => {
      const plaintext = 'chacha test message';
      const encrypted = chachaEnc.encrypt(plaintext);
      expect(encrypted.algorithm).toBe('chacha20-poly1305');
      const decrypted = chachaEnc.decrypt(encrypted);
      expect(decrypted.toString('utf8')).toBe(plaintext);
    });

    test('decrypt routes to ChaCha20 path based on algorithm field', () => {
      const encrypted = chachaEnc.encrypt(Buffer.from('binary'));
      const decrypted = chachaEnc.decrypt(encrypted);
      expect(decrypted.toString('utf8')).toBe('binary');
    });
  });

  describe('deriveKey()', () => {
    test('derives a key using pbkdf2', async () => {
      const enc = new Encryption({ keyDerivation: 'pbkdf2', enableKeyRotation: false });
      await enc.initialize();
      const derived = await enc.deriveKey('my-password');
      expect(derived).toBeInstanceOf(Buffer);
      expect(derived.length).toBe(32);
      enc.destroy();
    });

    test('derives a key using scrypt (default)', async () => {
      const enc = new Encryption({ keyDerivation: 'scrypt', enableKeyRotation: false });
      await enc.initialize();
      const salt = Buffer.alloc(16, 's');
      const derived = await enc.deriveKey('my-password', salt);
      expect(derived).toBeInstanceOf(Buffer);
      expect(derived.length).toBe(32);
      enc.destroy();
    });
  });

  describe('cleanupOldKeys()', () => {
    test('removes keys beyond the retention count', async () => {
      // Add 5 keys total (1 from initialize + 4 more)
      for (let i = 0; i < 4; i++) {
        await encryption.generateNewKey(`extra-${i}`);
      }
      const before = encryption.getKeyVersions().length;
      expect(before).toBeGreaterThan(3);

      const removed: any[] = [];
      encryption.on('key-removed', e => removed.push(e));
      encryption.cleanupOldKeys(3);

      expect(encryption.getKeyVersions().length).toBe(3);
      expect(removed.length).toBeGreaterThan(0);
    });

    test('is a no-op when key count is within the limit', async () => {
      const versions = encryption.getKeyVersions();
      encryption.cleanupOldKeys(10);
      expect(encryption.getKeyVersions().length).toBe(versions.length);
    });
  });

  describe('HMAC with explicit key', () => {
    test('generates HMAC using an explicit provided key', () => {
      const data = Buffer.from('message');
      const explicitKey = Buffer.alloc(32, 'k');
      const hmac = encryption.generateHMAC(data, explicitKey);
      expect(hmac).toBeInstanceOf(Buffer);
      expect(hmac.length).toBe(32);
    });

    test('verifies HMAC using explicit key', () => {
      const data = Buffer.from('message');
      const explicitKey = Buffer.alloc(32, 'k');
      const hmac = encryption.generateHMAC(data, explicitKey);
      expect(encryption.verifyHMAC(data, hmac, explicitKey)).toBe(true);
    });

    test('generateHMAC throws when no key is available', () => {
      const uninit = new Encryption();
      expect(() => uninit.generateHMAC(Buffer.from('data'))).toThrow('No HMAC key');
      uninit.destroy();
    });

    test('verifyHMAC throws when no key is available', () => {
      const uninit = new Encryption();
      expect(() => uninit.verifyHMAC(Buffer.from('data'), Buffer.alloc(32))).toThrow('No HMAC key');
      uninit.destroy();
    });
  });

  describe('stopKeyRotation()', () => {
    test('stops the key rotation timer without error', () => {
      const enc = new Encryption({ enableKeyRotation: true, keyRotationInterval: 60000 });
      enc.initialize(); // Fire-and-forget: timer starts inside initialize
      expect(() => enc.stopKeyRotation()).not.toThrow();
      enc.destroy();
    });

    test('is a no-op when rotation was never started', () => {
      const enc = new Encryption({ enableKeyRotation: false });
      expect(() => enc.stopKeyRotation()).not.toThrow();
      enc.destroy();
    });
  });

  describe('exportKey() error', () => {
    test('throws when key ID is not found', () => {
      const transportKey = Buffer.alloc(32);
      expect(() => encryption.exportKey('nonexistent-key', transportKey)).toThrow('Key not found');
    });
  });
});

// Expose crypto for use in tests above
import * as crypto from 'crypto';
