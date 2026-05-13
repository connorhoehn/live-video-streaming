/**
 * Unit tests for `InMemoryTTLStore` — the reference impl of `Expirable<K>`
 * (U1, library-expansion-2). Drives the test plan in
 * `docs/specs/library-expansion-2/phases/U1-ttl.md`:
 *
 *   - setTTL (absolute / relative) → getTTL returns the absolute timestamp
 *   - clearTTL removes; subsequent getTTL returns null
 *   - isExpired true when now > expiresAtMs
 *   - expiredKeys yields only keys with expired TTL, sorted by expiry
 *   - Re-setTTL overwrites prior TTL
 *   - Empty store: expiredKeys yields nothing
 */

import { InMemoryTTLStore } from '../../../../src/persistence/ttl/InMemoryTTLStore';

/** Mutable virtual clock so we don't depend on real time. */
function makeClock(initial = 1_000): { now: () => number; set(t: number): void; advance(dt: number): void } {
  let t = initial;
  return {
    now: () => t,
    set(next: number): void {
      t = next;
    },
    advance(dt: number): void {
      t += dt;
    },
  };
}

describe('InMemoryTTLStore', () => {
  describe('setTTL / getTTL', () => {
    it('absolute spec: getTTL returns the supplied expiresAtMs', () => {
      const clock = makeClock(1_000);
      const store = new InMemoryTTLStore<string>({ now: clock.now });
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 5_000 });
      expect(store.getTTL('a')).toEqual({ expiresAtMs: 5_000 });
    });

    it('relative spec: getTTL returns now + ttlMs at call-time', () => {
      const clock = makeClock(1_000);
      const store = new InMemoryTTLStore<string>({ now: clock.now });
      store.setTTL('a', { kind: 'relative', ttlMs: 250 });
      expect(store.getTTL('a')).toEqual({ expiresAtMs: 1_250 });

      // Advancing the clock does NOT shift an already-set TTL — it was
      // resolved to absolute at setTTL time.
      clock.advance(10_000);
      expect(store.getTTL('a')).toEqual({ expiresAtMs: 1_250 });
    });

    it('getTTL returns null for unknown keys', () => {
      const store = new InMemoryTTLStore<string>();
      expect(store.getTTL('missing')).toBeNull();
    });

    it('re-setTTL overwrites the prior TTL', () => {
      const clock = makeClock(0);
      const store = new InMemoryTTLStore<string>({ now: clock.now });
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 500 });
      expect(store.getTTL('a')).toEqual({ expiresAtMs: 500 });

      // …and the index reflects the new expiry, not the old one.
      const expired100 = Array.from(store.expiredKeys(101));
      expect(expired100).toEqual([]); // not expired at 101 (new expiry is 500)
      const expired600 = Array.from(store.expiredKeys(600));
      expect(expired600).toEqual(['a']);
    });
  });

  describe('clearTTL', () => {
    it('removes the TTL; subsequent getTTL returns null', () => {
      const store = new InMemoryTTLStore<string>();
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 5_000 });
      store.clearTTL('a');
      expect(store.getTTL('a')).toBeNull();
    });

    it('cleared keys do not appear in expiredKeys', () => {
      const store = new InMemoryTTLStore<string>();
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });
      store.setTTL('b', { kind: 'absolute', expiresAtMs: 200 });
      store.clearTTL('a');
      const expired = Array.from(store.expiredKeys(1_000));
      expect(expired).toEqual(['b']);
    });

    it('is a no-op on unknown keys', () => {
      const store = new InMemoryTTLStore<string>();
      expect(() => store.clearTTL('missing')).not.toThrow();
    });
  });

  describe('isExpired', () => {
    it('returns true when now > expiresAtMs', () => {
      const store = new InMemoryTTLStore<string>();
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });
      expect(store.isExpired('a', 101)).toBe(true);
    });

    it('returns false when now == expiresAtMs (strict)', () => {
      const store = new InMemoryTTLStore<string>();
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });
      expect(store.isExpired('a', 100)).toBe(false);
    });

    it('returns false when now < expiresAtMs', () => {
      const store = new InMemoryTTLStore<string>();
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });
      expect(store.isExpired('a', 50)).toBe(false);
    });

    it('returns false for unknown keys (never set)', () => {
      const store = new InMemoryTTLStore<string>();
      expect(store.isExpired('missing', Number.MAX_SAFE_INTEGER)).toBe(false);
    });

    it('uses the injected clock when `now` is omitted', () => {
      const clock = makeClock(1_000);
      const store = new InMemoryTTLStore<string>({ now: clock.now });
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 999 });
      expect(store.isExpired('a')).toBe(true);
      clock.set(998);
      // Same key, but our clock is now BEFORE expiry — re-check should
      // reflect the clock advance.
      expect(store.isExpired('a')).toBe(false);
    });
  });

  describe('expiredKeys', () => {
    it('empty store yields nothing', () => {
      const store = new InMemoryTTLStore<string>();
      expect(Array.from(store.expiredKeys(Number.MAX_SAFE_INTEGER))).toEqual([]);
    });

    it('yields only keys with expired TTL, sorted by expiry', () => {
      const store = new InMemoryTTLStore<string>();
      store.setTTL('c', { kind: 'absolute', expiresAtMs: 30 });
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 10 });
      store.setTTL('b', { kind: 'absolute', expiresAtMs: 20 });
      store.setTTL('d', { kind: 'absolute', expiresAtMs: 1_000 });

      const expired = Array.from(store.expiredKeys(50));
      expect(expired).toEqual(['a', 'b', 'c']);
    });

    it('uses strict-greater semantics: now == expiresAtMs is NOT expired', () => {
      const store = new InMemoryTTLStore<string>();
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 100 });
      store.setTTL('b', { kind: 'absolute', expiresAtMs: 100 });
      expect(Array.from(store.expiredKeys(100))).toEqual([]);
      expect(Array.from(store.expiredKeys(101))).toEqual(['a', 'b']);
    });

    it('uses the injected clock when `now` is omitted', () => {
      const clock = makeClock(0);
      const store = new InMemoryTTLStore<string>({ now: clock.now });
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 50 });
      expect(Array.from(store.expiredKeys())).toEqual([]);
      clock.set(100);
      expect(Array.from(store.expiredKeys())).toEqual(['a']);
    });

    it('skips keys whose TTL was cleared between sweeps', () => {
      const store = new InMemoryTTLStore<string>();
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 10 });
      store.setTTL('b', { kind: 'absolute', expiresAtMs: 20 });
      store.clearTTL('a');
      expect(Array.from(store.expiredKeys(1_000))).toEqual(['b']);
    });

    it('reflects re-setTTL ordering changes', () => {
      const store = new InMemoryTTLStore<string>();
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 10 });
      store.setTTL('b', { kind: 'absolute', expiresAtMs: 20 });
      // Push 'a' past 'b'
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 30 });
      expect(Array.from(store.expiredKeys(25))).toEqual(['b']);
      expect(Array.from(store.expiredKeys(40))).toEqual(['b', 'a']);
    });

    it('handles many keys at the same expiresAtMs deterministically', () => {
      const store = new InMemoryTTLStore<string>();
      for (const k of ['a', 'b', 'c', 'd', 'e']) {
        store.setTTL(k, { kind: 'absolute', expiresAtMs: 100 });
      }
      const expired = Array.from(store.expiredKeys(101));
      // All five must appear; order within the equal-expiry band is by
      // setTTL sequence (insertion order), which here is alphabetical.
      expect(new Set(expired)).toEqual(new Set(['a', 'b', 'c', 'd', 'e']));
      expect(expired).toHaveLength(5);
    });
  });

  describe('default clock', () => {
    it('falls back to Date.now when `now` is not supplied', () => {
      const store = new InMemoryTTLStore<string>();
      // Set TTL to far in the past so the real clock makes it expired.
      store.setTTL('a', { kind: 'absolute', expiresAtMs: 0 });
      expect(store.isExpired('a')).toBe(true);
    });
  });

  describe('generic key type', () => {
    it('works with number keys', () => {
      const store = new InMemoryTTLStore<number>();
      store.setTTL(1, { kind: 'absolute', expiresAtMs: 100 });
      store.setTTL(2, { kind: 'absolute', expiresAtMs: 50 });
      const expired = Array.from(store.expiredKeys(75));
      expect(expired).toEqual([2]);
    });
  });
});
