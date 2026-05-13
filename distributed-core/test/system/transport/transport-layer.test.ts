import { describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { Encryption } from '../../../src/transport/Encryption';
import { MessageCache } from '../../../src/transport/MessageCache';
import { RetryManager } from '../../../src/transport/RetryManager';

describe('Transport Layer Integration', () => {
  describe('encrypted communication', () => {
    let enc: Encryption;

    beforeEach(async () => {
      enc = new Encryption({ enableKeyRotation: false });
      await enc.initialize();
    });

    it('should encrypt and decrypt messages between nodes', () => {
      const plaintext = 'hello-world-payload';
      const ct = enc.encrypt(plaintext);
      expect(ct.algorithm).toBe('aes-256-gcm');
      expect(ct.data.toString('utf8')).not.toBe(plaintext);

      const pt = enc.decrypt(ct);
      expect(pt.toString('utf8')).toBe(plaintext);
    });

    it('should derive a key from a password+salt (key-exchange primitive)', async () => {
      const salt = Buffer.alloc(16, 1);
      const k1 = await enc.deriveKey('shared-secret', salt);
      const k2 = await enc.deriveKey('shared-secret', salt);
      expect(k1.equals(k2)).toBe(true);
      expect(k1.length).toBe(32); // default keySize
    });

    it('should reject messages encrypted under an unknown key version', () => {
      const ct = enc.encrypt('payload');
      // Tamper with the key version so decrypt cannot find a matching key
      const tampered = { ...ct, keyVersion: ct.keyVersion + 999 };
      expect(() => enc.decrypt(tampered)).toThrow(/Key version .* not found/);
    });

    it('should reject messages with a tampered authentication tag (invalid keys/integrity)', () => {
      const ct = enc.encrypt('payload');
      const badTag = Buffer.from(ct.tag);
      badTag[0] ^= 0xff;
      expect(() => enc.decrypt({ ...ct, tag: badTag })).toThrow();
    });
  });

  describe('message caching', () => {
    it('should cache message IDs and report them as seen', () => {
      const cache = new MessageCache({ ttlMs: 60_000 });
      cache.add('m1');
      cache.add('m2');
      expect(cache.has('m1')).toBe(true);
      expect(cache.has('m2')).toBe(true);
      expect(cache.has('m3')).toBe(false);
      expect(cache.size()).toBe(2);
    });

    it('should evict old cached messages once their TTL expires', async () => {
      const cache = new MessageCache({ ttlMs: 10 });
      cache.add('m1');
      expect(cache.has('m1')).toBe(true);
      await new Promise((r) => setTimeout(r, 25));
      expect(cache.has('m1')).toBe(false);
      expect(cache.size()).toBe(0);
    });
  });

  describe('network reliability', () => {
    it('should retry failed transmissions and eventually succeed', async () => {
      const retry = new RetryManager({
        maxRetries: 3,
        baseDelay: 1,
        maxDelay: 5,
        jitter: false,
        enableLogging: false,
      });

      let attempts = 0;
      const result = await retry.execute(async () => {
        attempts++;
        if (attempts < 3) throw new Error('transient');
        return 'ok';
      });

      expect(result).toBe('ok');
      expect(attempts).toBe(3);
    });

    it('should surface a final failure once retries are exhausted (message-loss budget)', async () => {
      const retry = new RetryManager({
        maxRetries: 2,
        baseDelay: 1,
        maxDelay: 2,
        jitter: false,
        enableLogging: false,
      });

      let attempts = 0;
      await expect(
        retry.execute(async () => {
          attempts++;
          throw new Error('always-fails');
        }),
      ).rejects.toThrow('always-fails');
      expect(attempts).toBe(3); // initial + 2 retries
    });

    // Network-congestion handling is a property of the live transport
    // adapters (TCP/WebSocket back-pressure, batcher flush behaviour) and
    // requires a multi-node socket fixture exercising flow-control. The
    // unit-level pieces (CircuitBreaker, MessageBatcher) have their own
    // tests; what is missing is an end-to-end congestion harness.
    //
    // Intentionally skipped (accept-gap, 2026-05-01): socket-level
    // back-pressure testing requires an OS-level fixture (real ports +
    // OS buffer pressure) we don't ship in-tree. Logical-layer coverage
    // exists in `test/unit/transport/*` (adapters) and
    // `test/unit/transport/message-batcher-*`. Build a real fixture only
    // if a concrete congestion bug surfaces. See
    // `docs/audits/2026-05-01-skip-triage.md`.
    describe.skip('congestion handling (intentionally skipped — accept-gap)', () => {
      it('should handle network congestion', () => {});
    });
  });
});
