import { KeyManager, KeyManagerConfig, SignatureResult, SignedClusterPayload, VerificationResult } from './KeyManager';

export interface RotatingKeyManagerConfig extends KeyManagerConfig {
  /** Maximum number of previous keys to retain for verification. Default: 3 */
  maxRetainedKeys?: number;
  /** Grace period in ms during which old keys are still accepted for verification. Default: 300_000 (5 min) */
  gracePeriodMs?: number;
}

interface KeyVersion {
  keyManager: KeyManager;
  createdAt: number;
  retiredAt?: number;
}

/**
 * RotatingKeyManager — library-internal node-to-node RPC signing only.
 * NOT for orchestration-plane authn/authz; use Kubernetes ServiceAccount
 * tokens or OIDC for that purpose.
 *
 * Wraps KeyManager with key versioning, rotation, and a grace period during
 * which recently-retired keys are still accepted for signature verification.
 * Signing always uses the current (newest) key. Verification tries the
 * current key first, then falls back to previous keys within the grace period.
 */
export class RotatingKeyManager {
  private current: KeyVersion;
  private previous: KeyVersion[] = [];
  private readonly maxRetainedKeys: number;
  private readonly gracePeriodMs: number;
  private readonly baseConfig: KeyManagerConfig;

  constructor(config: RotatingKeyManagerConfig = {}) {
    this.maxRetainedKeys = config.maxRetainedKeys ?? 3;
    this.gracePeriodMs = config.gracePeriodMs ?? 300_000;

    // Preserve the KeyManagerConfig fields for generating new keys on rotation.
    this.baseConfig = {
      algorithm: config.algorithm,
      curve: config.curve,
      keySize: config.keySize,
      enableLogging: config.enableLogging,
    };

    this.current = {
      keyManager: new KeyManager(config),
      createdAt: Date.now(),
    };
  }

  /**
   * Generate a new key pair. The current key becomes a previous key whose
   * signatures are still accepted during the grace period.
   */
  rotate(): void {
    const now = Date.now();

    // Retire current key
    this.current.retiredAt = now;
    this.previous.push(this.current);

    // Trim oldest keys beyond retention limit
    while (this.previous.length > this.maxRetainedKeys) {
      this.previous.shift();
    }

    // Generate a fresh key pair (no PEM passed = auto-generate)
    this.current = {
      keyManager: new KeyManager(this.baseConfig),
      createdAt: now,
    };
  }

  /** Sign using the current key. */
  sign(message: string): SignatureResult {
    return this.current.keyManager.sign(message);
  }

  /** Get the current public key in PEM format. */
  getPublicKey(): string {
    return this.current.keyManager.getPublicKey();
  }

  /** Get the current private key in PEM format. */
  getPrivateKey(): string {
    return this.current.keyManager.getPrivateKey();
  }

  /** Get the underlying KeyManager for the current key version. */
  getCurrentKeyManager(): KeyManager {
    return this.current.keyManager;
  }

  /**
   * Get all public keys that are valid for verification (current +
   * non-expired previous keys).
   */
  getVerificationKeys(): string[] {
    const now = Date.now();
    const keys = [this.current.keyManager.getPublicKey()];
    for (const prev of this.previous) {
      if (prev.retiredAt != null && (now - prev.retiredAt) <= this.gracePeriodMs) {
        keys.push(prev.keyManager.getPublicKey());
      }
    }
    return keys;
  }

  /**
   * Verify a signature against the current key and any non-expired previous
   * keys. Returns on the first successful match.
   */
  verify(message: string, signature: string): VerificationResult {
    const keys = this.getVerificationKeys();
    for (const pubKey of keys) {
      const result = KeyManager.verify(message, signature, pubKey);
      if (result.isValid) return result;
    }
    return { isValid: false, error: 'Signature does not match any active key' };
  }

  /** Sign a cluster payload using the current key. */
  signClusterPayload<T extends object>(payload: T): T & SignedClusterPayload {
    return this.current.keyManager.signClusterPayload(payload);
  }

  /**
   * Verify a cluster payload against current + previous keys within the
   * grace period. The payload's `signedBy` field carries the public key
   * used at signing time; we accept it only if it matches one of our
   * currently-valid verification keys.
   */
  verifyClusterPayload(payload: { signature?: string; signedBy?: string; signedAt?: number; [key: string]: unknown }): boolean {
    if (!payload.signature || !payload.signedBy) return false;

    const validKeys = this.getVerificationKeys();
    if (!validKeys.includes(payload.signedBy)) return false;

    // Extract signature fields and reconstruct the original payload, then
    // verify against the public key recorded in `signedBy`.
    const { signature, signedBy, signedAt: _signedAt, ...originalPayload } = payload;
    const message = JSON.stringify(originalPayload);
    const result = KeyManager.verify(message, signature!, signedBy!);
    return result.isValid;
  }

  /** Get the number of retained previous key versions. */
  getRetainedKeyCount(): number {
    return this.previous.length;
  }

  /** Get creation timestamp of the current key. */
  getCurrentKeyCreatedAt(): number {
    return this.current.createdAt;
  }
}
