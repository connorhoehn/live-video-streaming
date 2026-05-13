import { RotatingKeyManager } from '../../../src/identity/RotatingKeyManager';
import { KeyManager } from '../../../src/identity/KeyManager';

describe('RotatingKeyManager Unit Tests', () => {
  // Use fast EC keys for all tests
  const ecConfig = { algorithm: 'ec' as const, curve: 'secp256k1', enableLogging: false };

  describe('Sign and Verify with current key', () => {
    it('should sign with the current key and verify successfully', () => {
      const rkm = new RotatingKeyManager(ecConfig);
      const message = 'hello cluster';
      const sig = rkm.sign(message);

      expect(sig.signature).toBeDefined();
      expect(sig.algorithm).toBe('SHA256');
      expect(sig.timestamp).toBeGreaterThan(0);

      const result = rkm.verify(message, sig.signature);
      expect(result.isValid).toBe(true);
      expect(result.publicKey).toBe(rkm.getPublicKey());
    });
  });

  describe('Verification after rotation (grace period)', () => {
    it('should verify a signature from the previous key within the grace period', () => {
      const rkm = new RotatingKeyManager({ ...ecConfig, gracePeriodMs: 60_000 });
      const message = 'before rotation';
      const sig = rkm.sign(message);
      const oldPubKey = rkm.getPublicKey();

      rkm.rotate();

      // Public key changed
      expect(rkm.getPublicKey()).not.toBe(oldPubKey);

      // Old signature still verifies within grace period
      const result = rkm.verify(message, sig.signature);
      expect(result.isValid).toBe(true);
      expect(result.publicKey).toBe(oldPubKey);
    });
  });

  describe('Key retention limit (maxRetainedKeys)', () => {
    it('should drop old keys beyond maxRetainedKeys', () => {
      const rkm = new RotatingKeyManager({ ...ecConfig, maxRetainedKeys: 2, gracePeriodMs: 60_000 });

      const firstKey = rkm.getPublicKey();
      const msg = 'signed with first key';
      const sig = rkm.sign(msg);

      // Rotate 3 times — first key should be evicted (only 2 retained)
      rkm.rotate();
      rkm.rotate();
      rkm.rotate();

      expect(rkm.getRetainedKeyCount()).toBe(2);

      // First key is no longer in verification set
      const verificationKeys = rkm.getVerificationKeys();
      expect(verificationKeys).not.toContain(firstKey);

      // Signature from the evicted key fails
      const result = rkm.verify(msg, sig.signature);
      expect(result.isValid).toBe(false);
      expect(result.error).toBe('Signature does not match any active key');
    });
  });

  describe('Grace period expiration', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should reject old key verification after the grace period expires', async () => {
      const gracePeriodMs = 50;
      const rkm = new RotatingKeyManager({ ...ecConfig, gracePeriodMs });

      const message = 'ephemeral';
      const sig = rkm.sign(message);

      rkm.rotate();

      // Immediately after rotation the old key should still verify
      expect(rkm.verify(message, sig.signature).isValid).toBe(true);

      // Wait for grace period to expire
      await jest.advanceTimersByTimeAsync(gracePeriodMs + 20);

      const result = rkm.verify(message, sig.signature);
      expect(result.isValid).toBe(false);
    });
  });

  describe('Cluster payload sign and verify across rotation', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should sign and verify cluster payloads after rotation', () => {
      const rkm = new RotatingKeyManager({ ...ecConfig, gracePeriodMs: 60_000 });

      const payload = { type: 'JOIN', nodeId: 'node-1', data: { role: 'worker' } };
      const signed = rkm.signClusterPayload(payload);

      expect(signed.signature).toBeDefined();
      expect(signed.signedBy).toBe(rkm.getPublicKey());

      // Verify before rotation
      expect(rkm.verifyClusterPayload(signed)).toBe(true);

      // Rotate
      rkm.rotate();

      // Verify after rotation — signed with old key, still within grace period
      expect(rkm.verifyClusterPayload(signed)).toBe(true);
    });

    it('should reject a cluster payload whose signedBy key has expired', async () => {
      const gracePeriodMs = 50;
      const rkm = new RotatingKeyManager({ ...ecConfig, gracePeriodMs });

      const payload = { type: 'GOSSIP', nodeId: 'node-2', data: {} };
      const signed = rkm.signClusterPayload(payload);

      rkm.rotate();
      await jest.advanceTimersByTimeAsync(gracePeriodMs + 20);

      expect(rkm.verifyClusterPayload(signed)).toBe(false);
    });

    it('should reject payloads with missing signature or signedBy', () => {
      const rkm = new RotatingKeyManager(ecConfig);
      expect(rkm.verifyClusterPayload({ type: 'JOIN' })).toBe(false);
      expect(rkm.verifyClusterPayload({ type: 'JOIN', signature: 'abc' })).toBe(false);
      expect(rkm.verifyClusterPayload({ type: 'JOIN', signedBy: 'abc' })).toBe(false);
    });
  });

  describe('getVerificationKeys', () => {
    beforeEach(() => {
      jest.useFakeTimers();
    });

    afterEach(() => {
      jest.useRealTimers();
    });

    it('should return the correct count of valid keys', () => {
      const rkm = new RotatingKeyManager({ ...ecConfig, maxRetainedKeys: 3, gracePeriodMs: 60_000 });

      // Only current key
      expect(rkm.getVerificationKeys()).toHaveLength(1);

      rkm.rotate();
      expect(rkm.getVerificationKeys()).toHaveLength(2);

      rkm.rotate();
      expect(rkm.getVerificationKeys()).toHaveLength(3);

      rkm.rotate();
      expect(rkm.getVerificationKeys()).toHaveLength(4); // 1 current + 3 retained
    });

    it('should shrink as grace period expires', async () => {
      const gracePeriodMs = 50;
      const rkm = new RotatingKeyManager({ ...ecConfig, maxRetainedKeys: 3, gracePeriodMs });

      rkm.rotate();
      expect(rkm.getVerificationKeys()).toHaveLength(2);

      await jest.advanceTimersByTimeAsync(gracePeriodMs + 20);

      // Previous key has expired — only current remains
      expect(rkm.getVerificationKeys()).toHaveLength(1);
    });
  });

  describe('getCurrentKeyCreatedAt', () => {
    it('should update after rotation', () => {
      const rkm = new RotatingKeyManager(ecConfig);
      const firstCreatedAt = rkm.getCurrentKeyCreatedAt();

      expect(firstCreatedAt).toBeGreaterThan(0);
      expect(firstCreatedAt).toBeLessThanOrEqual(Date.now());

      rkm.rotate();
      const secondCreatedAt = rkm.getCurrentKeyCreatedAt();

      expect(secondCreatedAt).toBeGreaterThanOrEqual(firstCreatedAt);
    });
  });

  describe('Accessor methods', () => {
    it('getPublicKey and getPrivateKey return current key PEMs', () => {
      const rkm = new RotatingKeyManager(ecConfig);
      expect(rkm.getPublicKey()).toContain('-----BEGIN PUBLIC KEY-----');
      expect(rkm.getPrivateKey()).toContain('-----BEGIN PRIVATE KEY-----');
    });

    it('getCurrentKeyManager returns a KeyManager instance', () => {
      const rkm = new RotatingKeyManager(ecConfig);
      const km = rkm.getCurrentKeyManager();
      expect(km).toBeInstanceOf(KeyManager);
      expect(km.getPublicKey()).toBe(rkm.getPublicKey());
    });
  });
});
