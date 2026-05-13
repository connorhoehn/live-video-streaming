/**
 * Unit tests for `RateLimiter` — token-bucket rate limiter.
 *
 * Uses a high burstLimit to test the "allowed" path deterministically without
 * mocking Date.now(), relying on the fact that a fresh bucket starts full.
 *
 * Covers:
 *   - check(): fresh bucket is allowed, remaining decrements, exhausted bucket denied
 *   - check(): retryAfter and resetAt present on denial
 *   - check(): separate keys are independent
 *   - reset(): restores bucket to full
 *   - getBucketCount(): tracks distinct keys
 *   - getStats(): returns token floor + lastRefillAt, null for unknown key
 *   - burstLimit defaults to maxRequests
 *   - burstLimit higher than maxRequests allows burst
 */

import { RateLimiter } from '../../../src/common/RateLimiter';

describe('RateLimiter', () => {
  // ─── check() — allowed path ──────────────────────────────────────────

  it('allows the first request on a fresh key', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000 });
    expect(rl.check('k1').allowed).toBe(true);
  });

  it('remaining decrements by 1 on each allowed request', () => {
    const rl = new RateLimiter({ maxRequests: 5, windowMs: 1000 });
    const r1 = rl.check('k1');
    const r2 = rl.check('k1');
    expect(r1.remaining).toBe(4);
    expect(r2.remaining).toBe(3);
  });

  it('allowed result has no retryAfter field', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000 });
    const result = rl.check('k1');
    expect(result.retryAfter).toBeUndefined();
  });

  it('allowed result has a resetAt greater than or equal to now', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000 });
    const before = Date.now();
    const result = rl.check('k1');
    expect(result.resetAt).toBeGreaterThanOrEqual(before);
  });

  // ─── check() — exhausted path ────────────────────────────────────────

  it('denies requests after the burstLimit is exhausted', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000, burstLimit: 3 });
    rl.check('k1');
    rl.check('k1');
    rl.check('k1');
    expect(rl.check('k1').allowed).toBe(false);
  });

  it('denied result has remaining === 0', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000, burstLimit: 1 });
    rl.check('k1');
    expect(rl.check('k1').remaining).toBe(0);
  });

  it('denied result has retryAfter > 0', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000, burstLimit: 1 });
    rl.check('k1');
    const result = rl.check('k1');
    expect(result.retryAfter).toBeGreaterThan(0);
  });

  it('denied result has resetAt > now', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000, burstLimit: 1 });
    rl.check('k1');
    const now = Date.now();
    const result = rl.check('k1');
    expect(result.resetAt).toBeGreaterThan(now);
  });

  // ─── key isolation ───────────────────────────────────────────────────

  it('separate keys are independent', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000, burstLimit: 1 });
    rl.check('a');
    expect(rl.check('a').allowed).toBe(false);
    expect(rl.check('b').allowed).toBe(true);
  });

  // ─── reset() ────────────────────────────────────────────────────────

  it('reset() re-allows a previously exhausted key', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000, burstLimit: 1 });
    rl.check('k1');
    expect(rl.check('k1').allowed).toBe(false);
    rl.reset('k1');
    expect(rl.check('k1').allowed).toBe(true);
  });

  it('reset() on an unknown key is a no-op', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000 });
    expect(() => rl.reset('ghost')).not.toThrow();
  });

  // ─── getBucketCount() ────────────────────────────────────────────────

  it('getBucketCount() returns 0 before any check', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000 });
    expect(rl.getBucketCount()).toBe(0);
  });

  it('getBucketCount() increments per distinct key', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000 });
    rl.check('a');
    rl.check('b');
    rl.check('b'); // same key, no new bucket
    expect(rl.getBucketCount()).toBe(2);
  });

  it('getBucketCount() decrements after reset()', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000 });
    rl.check('a');
    rl.check('b');
    rl.reset('a');
    expect(rl.getBucketCount()).toBe(1);
  });

  // ─── getStats() ──────────────────────────────────────────────────────

  it('getStats() returns null for an unknown key', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000 });
    expect(rl.getStats('ghost')).toBeNull();
  });

  it('getStats() returns token floor and lastRefillAt after a check', () => {
    const rl = new RateLimiter({ maxRequests: 10, windowMs: 1000 });
    rl.check('k1');
    const stats = rl.getStats('k1');
    expect(stats).not.toBeNull();
    expect(stats!.tokens).toBe(9); // burstLimit(10) - 1
    expect(stats!.lastRefillAt).toBeGreaterThan(0);
  });

  // ─── burstLimit defaults ─────────────────────────────────────────────

  it('burstLimit defaults to maxRequests when not specified', () => {
    const rl = new RateLimiter({ maxRequests: 3, windowMs: 1000 });
    rl.check('k1');
    rl.check('k1');
    rl.check('k1');
    expect(rl.check('k1').allowed).toBe(false);
  });

  it('burstLimit higher than maxRequests allows initial burst', () => {
    const rl = new RateLimiter({ maxRequests: 2, windowMs: 1000, burstLimit: 5 });
    // Should allow 5 in quick succession (burst capacity)
    for (let i = 0; i < 5; i++) {
      expect(rl.check('k1').allowed).toBe(true);
    }
    expect(rl.check('k1').allowed).toBe(false);
  });
});
