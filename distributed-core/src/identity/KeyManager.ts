import crypto from 'crypto';
import { InvalidKeyError, MalformedEncryptedPayloadError } from '../common/errors';

// NOTE: re-exports for `InvalidKeyError`, `MalformedEncryptedPayloadError`, and
// the new `EncryptedPayload` shape are declared manually in `src/index.ts` per
// repository convention. The `MalformedEncryptedPayloadError` re-export must be
// added to `src/index.ts` after v0.4.0 + v0.3.8 both land (the maintainer will
// merge the export removals/additions in a single sweep).

export interface KeyManagerConfig {
  privateKeyPem?: string;
  publicKeyPem?: string;
  keySize?: number;
  algorithm?: 'rsa' | 'ec';
  curve?: string; // For EC keys
  enableLogging?: boolean;
}

export interface SignatureResult {
  signature: string;
  algorithm: string;
  timestamp: number;
}

export interface VerificationResult {
  isValid: boolean;
  publicKey?: string;
  error?: string;
}

/**
 * A cluster payload that has been signed by `signClusterPayload`.
 * Contains the original fields plus cryptographic signature metadata.
 */
export interface SignedClusterPayload {
  signature: string;
  signedBy: string;
  signedAt: number;
  [key: string]: unknown;
}

/**
 * Shape returned by `KeyManager#encrypt` and accepted by `KeyManager#decrypt`.
 *
 * `salt` is required: every payload carries its own random per-encryption KDF
 * salt. Pre-v0.3.4 payloads without a salt field are no longer decryptable as
 * of v0.4.0 — `decrypt()` throws `MalformedEncryptedPayloadError`. Re-encrypt
 * with the current `encrypt()` to migrate any legacy data on disk.
 */
export interface EncryptedPayload {
  encrypted: string;
  iv: string;
  tag: string;
  /** Random per-encryption KDF salt, hex-encoded. Required (v0.4.0+). */
  salt: string;
}

/**
 * KeyManager — library-internal node-to-node RPC signing only.
 * NOT for orchestration-plane authn/authz; use Kubernetes ServiceAccount
 * tokens or OIDC for that purpose.
 *
 * Responsibilities: RSA/EC key pair management, HMAC generation, payload
 * signing/verification for inter-node gossip and JOIN/LEAVE messages, and
 * AES-256-GCM encryption of cluster secrets at rest.
 */
export class KeyManager {
  private privateKey: Buffer;
  private publicKey: Buffer;
  private config: Required<KeyManagerConfig>;
  
  constructor(config: KeyManagerConfig = {}) {
    this.config = {
      privateKeyPem: config.privateKeyPem || '',
      publicKeyPem: config.publicKeyPem || '',
      keySize: config.keySize || 2048,
      algorithm: config.algorithm || 'rsa',
      curve: config.curve || 'secp256k1',
      enableLogging: config.enableLogging || false
    };

    // Generate or load keys
    if (this.config.privateKeyPem && this.config.publicKeyPem) {
      // Validate eagerly: bad PEM should throw at construction, not lazily on
      // first sign()/verify(). See L1 in 2026-04-27 audit.
      try {
        crypto.createPrivateKey(this.config.privateKeyPem);
      } catch (err: unknown) {
        throw new InvalidKeyError('private', err);
      }
      try {
        crypto.createPublicKey(this.config.publicKeyPem);
      } catch (err: unknown) {
        throw new InvalidKeyError('public', err);
      }
      this.privateKey = Buffer.from(this.config.privateKeyPem);
      this.publicKey = Buffer.from(this.config.publicKeyPem);
    } else {
      const keyPair = this.generateKeyPair();
      this.privateKey = Buffer.from(keyPair.privateKey);
      this.publicKey = Buffer.from(keyPair.publicKey);
    }

    // Initialization complete — enableLogging is a no-op retained for config compat.
  }

  /**
   * Generate a new key pair
   */
  private generateKeyPair(): { privateKey: string; publicKey: string } {
    if (this.config.algorithm === 'rsa') {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
        modulusLength: this.config.keySize,
        publicKeyEncoding: {
          type: 'spki',
          format: 'pem'
        },
        privateKeyEncoding: {
          type: 'pkcs8', 
          format: 'pem'
        }
      });

      return { privateKey, publicKey };
    } else {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', {
        namedCurve: this.config.curve,
        publicKeyEncoding: {
          type: 'spki',
          format: 'pem'
        },
        privateKeyEncoding: {
          type: 'pkcs8',
          format: 'pem'
        }
      });

      return { privateKey, publicKey };
    }
  }

  /**
   * Sign a message using the private key
   */
  sign(message: string): SignatureResult {
    try {
      const sign = crypto.createSign('SHA256');
      sign.update(message);
      const signature = sign.sign(this.privateKey, 'hex');

      return {
        signature,
        algorithm: 'SHA256',
        timestamp: Date.now()
      };
    } catch (error: unknown) {
      throw new Error(`Failed to sign message: ${error}`);
    }
  }

  /**
   * Verify a signature using a public key
   */
  static verify(message: string, signature: string, publicKey: string): VerificationResult {
    try {
      const verify = crypto.createVerify('SHA256');
      verify.update(message);
      const isValid = verify.verify(publicKey, signature, 'hex');

      if (!isValid) {
        return {
          isValid: false,
          error: 'Invalid signature'
        };
      }

      return {
        isValid: true,
        publicKey
      };
    } catch (error: unknown) {
      return {
        isValid: false,
        error: `Verification failed: ${error}`
      };
    }
  }

  /**
   * Get the public key in PEM format
   */
  getPublicKey(): string {
    return this.publicKey.toString('utf-8');
  }

  /**
   * Get the private key in PEM format (use with caution)
   */
  getPrivateKey(): string {
    return this.privateKey.toString('utf-8');
  }

  /**
   * Export the public key in JWK (JSON Web Key) format.
   * Uses Node.js crypto KeyObject export — requires Node 15.9+.
   */
  exportPublicKeyAsJWK(): crypto.JsonWebKey {
    const keyObj = crypto.createPublicKey(this.publicKey);
    return keyObj.export({ format: 'jwk' });
  }

  /**
   * Export the private key in JWK format (use with caution).
   */
  exportPrivateKeyAsJWK(): crypto.JsonWebKey {
    const keyObj = crypto.createPrivateKey(this.privateKey);
    return keyObj.export({ format: 'jwk' });
  }

  /**
   * Sign outgoing JOIN, LEAVE, and gossip payloads.
   *
   * The generic preserves the caller's payload type while adding signature
   * fields, so callers like `ClusterSecurity.signClusterPayload<T>` keep
   * their concrete types without a cast.
   */
  signClusterPayload<T extends object>(payload: T): T & SignedClusterPayload {
    const message = JSON.stringify(payload);
    const signatureResult = this.sign(message);

    return {
      ...payload,
      signature: signatureResult.signature,
      signedBy: this.getPublicKey(),
      signedAt: signatureResult.timestamp
    };
  }

  /**
   * Verify signatures before accepting messages
   */
  verifyClusterPayload(payload: { signature?: string; signedBy?: string; signedAt?: number; [key: string]: unknown }): boolean {
    if (!payload.signature || !payload.signedBy) {
      return false;
    }

    // Extract signature and reconstruct original payload
    const { signature, signedBy, signedAt: _signedAt, ...originalPayload } = payload;
    const message = JSON.stringify(originalPayload);

    const result = KeyManager.verify(message, signature!, signedBy!);
    return result.isValid;
  }

  /**
   * Generate HMAC for cluster-wide shared secrets
   */
  generateHMAC(message: string, secret: string): string {
    return crypto.createHmac('sha256', secret).update(message).digest('hex');
  }

  /**
   * Verify HMAC for cluster-wide shared secrets
   */
  verifyHMAC(message: string, hmac: string, secret: string): boolean {
    const expectedHmac = this.generateHMAC(message, secret);
    return crypto.timingSafeEqual(Buffer.from(hmac, 'hex'), Buffer.from(expectedHmac, 'hex'));
  }

  /**
   * Pin a certificate for a specific node (for certificate pinning)
   */
  private pinnedCertificates = new Map<string, string>();
  
  pinCertificate(nodeId: string, publicKey: string): void {
    this.pinnedCertificates.set(nodeId, publicKey);
  }

  /**
   * Check if a node's public key matches the pinned certificate
   */
  verifyPinnedCertificate(nodeId: string, publicKey: string): boolean {
    const pinnedKey = this.pinnedCertificates.get(nodeId);
    if (!pinnedKey) {
      return true; // No pinning requirement
    }
    
    return pinnedKey === publicKey;
  }

  /**
   * Get all pinned certificates
   */
  getPinnedCertificates(): Map<string, string> {
    return new Map(this.pinnedCertificates);
  }

  /**
   * Remove a pinned certificate
   */
  unpinCertificate(nodeId: string): boolean {
    return this.pinnedCertificates.delete(nodeId);
  }

  /**
   * Generate a secure random secret for cluster operations
   */
  static generateSecret(length = 32): string {
    return crypto.randomBytes(length).toString('hex');
  }

  /**
   * Derive a key from a password using PBKDF2
   */
  static deriveKey(password: string, salt: string, iterations = 100000): string {
    return crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256').toString('hex');
  }

  /**
   * Encrypt data using AES-256-GCM.
   *
   * Per-encryption salt (16 random bytes) is generated and persisted alongside
   * the ciphertext so the KDF can no longer be precomputed against a fixed
   * literal. See C1 in 2026-04-27 audit.
   */
  encrypt(data: string, key: string): EncryptedPayload {
    const iv = crypto.randomBytes(16);
    const salt = crypto.randomBytes(16);
    const keyBuffer = crypto.scryptSync(key, salt, 32);
    const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);

    let encrypted = cipher.update(data, 'utf8', 'hex');
    encrypted += cipher.final('hex');

    const tag = cipher.getAuthTag();

    return {
      encrypted,
      iv: iv.toString('hex'),
      tag: tag.toString('hex'),
      salt: salt.toString('hex'),
    };
  }

  /**
   * Decrypt data using AES-256-GCM.
   *
   * Requires the payload to carry a `salt` field (v0.3.4+ shape). Pre-v0.3.4
   * payloads without a `salt` field are rejected with
   * `MalformedEncryptedPayloadError`. The literal-`'salt'` legacy fallback was
   * removed in v0.4.0 (deprecated since v0.3.4); see the v0.4.0 migration guide
   * for the re-encrypt-on-read script.
   */
  decrypt(encryptedData: EncryptedPayload, key: string): string {
    if (!encryptedData.salt) {
      throw new MalformedEncryptedPayloadError(
        'missing required `salt` field (pre-v0.3.4 payload — re-encrypt to migrate)',
      );
    }
    const saltBuffer = Buffer.from(encryptedData.salt, 'hex');
    const keyBuffer = crypto.scryptSync(key, saltBuffer, 32);
    const iv = Buffer.from(encryptedData.iv, 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
    decipher.setAuthTag(Buffer.from(encryptedData.tag, 'hex'));

    let decrypted = decipher.update(encryptedData.encrypted, 'hex', 'utf8');
    decrypted += decipher.final('utf8');

    return decrypted;
  }
}
