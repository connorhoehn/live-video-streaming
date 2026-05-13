/**
 * U5 — Unit tests for `VersionedKVStoreCAS`.
 *
 * Covers each branch of the spec table:
 *   - CAS on absent key (expected=undefined / expected=defined)
 *   - CAS on present key (matching / mismatching)
 *   - `casVersion` matching / stale
 *   - Custom `valueEquals` honored
 *   - Sequential CAS converges to expected version count
 *   - Concurrent CAS interleaving — per-key serialization is enforced
 *   - Delete-on-match (`next === undefined`)
 *   - Underlying-store failure surfaces as `'unavailable'`
 */

import { VersionedKVStoreCAS } from '../../../../src/cluster/conditional/VersionedKVStoreCAS';
import type {
  VersionedValue,
} from '../../../../src/cluster/conditional/VersionedKVStoreCAS';
import { MemoryKVStore } from '../../../../src/persistence/kv/MemoryKVStore';
import type { KVStore } from '../../../../src/persistence/kv/KVStore';

const stringCompare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

function makeStore<V>(): MemoryKVStore<string, VersionedValue<V>> {
  return new MemoryKVStore<string, VersionedValue<V>>({
    compare: stringCompare,
  });
}

describe('VersionedKVStoreCAS — single-key CAS', () => {
  describe('cas() value-equality path', () => {
    it('absent key + expected=undefined → committed; new version 1', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      const r = await cas.cas('k1', undefined, 'v1');
      expect(r).toEqual({ kind: 'committed', value: 'v1', version: 1 });

      const persisted = await store.get('k1');
      expect(persisted).toEqual({ value: 'v1', version: 1 });
    });

    it('absent key + expected=defined → aborted/mismatch; nothing written', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      const r = await cas.cas('k1', 'someExpected', 'v1');
      expect(r).toEqual({
        kind: 'aborted',
        reason: 'mismatch',
        current: undefined,
        currentVersion: 0,
      });
      expect(await store.get('k1')).toBeUndefined();
    });

    it('present key matching expected → committed; version incremented', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      await cas.cas('k1', undefined, 'v1'); // version 1
      const r = await cas.cas('k1', 'v1', 'v2');
      expect(r).toEqual({ kind: 'committed', value: 'v2', version: 2 });
      expect(await store.get('k1')).toEqual({ value: 'v2', version: 2 });
    });

    it('present key mismatching expected → aborted; current value + version returned', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      await cas.cas('k1', undefined, 'v1'); // version 1
      const r = await cas.cas('k1', 'wrongExpected', 'v2');
      expect(r).toEqual({
        kind: 'aborted',
        reason: 'mismatch',
        current: 'v1',
        currentVersion: 1,
      });
      expect(await store.get('k1')).toEqual({ value: 'v1', version: 1 });
    });

    it('present key + expected=undefined → aborted/mismatch (refuses overwrite of present)', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      await cas.cas('k1', undefined, 'v1');
      const r = await cas.cas('k1', undefined, 'v2');
      expect(r).toEqual({
        kind: 'aborted',
        reason: 'mismatch',
        current: 'v1',
        currentVersion: 1,
      });
    });

    it('next=undefined on match → delete-on-match; version still bumped', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      await cas.cas('k1', undefined, 'v1'); // version 1
      const r = await cas.cas('k1', 'v1', undefined);
      expect(r).toEqual({ kind: 'committed', value: undefined, version: 2 });
      expect(await store.get('k1')).toBeUndefined();
    });
  });

  describe('cas() with deep object values', () => {
    it('default deep equality matches structurally identical objects regardless of key order', async () => {
      const store = makeStore<{ a: number; b: number }>();
      const cas = new VersionedKVStoreCAS<string, { a: number; b: number }>({
        store,
      });

      await cas.cas('k', undefined, { a: 1, b: 2 });
      // Different key insertion order; canonicalization makes them equal.
      const r = await cas.cas('k', { b: 2, a: 1 }, { a: 9, b: 9 });
      expect(r.kind).toBe('committed');
    });

    it('mismatch on nested object difference → aborted', async () => {
      const store = makeStore<{ a: number[] }>();
      const cas = new VersionedKVStoreCAS<string, { a: number[] }>({ store });

      await cas.cas('k', undefined, { a: [1, 2, 3] });
      const r = await cas.cas('k', { a: [1, 2] }, { a: [9] });
      expect(r.kind).toBe('aborted');
      if (r.kind === 'aborted') {
        expect(r.reason).toBe('mismatch');
        expect(r.current).toEqual({ a: [1, 2, 3] });
      }
    });
  });

  describe('casVersion()', () => {
    it('matching expectedVersion → committed, version incremented', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      await cas.cas('k1', undefined, 'v1'); // version 1
      const r = await cas.casVersion('k1', 1, 'v2');
      expect(r).toEqual({ kind: 'committed', value: 'v2', version: 2 });
    });

    it('expectedVersion=0 on absent key → committed, version 1', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      const r = await cas.casVersion('k1', 0, 'v1');
      expect(r).toEqual({ kind: 'committed', value: 'v1', version: 1 });
    });

    it('stale expectedVersion → aborted/mismatch; current state returned', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      await cas.cas('k1', undefined, 'v1'); // version 1
      await cas.cas('k1', 'v1', 'v2'); // version 2

      const r = await cas.casVersion('k1', 1, 'v3');
      expect(r).toEqual({
        kind: 'aborted',
        reason: 'mismatch',
        current: 'v2',
        currentVersion: 2,
      });
    });

    it('expectedVersion mismatch on absent key (expectedVersion>0) → aborted/mismatch', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      const r = await cas.casVersion('k1', 5, 'v1');
      expect(r).toEqual({
        kind: 'aborted',
        reason: 'mismatch',
        current: undefined,
        currentVersion: 0,
      });
    });

    it('next=undefined deletes on version match', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({ store });

      await cas.cas('k1', undefined, 'v1');
      const r = await cas.casVersion('k1', 1, undefined);
      expect(r).toEqual({ kind: 'committed', value: undefined, version: 2 });
      expect(await store.get('k1')).toBeUndefined();
    });
  });

  describe('custom valueEquals', () => {
    it('case-insensitive string compare honored', async () => {
      const store = makeStore<string>();
      const cas = new VersionedKVStoreCAS<string, string>({
        store,
        valueEquals: (a, b) => a.toLowerCase() === b.toLowerCase(),
      });

      await cas.cas('k1', undefined, 'Hello');
      const r = await cas.cas('k1', 'HELLO', 'World');
      expect(r.kind).toBe('committed');
    });

    it('strict-reference equality rejects deep-equal-but-different-ref values', async () => {
      const store = makeStore<{ a: number }>();
      const cas = new VersionedKVStoreCAS<string, { a: number }>({
        store,
        valueEquals: (a, b) => a === b,
      });

      const v1 = { a: 1 };
      await cas.cas('k', undefined, v1);
      // Different object literal — same shape, different reference.
      const r = await cas.cas('k', { a: 1 }, { a: 2 });
      expect(r.kind).toBe('aborted');
    });
  });

  describe('sequential convergence', () => {
    it('100 sequential casVersion calls land at version 100 with the expected final value', async () => {
      const store = makeStore<number>();
      const cas = new VersionedKVStoreCAS<string, number>({ store });

      let v = 0;
      let lastVersion = 0;
      for (let i = 0; i < 100; i++) {
        const r = await cas.casVersion('k', lastVersion, v + 1);
        expect(r.kind).toBe('committed');
        if (r.kind === 'committed') {
          v = r.value as number;
          lastVersion = r.version;
        }
      }
      expect(lastVersion).toBe(100);
      expect(v).toBe(100);
      expect(await store.get('k')).toEqual({ value: 100, version: 100 });
    });
  });

  describe('per-key serialization (concurrent CAS)', () => {
    it('100 concurrent casVersion calls — exactly one wins per generation', async () => {
      // Strategy: every caller reads via casVersion(0, ...). With per-key
      // serialization, the FIRST one observes version 0 and commits;
      // the rest observe version 1+ and abort. With NO serialization,
      // multiple would overlap their read-modify-write windows and
      // both succeed.
      const store = makeStore<number>();
      const cas = new VersionedKVStoreCAS<string, number>({ store });

      const tasks = Array.from({ length: 100 }, (_, i) =>
        cas.casVersion('k', 0, i),
      );
      const results = await Promise.all(tasks);

      const committed = results.filter((r) => r.kind === 'committed');
      const aborted = results.filter((r) => r.kind === 'aborted');

      expect(committed).toHaveLength(1);
      expect(aborted).toHaveLength(99);
      const final = await store.get('k');
      expect(final?.version).toBe(1);
    });

    it('serialization is per-key — different keys do not block each other', async () => {
      const store = makeStore<number>();
      const cas = new VersionedKVStoreCAS<string, number>({ store });

      // Each key gets one initial CAS. All should succeed.
      const keys = Array.from({ length: 50 }, (_, i) => `k${i}`);
      const results = await Promise.all(
        keys.map((k) => cas.casVersion(k, 0, 1)),
      );
      expect(results.every((r) => r.kind === 'committed')).toBe(true);
    });

    it('chained CASes on the same key with version threading all commit in order', async () => {
      // Each task waits for its predecessor and uses the predecessor's
      // returned version. Tests that a tight sequential chain works
      // through the per-key queue.
      const store = makeStore<number>();
      const cas = new VersionedKVStoreCAS<string, number>({ store });

      let prev = cas.casVersion('k', 0, 0);
      for (let i = 1; i < 10; i++) {
        prev = prev.then((r) => {
          if (r.kind !== 'committed') throw new Error('unexpected abort');
          return cas.casVersion('k', r.version, i);
        });
      }
      const last = await prev;
      expect(last.kind).toBe('committed');
      if (last.kind === 'committed') {
        expect(last.version).toBe(10);
        expect(last.value).toBe(9);
      }
    });
  });

  describe('underlying store failure', () => {
    it('write rejection surfaces as aborted/unavailable', async () => {
      // Wrap a working store with one that rejects on `put`.
      const inner = makeStore<string>();
      const failing: KVStore<string, VersionedValue<string>> = {
        get: (k) => inner.get(k),
        put: () => Promise.reject(new Error('disk full')),
        delete: (k) => inner.delete(k),
        scan: (o) => inner.scan(o),
        scanReverse: (o) => inner.scanReverse(o),
        size: () => inner.size(),
        snapshot: () => inner.snapshot(),
        restore: (s) => inner.restore(s),
      };

      const cas = new VersionedKVStoreCAS<string, string>({ store: failing });
      const r = await cas.cas('k1', undefined, 'v1');
      expect(r).toEqual({
        kind: 'aborted',
        reason: 'unavailable',
        current: undefined,
        currentVersion: 0,
      });
    });
  });
});
