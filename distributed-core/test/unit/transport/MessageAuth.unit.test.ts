/**
 * Unit tests for `MessageAuth`.
 *
 * Covers:
 *   - initialize: auto-generated key, provided key, wrong-size error
 *   - signMessage: not-initialized error, returned field shapes
 *   - verifyMessage: roundtrip success, expired timestamp, future timestamp,
 *                    unknown key version, tampered data, nonce replay
 *   - generateHMAC / verifyHMAC roundtrip
 *   - destroy: clears keys so subsequent signMessage throws
 *   - getNonceStats: empty store, populated store
 *   - exportKey: throws on unknown version
 */

import { MessageAuth } from '../../../src/transport/MessageAuth';

describe('MessageAuth', () => {
  describe('initialize', () => {
    it('generates a random key and records key version 1', () => {
      const auth = new MessageAuth();
      auth.initialize();
      expect(auth.getCurrentKeyVersion()).toBe(1);
      expect(auth.getAvailableKeyVersions()).toEqual([1]);
      auth.destroy();
    });

    it('accepts a caller-supplied master key of the correct size', () => {
      const auth = new MessageAuth({ keySize: 32 });
      const provided = Buffer.alloc(32, 0xab);
      auth.initialize(provided);
      expect(auth.getCurrentKeyVersion()).toBe(1);
      // Exported key should equal what we provided
      expect(auth.exportKey(1)).toEqual(provided);
      auth.destroy();
    });

    it('throws when provided key length does not match keySize', () => {
      const auth = new MessageAuth({ keySize: 32 });
      expect(() => auth.initialize(Buffer.alloc(16))).toThrow('32 bytes');
      auth.destroy();
    });
  });

  describe('signMessage', () => {
    it('throws when called before initialize', () => {
      const auth = new MessageAuth();
      expect(() => auth.signMessage(Buffer.from('hello'))).toThrow('is not started');
      auth.destroy();
    });

    it('returns an AuthenticatedMessage with all required fields', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();

      const payload = Buffer.from('test-payload');
      const msg = auth.signMessage(payload);

      expect(msg.data).toEqual(payload);
      expect(Buffer.isBuffer(msg.signature)).toBe(true);
      expect(msg.signature.length).toBeGreaterThan(0);
      expect(msg.keyVersion).toBe(1);
      expect(msg.algorithm).toBe('hmac-sha256');
      expect(typeof msg.timestamp).toBe('number');
      // replay off → empty nonce
      expect(msg.nonce.length).toBe(0);

      auth.destroy();
    });

    it('includes a non-empty nonce when replay protection is enabled', () => {
      const auth = new MessageAuth({ enableReplayProtection: true, nonceSize: 16 });
      auth.initialize();
      const msg = auth.signMessage(Buffer.from('hi'));
      expect(msg.nonce.length).toBe(16);
      auth.destroy();
    });
  });

  describe('verifyMessage', () => {
    it('verifies a freshly signed message (replay protection off, same instance)', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();
      const msg = auth.signMessage(Buffer.from('roundtrip'));
      expect(auth.verifyMessage(msg)).toBe(true);
      auth.destroy();
    });

    it('rejects a message whose timestamp has expired', () => {
      const auth = new MessageAuth({
        enableReplayProtection: false,
        timestampWindow: 10, // seconds
      });
      auth.initialize();
      const msg = auth.signMessage(Buffer.from('stale'));
      // Backdate by 11 s (> window)
      expect(auth.verifyMessage({ ...msg, timestamp: msg.timestamp - 11_000 })).toBe(false);
      auth.destroy();
    });

    it('rejects a message with a timestamp in the future beyond the window', () => {
      const auth = new MessageAuth({
        enableReplayProtection: false,
        timestampWindow: 10,
      });
      auth.initialize();
      const msg = auth.signMessage(Buffer.from('future'));
      expect(auth.verifyMessage({ ...msg, timestamp: msg.timestamp + 11_000 })).toBe(false);
      auth.destroy();
    });

    it('rejects a message that claims an unknown key version', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();
      const msg = auth.signMessage(Buffer.from('data'));
      expect(auth.verifyMessage({ ...msg, keyVersion: 99 })).toBe(false);
      auth.destroy();
    });

    it('rejects a message whose data has been tampered with', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();
      const msg = auth.signMessage(Buffer.from('original'));
      expect(auth.verifyMessage({ ...msg, data: Buffer.from('tampered') })).toBe(false);
      auth.destroy();
    });

    it('detects nonce replay on a second verify call (separate signer/receiver)', () => {
      // Signer has replay-protection ON so a real nonce is included
      const signer = new MessageAuth({ enableReplayProtection: true, nonceSize: 16 });
      signer.initialize();
      const exportedKey = signer.exportKey(signer.getCurrentKeyVersion());

      // Receiver starts fresh with the same key, replay-protection ON
      const receiver = new MessageAuth({ enableReplayProtection: true });
      receiver.addKey(1, exportedKey);

      const msg = signer.signMessage(Buffer.from('once'));

      // First verify — receiver stores the nonce
      expect(receiver.verifyMessage(msg)).toBe(true);
      // Second verify — same nonce is already tracked → replay
      expect(receiver.verifyMessage(msg)).toBe(false);

      signer.destroy();
      receiver.destroy();
    });
  });

  describe('generateHMAC / verifyHMAC', () => {
    it('produces a verifiable HMAC and rejects a tampered digest', () => {
      const auth = new MessageAuth();
      auth.initialize();

      const data = Buffer.from('important-data');
      const mac = auth.generateHMAC(data);

      expect(auth.verifyHMAC(data, mac)).toBe(true);

      // Flip a byte in the MAC
      const bad = Buffer.from(mac);
      bad[0] ^= 0xff;
      expect(auth.verifyHMAC(data, bad)).toBe(false);

      // Returns false for an unknown key version instead of throwing
      expect(auth.verifyHMAC(data, mac, 99)).toBe(false);

      auth.destroy();
    });
  });

  describe('destroy', () => {
    it('zeroes and removes all keys so signMessage throws afterwards', () => {
      const auth = new MessageAuth();
      auth.initialize();
      auth.destroy();
      expect(() => auth.signMessage(Buffer.from('after'))).toThrow();
    });
  });

  describe('getNonceStats', () => {
    it('returns zero stats when no nonces have been used', () => {
      const auth = new MessageAuth({ enableReplayProtection: true });
      auth.initialize();
      const stats = auth.getNonceStats();
      expect(stats.totalNonces).toBe(0);
      expect(stats.oldestNonce).toBe(0);
      expect(stats.newestNonce).toBe(0);
      auth.destroy();
    });

    it('returns totalNonces > 0 and a valid timestamp after signing', () => {
      const auth = new MessageAuth({ enableReplayProtection: true });
      auth.initialize();
      auth.signMessage(Buffer.from('msg1'));
      auth.signMessage(Buffer.from('msg2'));
      const stats = auth.getNonceStats();
      expect(stats.totalNonces).toBe(2);
      expect(stats.oldestNonce).toBeGreaterThan(0);
      expect(stats.newestNonce).toBeGreaterThanOrEqual(stats.oldestNonce);
      auth.destroy();
    });
  });

  describe('exportKey', () => {
    it('throws when the requested key version does not exist', () => {
      const auth = new MessageAuth();
      auth.initialize();
      expect(() => auth.exportKey(99)).toThrow('99');
      auth.destroy();
    });
  });

  describe('generateNewKey', () => {
    it('increments the key version and emits key-generated event', () => {
      const auth = new MessageAuth();
      auth.initialize();
      expect(auth.getCurrentKeyVersion()).toBe(1);

      const eventSpy = jest.fn();
      auth.on('key-generated', eventSpy);

      const newVersion = auth.generateNewKey();
      expect(newVersion).toBe(2);
      expect(auth.getCurrentKeyVersion()).toBe(2);
      expect(auth.getAvailableKeyVersions()).toContain(1);
      expect(auth.getAvailableKeyVersions()).toContain(2);
      expect(eventSpy).toHaveBeenCalledWith({ keyVersion: 2 });

      auth.destroy();
    });

    it('allows signing with the new key version', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();
      auth.generateNewKey();
      const msg = auth.signMessage(Buffer.from('test'));
      expect(msg.keyVersion).toBe(2);
      expect(auth.verifyMessage(msg)).toBe(true);
      auth.destroy();
    });
  });

  describe('addKey', () => {
    it('throws when key length does not match keySize', () => {
      const auth = new MessageAuth({ keySize: 32 });
      auth.initialize();
      expect(() => auth.addKey(10, Buffer.alloc(16))).toThrow('32 bytes');
      auth.destroy();
    });

    it('allows adding a specific key version for multi-key scenarios', () => {
      const auth = new MessageAuth({ keySize: 32 });
      auth.initialize();

      const customKey = Buffer.alloc(32, 0xcc);
      auth.addKey(5, customKey);

      expect(auth.getAvailableKeyVersions()).toContain(5);
      expect(auth.exportKey(5)).toEqual(customKey);
      auth.destroy();
    });

    it('emits key-added event', () => {
      const auth = new MessageAuth();
      auth.initialize();

      const eventSpy = jest.fn();
      auth.on('key-added', eventSpy);

      auth.addKey(3, Buffer.alloc(32));
      expect(eventSpy).toHaveBeenCalledWith({ keyVersion: 3 });
      auth.destroy();
    });
  });

  describe('generateNonce', () => {
    it('returns a buffer of the configured nonce size', () => {
      const auth = new MessageAuth({ nonceSize: 24 });
      const nonce = auth.generateNonce();
      expect(Buffer.isBuffer(nonce)).toBe(true);
      expect(nonce.length).toBe(24);
      auth.destroy();
    });

    it('generates different nonces on subsequent calls', () => {
      const auth = new MessageAuth();
      const nonce1 = auth.generateNonce();
      const nonce2 = auth.generateNonce();
      expect(nonce1.equals(nonce2)).toBe(false);
      auth.destroy();
    });
  });

  describe('isNonceUsed', () => {
    it('returns false when replay protection is disabled', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();
      const nonce = Buffer.from('test-nonce');
      expect(auth.isNonceUsed(nonce)).toBe(false);
      auth.destroy();
    });

    it('returns false for a nonce that has not been used', () => {
      const auth = new MessageAuth({ enableReplayProtection: true });
      auth.initialize();
      const nonce = auth.generateNonce();
      expect(auth.isNonceUsed(nonce)).toBe(false);
      auth.destroy();
    });

    it('returns true after the nonce has been used in signMessage', () => {
      const auth = new MessageAuth({ enableReplayProtection: true });
      auth.initialize();
      const msg = auth.signMessage(Buffer.from('data'));
      expect(auth.isNonceUsed(msg.nonce)).toBe(true);
      auth.destroy();
    });
  });

  describe('markNonceUsed', () => {
    it('does nothing when replay protection is disabled', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();
      const nonce = Buffer.from('nonce');
      auth.markNonceUsed(nonce);
      expect(auth.isNonceUsed(nonce)).toBe(false); // Still false
      auth.destroy();
    });

    it('marks the nonce as used so subsequent checks return true', () => {
      const auth = new MessageAuth({ enableReplayProtection: true });
      auth.initialize();
      const nonce = auth.generateNonce();

      expect(auth.isNonceUsed(nonce)).toBe(false);
      auth.markNonceUsed(nonce);
      expect(auth.isNonceUsed(nonce)).toBe(true);
      auth.destroy();
    });

    it('accepts an optional timestamp parameter', () => {
      const auth = new MessageAuth({ enableReplayProtection: true });
      auth.initialize();
      const nonce = auth.generateNonce();
      const customTimestamp = Date.now() - 10000;

      auth.markNonceUsed(nonce, customTimestamp);
      expect(auth.isNonceUsed(nonce)).toBe(true);

      const stats = auth.getNonceStats();
      expect(stats.totalNonces).toBe(1);
      auth.destroy();
    });
  });

  describe('removeOldKeys', () => {
    it('removes keys beyond the keepRecentVersions threshold', () => {
      const auth = new MessageAuth();
      auth.initialize(); // version 1
      auth.generateNewKey(); // version 2
      auth.generateNewKey(); // version 3
      auth.generateNewKey(); // version 4

      expect(auth.getAvailableKeyVersions()).toEqual([4, 3, 2, 1]);

      auth.removeOldKeys(2); // Keep only the 2 most recent

      const remaining = auth.getAvailableKeyVersions();
      expect(remaining).toEqual([4, 3]);
      expect(remaining).not.toContain(2);
      expect(remaining).not.toContain(1);
      auth.destroy();
    });

    it('emits key-removed event for each deleted key', () => {
      const auth = new MessageAuth();
      auth.initialize();
      auth.generateNewKey();
      auth.generateNewKey();
      auth.generateNewKey();

      const eventSpy = jest.fn();
      auth.on('key-removed', eventSpy);

      auth.removeOldKeys(2);

      expect(eventSpy).toHaveBeenCalledWith({ keyVersion: 2 });
      expect(eventSpy).toHaveBeenCalledWith({ keyVersion: 1 });
      expect(eventSpy).toHaveBeenCalledTimes(2);
      auth.destroy();
    });

    it('does nothing if all keys are within the threshold', () => {
      const auth = new MessageAuth();
      auth.initialize();
      auth.generateNewKey();

      auth.removeOldKeys(5); // Keep 5 recent, but we only have 2

      expect(auth.getAvailableKeyVersions()).toEqual([2, 1]);
      auth.destroy();
    });
  });

  describe('nonce cleanup', () => {
    it('automatically removes old nonces beyond maxNonceAge', async () => {
      const auth = new MessageAuth({
        enableReplayProtection: true,
        maxNonceAge: 1, // 1 second
      });
      auth.initialize();

      const eventSpy = jest.fn();
      auth.on('nonces-cleaned', eventSpy);

      // Sign a message, which stores a nonce
      auth.signMessage(Buffer.from('msg1'));
      expect(auth.getNonceStats().totalNonces).toBe(1);

      // Manually mark an old nonce
      const oldNonce = auth.generateNonce();
      auth.markNonceUsed(oldNonce, Date.now() - 2000); // 2 seconds ago
      expect(auth.getNonceStats().totalNonces).toBe(2);

      // Trigger cleanup manually by calling the private method via a workaround
      // Wait for the cleanup timer to fire (it runs every 60s, but we can't wait that long)
      // Instead, we'll force a cleanup by accessing the method through reflection
      (auth as any).cleanupOldNonces();

      // The old nonce should be removed
      const stats = auth.getNonceStats();
      expect(stats.totalNonces).toBe(1); // Only the recent one remains
      expect(eventSpy).toHaveBeenCalledWith(
        expect.objectContaining({ removedCount: 1 })
      );

      auth.destroy();
    });
  });

  describe('verifyMessage error handling', () => {
    it('returns false and emits verification-error when verification throws', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();

      const eventSpy = jest.fn();
      auth.on('verification-error', eventSpy);

      // Create a malformed message that will cause an error during verification
      const malformedMsg = {
        data: Buffer.from('test'),
        signature: Buffer.from('invalid'),
        timestamp: Date.now(),
        nonce: Buffer.alloc(0),
        algorithm: 'hmac-sha256',
        keyVersion: 1,
      };

      // Corrupt the signature to be too short (crypto.timingSafeEqual will throw)
      malformedMsg.signature = Buffer.from([0x00]);

      const result = auth.verifyMessage(malformedMsg);
      expect(result).toBe(false);
      expect(eventSpy).toHaveBeenCalled();

      auth.destroy();
    });
  });

  describe('signMessage with missing current key', () => {
    it('throws when currentKeyVersion does not exist in keys map', () => {
      const auth = new MessageAuth();
      auth.initialize();
      auth.generateNewKey(); // Add a second key so keys.size > 0

      // Manually corrupt the state by deleting the current key version
      (auth as any).keys.delete(auth.getCurrentKeyVersion());

      expect(() => auth.signMessage(Buffer.from('test'))).toThrow(
        'Current key version 2 not found'
      );

      auth.destroy();
    });
  });

  describe('generateHMAC with missing key', () => {
    it('throws when the requested key version does not exist', () => {
      const auth = new MessageAuth();
      auth.initialize();

      expect(() => auth.generateHMAC(Buffer.from('data'), 99)).toThrow(
        'Key version 99 not found'
      );

      auth.destroy();
    });
  });

  describe('event emission', () => {
    it('emits initialized event with keyVersion', () => {
      const auth = new MessageAuth();
      const eventSpy = jest.fn();
      auth.on('initialized', eventSpy);

      auth.initialize();
      expect(eventSpy).toHaveBeenCalledWith({ keyVersion: 1 });
      auth.destroy();
    });

    it('emits verification-success event on successful verify', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();

      const eventSpy = jest.fn();
      auth.on('verification-success', eventSpy);

      const msg = auth.signMessage(Buffer.from('data'));
      auth.verifyMessage(msg);

      expect(eventSpy).toHaveBeenCalledWith({
        keyVersion: 1,
        timestamp: msg.timestamp,
      });

      auth.destroy();
    });

    it('emits verification-failed with reason on various failure modes', () => {
      const auth = new MessageAuth({ enableReplayProtection: false });
      auth.initialize();

      const eventSpy = jest.fn();
      auth.on('verification-failed', eventSpy);

      const msg = auth.signMessage(Buffer.from('data'));

      // Test unknown key version
      auth.verifyMessage({ ...msg, keyVersion: 99 });
      expect(eventSpy).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'key-not-found' })
      );

      // Test expired timestamp
      auth.verifyMessage({ ...msg, timestamp: msg.timestamp - 400_000 });
      expect(eventSpy).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'timestamp-expired' })
      );

      // Test future timestamp
      auth.verifyMessage({ ...msg, timestamp: msg.timestamp + 400_000 });
      expect(eventSpy).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'timestamp-future' })
      );

      // Test invalid signature
      auth.verifyMessage({ ...msg, data: Buffer.from('tampered') });
      expect(eventSpy).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'invalid-signature' })
      );

      auth.destroy();
    });

    it('emits key-destroyed event for each key during destroy', () => {
      const auth = new MessageAuth();
      auth.initialize();
      auth.generateNewKey();

      const eventSpy = jest.fn();
      auth.on('key-destroyed', eventSpy);

      auth.destroy();

      expect(eventSpy).toHaveBeenCalledWith({ keyVersion: 1 });
      expect(eventSpy).toHaveBeenCalledWith({ keyVersion: 2 });
      expect(eventSpy).toHaveBeenCalledTimes(2);
    });

    it('emits destroyed event when destroy completes', () => {
      const auth = new MessageAuth();
      auth.initialize();

      const eventSpy = jest.fn();
      auth.on('destroyed', eventSpy);

      auth.destroy();
      expect(eventSpy).toHaveBeenCalled();
    });
  });

  describe('algorithm selection', () => {
    it('uses hmac-sha512 when configured', () => {
      const auth = new MessageAuth({
        algorithm: 'hmac-sha512',
        enableReplayProtection: false,
      });
      auth.initialize();

      const msg = auth.signMessage(Buffer.from('test'));
      expect(msg.algorithm).toBe('hmac-sha512');
      expect(msg.signature.length).toBe(64); // SHA-512 produces 64-byte digests
      expect(auth.verifyMessage(msg)).toBe(true);

      auth.destroy();
    });
  });
});
