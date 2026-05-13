/**
 * Coverage-gap tests for MessageAuth (src/transport/MessageAuth.ts).
 * The existing test suite covers signMessage/verifyMessage main paths.
 * This file covers:
 *
 *   - generateNewKey() (lines 78-83)
 *   - addKey() — size validation error (line 91) + success (lines 94-95)
 *   - verifyMessage verification-error event (lines 227-228)
 *   - generateHMAC() — key not found (line 257) + success
 *   - verifyHMAC() — key not found (lines 270-271) + success
 *   - generateNonce() (lines 281-282)
 *   - isNonceUsed() (lines 287-291)
 *   - markNonceUsed() (lines 297-307)
 *   - removeOldKeys() (lines 327-332)
 *   - cleanupOldNonces() via fake timer (lines 351-363)
 */

import { MessageAuth } from '../../../src/transport/MessageAuth';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeAuth(opts: ConstructorParameters<typeof MessageAuth>[0] = {}): MessageAuth {
  return new MessageAuth({ enableReplayProtection: true, ...opts });
}

function makeInitialized(opts: ConstructorParameters<typeof MessageAuth>[0] = {}): MessageAuth {
  const auth = makeAuth(opts);
  auth.initialize();
  return auth;
}

const KEY_SIZE = 32; // default

// ---------------------------------------------------------------------------
// generateNewKey
// ---------------------------------------------------------------------------

describe('MessageAuth — generateNewKey()', () => {
  it('returns an incremented key version', () => {
    const auth = makeInitialized();
    const prevVersion = auth.getCurrentKeyVersion();
    const newVersion = auth.generateNewKey();
    expect(newVersion).toBe(prevVersion + 1);
    expect(auth.getCurrentKeyVersion()).toBe(newVersion);
  });

  it('emits "key-generated" event', () => {
    const auth = makeInitialized();
    const events: any[] = [];
    auth.on('key-generated', (e) => events.push(e));
    auth.generateNewKey();
    expect(events).toHaveLength(1);
    expect(events[0].keyVersion).toBe(auth.getCurrentKeyVersion());
  });
});

// ---------------------------------------------------------------------------
// addKey
// ---------------------------------------------------------------------------

describe('MessageAuth — addKey()', () => {
  it('throws when key length does not match keySize', () => {
    const auth = makeAuth();
    expect(() => auth.addKey(2, Buffer.alloc(16))).toThrow(`Key must be ${KEY_SIZE} bytes`);
  });

  it('adds the key and emits "key-added"', () => {
    const auth = makeAuth();
    const events: any[] = [];
    auth.on('key-added', (e) => events.push(e));
    const key = Buffer.alloc(KEY_SIZE, 0xab);
    auth.addKey(5, key);
    expect(events).toHaveLength(1);
    expect(events[0].keyVersion).toBe(5);
  });
});

// ---------------------------------------------------------------------------
// verifyMessage — verification-error event
// ---------------------------------------------------------------------------

describe('MessageAuth — verifyMessage verification-error', () => {
  it('emits verification-error and returns false when verification throws', () => {
    const auth = makeInitialized();
    const errors: any[] = [];
    auth.on('verification-error', (e) => errors.push(e));

    // Pass an invalid signature buffer (wrong length) to trigger a crypto error
    const bad: any = {
      data: Buffer.from('hello'),
      signature: Buffer.alloc(1), // wrong size — timingSafeEqual will throw
      timestamp: Date.now(),
      nonce: Buffer.alloc(0),
      algorithm: 'hmac-sha256',
      keyVersion: 1,
    };

    const result = auth.verifyMessage(bad);
    expect(result).toBe(false);
    expect(errors).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// generateHMAC
// ---------------------------------------------------------------------------

describe('MessageAuth — generateHMAC()', () => {
  it('throws when the specified key version does not exist', () => {
    const auth = makeInitialized();
    expect(() => auth.generateHMAC(Buffer.from('data'), 999)).toThrow('Key version 999 not found');
  });

  it('returns a buffer using the current key version by default', () => {
    const auth = makeInitialized();
    const hmac = auth.generateHMAC(Buffer.from('hello'));
    expect(hmac).toBeInstanceOf(Buffer);
    expect(hmac.length).toBeGreaterThan(0);
  });

  it('uses specified key version when provided', () => {
    const auth = makeInitialized();
    const key = Buffer.alloc(KEY_SIZE, 0xcc);
    auth.addKey(7, key);
    const hmac = auth.generateHMAC(Buffer.from('test'), 7);
    expect(hmac).toBeInstanceOf(Buffer);
  });
});

// ---------------------------------------------------------------------------
// verifyHMAC
// ---------------------------------------------------------------------------

describe('MessageAuth — verifyHMAC()', () => {
  it('returns false when the specified key version does not exist', () => {
    const auth = makeInitialized();
    const sig = Buffer.alloc(32);
    expect(auth.verifyHMAC(Buffer.from('data'), sig, 999)).toBe(false);
  });

  it('returns true for a valid HMAC', () => {
    const auth = makeInitialized();
    const data = Buffer.from('payload');
    const hmac = auth.generateHMAC(data);
    expect(auth.verifyHMAC(data, hmac)).toBe(true);
  });

  it('returns false for a tampered HMAC', () => {
    const auth = makeInitialized();
    const data = Buffer.from('payload');
    const hmac = auth.generateHMAC(data);
    hmac[0] ^= 0xff; // flip bits
    expect(auth.verifyHMAC(data, hmac)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// generateNonce
// ---------------------------------------------------------------------------

describe('MessageAuth — generateNonce()', () => {
  it('returns a buffer of the configured nonce size', () => {
    const auth = makeAuth({ nonceSize: 24 });
    const nonce = auth.generateNonce();
    expect(nonce).toBeInstanceOf(Buffer);
    expect(nonce.length).toBe(24);
  });
});

// ---------------------------------------------------------------------------
// isNonceUsed / markNonceUsed
// ---------------------------------------------------------------------------

describe('MessageAuth — nonce tracking', () => {
  it('isNonceUsed returns false for an unseen nonce', () => {
    const auth = makeAuth();
    const nonce = auth.generateNonce();
    expect(auth.isNonceUsed(nonce)).toBe(false);
  });

  it('isNonceUsed returns true after markNonceUsed', () => {
    const auth = makeAuth();
    const nonce = auth.generateNonce();
    auth.markNonceUsed(nonce);
    expect(auth.isNonceUsed(nonce)).toBe(true);
  });

  it('isNonceUsed returns false when enableReplayProtection=false', () => {
    const auth = makeAuth({ enableReplayProtection: false });
    const nonce = Buffer.from('any');
    expect(auth.isNonceUsed(nonce)).toBe(false);
  });

  it('markNonceUsed is a no-op when enableReplayProtection=false', () => {
    const auth = makeAuth({ enableReplayProtection: false });
    expect(() => auth.markNonceUsed(Buffer.from('nonce'))).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// removeOldKeys
// ---------------------------------------------------------------------------

describe('MessageAuth — removeOldKeys()', () => {
  it('removes versions older than the kept count and emits key-removed', () => {
    const auth = makeInitialized(); // version 1
    auth.generateNewKey();          // version 2
    auth.generateNewKey();          // version 3
    auth.generateNewKey();          // version 4

    const removed: any[] = [];
    auth.on('key-removed', (e) => removed.push(e));

    auth.removeOldKeys(2); // keep latest 2 (v3, v4); remove v1, v2
    expect(removed.length).toBe(2);
    expect(auth.getAvailableKeyVersions()).toHaveLength(2);
  });

  it('is a no-op when there are fewer keys than the keep count', () => {
    const auth = makeInitialized(); // only version 1
    const removed: any[] = [];
    auth.on('key-removed', (e) => removed.push(e));
    auth.removeOldKeys(5);
    expect(removed).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// cleanupOldNonces via fake timer
// ---------------------------------------------------------------------------

describe('MessageAuth — cleanupOldNonces() via timer', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('emits "nonces-cleaned" and removes expired nonces', () => {
    const auth = makeAuth({ maxNonceAge: 1, enableReplayProtection: true }); // 1s max age
    const nonce = auth.generateNonce();
    // Mark nonce as used with an old timestamp (2 seconds ago)
    auth.markNonceUsed(nonce, Date.now() - 2000);

    const cleanedEvents: any[] = [];
    auth.on('nonces-cleaned', (e) => cleanedEvents.push(e));

    // Advance timer past the cleanup interval (60s)
    jest.advanceTimersByTime(65000);

    expect(cleanedEvents.length).toBeGreaterThan(0);
    expect(cleanedEvents[0].removedCount).toBeGreaterThan(0);
    // Nonce should no longer be tracked
    expect(auth.isNonceUsed(nonce)).toBe(false);
  });
});
