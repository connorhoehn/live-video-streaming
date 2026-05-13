/**
 * Unit tests for `RotatingKeyManager` — key rotation with grace-period verification.
 *
 * Uses real crypto (default EC key generation). Each key pair is small and fast;
 * total test run stays under ~2 s.
 *
 * Covers:
 *   - sign() / verify(): valid signature accepted with current key
 *   - rotate(): new key signs, old key still verifies within grace period
 *   - rotate(): expired previous key rejected after grace period
 *   - getVerificationKeys(): includes current + in-grace-period previous keys
 *   - getRetainedKeyCount(): increments on rotate, capped by maxRetainedKeys
 *   - getCurrentKeyCreatedAt(): timestamp advances on rotate
 *   - signClusterPayload() / verifyClusterPayload(): cluster payload roundtrip
 *   - verifyClusterPayload(): rejects payload with missing signature or signedBy
 *   - getPublicKey() / getPrivateKey(): returns PEM strings
 */

import { RotatingKeyManager } from '../../../src/identity/RotatingKeyManager';

describe('RotatingKeyManager', () => {
  // ─── sign / verify ────────────────────────────────────────────────────

  it('sign() + verify() with the current key returns isValid=true', () => {
    const km = new RotatingKeyManager();
    const { signature } = km.sign('hello world');
    const result = km.verify('hello world', signature);
    expect(result.isValid).toBe(true);
  });

  it('verify() returns isValid=false for a tampered message', () => {
    const km = new RotatingKeyManager();
    const { signature } = km.sign('original');
    const result = km.verify('tampered', signature);
    expect(result.isValid).toBe(false);
  });

  it('verify() returns isValid=false for a garbage signature', () => {
    const km = new RotatingKeyManager();
    const result = km.verify('message', 'not-a-valid-signature');
    expect(result.isValid).toBe(false);
  });

  // ─── rotate ───────────────────────────────────────────────────────────

  it('after rotate(), the new key successfully signs and verifies', () => {
    const km = new RotatingKeyManager();
    km.rotate();
    const { signature } = km.sign('post-rotation');
    expect(km.verify('post-rotation', signature).isValid).toBe(true);
  });

  it('after rotate(), a signature made with the old key is still verifiable within grace period', () => {
    const km = new RotatingKeyManager({ gracePeriodMs: 60_000 });
    const { signature: oldSig } = km.sign('before-rotation');
    // Capture old public key before rotating
    const oldPubKey = km.getPublicKey();

    km.rotate();

    // The old key is now "previous"; it should still be in verification keys (within grace)
    expect(km.getVerificationKeys()).toContain(oldPubKey);
    // And verify should accept the old signature
    expect(km.verify('before-rotation', oldSig).isValid).toBe(true);
  });

  it('previous key is excluded from verification after grace period expires', () => {
    const km = new RotatingKeyManager({ gracePeriodMs: 0 }); // immediate expiry
    const oldPubKey = km.getPublicKey();
    km.rotate();

    // Grace period = 0: the retired key should have been retired "now" and is immediately past grace
    // Small epsilon: 1 ms elapsed since retiredAt=now already satisfies > gracePeriodMs=0
    const verificationKeys = km.getVerificationKeys();
    expect(verificationKeys).not.toContain(oldPubKey);
  });

  // ─── getRetainedKeyCount ──────────────────────────────────────────────

  it('getRetainedKeyCount() starts at 0', () => {
    const km = new RotatingKeyManager();
    expect(km.getRetainedKeyCount()).toBe(0);
  });

  it('getRetainedKeyCount() increments on each rotate()', () => {
    const km = new RotatingKeyManager();
    km.rotate();
    expect(km.getRetainedKeyCount()).toBe(1);
    km.rotate();
    expect(km.getRetainedKeyCount()).toBe(2);
  });

  it('getRetainedKeyCount() is capped at maxRetainedKeys', () => {
    const km = new RotatingKeyManager({ maxRetainedKeys: 2 });
    km.rotate();
    km.rotate();
    km.rotate(); // 4th key; oldest previous should be evicted
    expect(km.getRetainedKeyCount()).toBe(2);
  });

  // ─── getCurrentKeyCreatedAt ───────────────────────────────────────────

  it('getCurrentKeyCreatedAt() returns a recent timestamp', () => {
    const before = Date.now();
    const km = new RotatingKeyManager();
    expect(km.getCurrentKeyCreatedAt()).toBeGreaterThanOrEqual(before);
  });

  it('getCurrentKeyCreatedAt() advances after rotate()', () => {
    const km = new RotatingKeyManager();
    const t1 = km.getCurrentKeyCreatedAt();
    km.rotate();
    const t2 = km.getCurrentKeyCreatedAt();
    expect(t2).toBeGreaterThanOrEqual(t1);
  });

  // ─── getPublicKey / getPrivateKey ─────────────────────────────────────

  it('getPublicKey() returns a PEM string containing PUBLIC KEY', () => {
    const km = new RotatingKeyManager();
    expect(km.getPublicKey()).toContain('PUBLIC KEY');
  });

  it('getPrivateKey() returns a PEM string containing PRIVATE KEY', () => {
    const km = new RotatingKeyManager();
    expect(km.getPrivateKey()).toContain('PRIVATE KEY');
  });

  // ─── signClusterPayload / verifyClusterPayload ────────────────────────

  it('signClusterPayload() + verifyClusterPayload() accepts a valid payload', () => {
    const km = new RotatingKeyManager();
    const signed = km.signClusterPayload({ action: 'join', nodeId: 'n1' });
    expect(km.verifyClusterPayload(signed)).toBe(true);
  });

  it('verifyClusterPayload() rejects payload with missing signature', () => {
    const km = new RotatingKeyManager();
    const signed = km.signClusterPayload({ action: 'join' });
    const { signature: _sig, ...withoutSig } = signed;
    expect(km.verifyClusterPayload(withoutSig)).toBe(false);
  });

  it('verifyClusterPayload() rejects payload with missing signedBy', () => {
    const km = new RotatingKeyManager();
    const signed = km.signClusterPayload({ action: 'join' });
    const { signedBy: _sb, ...withoutSignedBy } = signed;
    expect(km.verifyClusterPayload(withoutSignedBy)).toBe(false);
  });

  it('verifyClusterPayload() accepts old-key payloads within grace period after rotate()', () => {
    const km = new RotatingKeyManager({ gracePeriodMs: 60_000 });
    const signed = km.signClusterPayload({ action: 'join' });
    km.rotate();
    expect(km.verifyClusterPayload(signed)).toBe(true);
  });
});
