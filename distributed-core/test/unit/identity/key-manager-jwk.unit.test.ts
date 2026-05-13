import crypto from 'crypto';
import { KeyManager } from '../../../src/identity/KeyManager';

describe('KeyManager JWK Export', () => {
  let rsaKeyManager: KeyManager;
  let ecKeyManager: KeyManager;

  beforeAll(() => {
    rsaKeyManager = new KeyManager({
      algorithm: 'rsa',
      keySize: 2048,
      enableLogging: false,
    });
    ecKeyManager = new KeyManager({
      algorithm: 'ec',
      curve: 'secp256k1',
      enableLogging: false,
    });
  });

  describe('RSA key JWK export', () => {
    it('should export public key with kty, n, and e fields', () => {
      const jwk = rsaKeyManager.exportPublicKeyAsJWK();

      expect(jwk.kty).toBe('RSA');
      expect(jwk.n).toBeDefined();
      expect(jwk.e).toBeDefined();
      // Public key must not contain private components
      expect(jwk.d).toBeUndefined();
      expect(jwk.p).toBeUndefined();
      expect(jwk.q).toBeUndefined();
      expect(jwk.dp).toBeUndefined();
      expect(jwk.dq).toBeUndefined();
      expect(jwk.qi).toBeUndefined();
    });

    it('should export private key with private components (d, p, q, etc.)', () => {
      const jwk = rsaKeyManager.exportPrivateKeyAsJWK();

      expect(jwk.kty).toBe('RSA');
      expect(jwk.n).toBeDefined();
      expect(jwk.e).toBeDefined();
      expect(jwk.d).toBeDefined();
      expect(jwk.p).toBeDefined();
      expect(jwk.q).toBeDefined();
      expect(jwk.dp).toBeDefined();
      expect(jwk.dq).toBeDefined();
      expect(jwk.qi).toBeDefined();
    });
  });

  describe('EC key JWK export', () => {
    it('should export public key with kty, crv, x, and y fields', () => {
      const jwk = ecKeyManager.exportPublicKeyAsJWK();

      expect(jwk.kty).toBe('EC');
      expect(jwk.crv).toBe('secp256k1');
      expect(jwk.x).toBeDefined();
      expect(jwk.y).toBeDefined();
      // Public key must not contain the private scalar
      expect(jwk.d).toBeUndefined();
    });

    it('should export private key with private scalar (d field)', () => {
      const jwk = ecKeyManager.exportPrivateKeyAsJWK();

      expect(jwk.kty).toBe('EC');
      expect(jwk.crv).toBe('secp256k1');
      expect(jwk.x).toBeDefined();
      expect(jwk.y).toBeDefined();
      expect(jwk.d).toBeDefined();
    });
  });

  describe('JWK round-trip', () => {
    it('should round-trip RSA public key JWK back to PEM', () => {
      const jwk = rsaKeyManager.exportPublicKeyAsJWK();
      const restored = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      const restoredPem = restored.export({ type: 'spki', format: 'pem' }) as string;

      expect(restoredPem).toBe(rsaKeyManager.getPublicKey());
    });

    it('should round-trip EC public key JWK back to PEM', () => {
      const jwk = ecKeyManager.exportPublicKeyAsJWK();
      const restored = crypto.createPublicKey({ key: jwk, format: 'jwk' });
      const restoredPem = restored.export({ type: 'spki', format: 'pem' }) as string;

      expect(restoredPem).toBe(ecKeyManager.getPublicKey());
    });
  });
});
