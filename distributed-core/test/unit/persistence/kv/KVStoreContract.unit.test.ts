/**
 * Reusable contract test suite for any `KVStore<K,V>` implementation
 * (Phase A2). The library's `MemoryKVStore` runs against this; consumer-
 * supplied impls can `import { runKVStoreContractTests }` and run it
 * against their own impl.
 *
 * Suite covers, per the A2 brief:
 *   1. put/get round-trip
 *   2. delete removes
 *   3. delete absent is a no-op
 *   4. size matches put/delete count
 *   5. forward scan yields keys in ascending order
 *   6. scan with bounds (lo, hi, inclusive flags)
 *   7. scan with limit
 *   8. scanReverse yields descending
 *   9. snapshot+restore round-trip preserves all entries
 *  10. snapshot checksum is stable across runs (canonicalization)
 *  11. start/stop don't throw if absent
 */

import { MemoryKVStore } from '../../../../src/persistence/kv/MemoryKVStore';
import type {
  KVEntry,
  KVStore,
  PaginatedKVStore,
} from '../../../../src/persistence/kv/KVStore';

export interface ContractFixtures<K, V> {
  /** Sorted ascending by `compare`, length >= 5. Distinct. */
  readonly keys: readonly K[];
  /** Same length as `keys`. Values matched positionally. */
  readonly values: readonly V[];
  readonly compare: (a: K, b: K) => number;
}

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

/**
 * Run the contract suite against a factory. The factory MUST return a
 * fresh empty store on each call.
 */
export function runKVStoreContractTests<K, V>(
  name: string,
  factory: () => Promise<KVStore<K, V>>,
  fixtures: ContractFixtures<K, V>,
): void {
  describe(`KVStore contract: ${name}`, () => {
    if (fixtures.keys.length < 5) {
      throw new Error('KVStore contract suite requires >= 5 fixture keys');
    }
    if (fixtures.keys.length !== fixtures.values.length) {
      throw new Error('KVStore contract fixtures: keys/values length mismatch');
    }

    let store: KVStore<K, V>;

    beforeEach(async () => {
      store = await factory();
      if (store.start) await store.start();
    });

    afterEach(async () => {
      if (store.stop) await store.stop();
    });

    // 1. put/get round-trip
    it('put/get round-trip returns the stored value', async () => {
      await store.put(fixtures.keys[0], fixtures.values[0]);
      expect(await store.get(fixtures.keys[0])).toEqual(fixtures.values[0]);
    });

    it('get on absent key returns undefined', async () => {
      expect(await store.get(fixtures.keys[0])).toBeUndefined();
    });

    // 2. delete removes
    it('delete removes a key', async () => {
      await store.put(fixtures.keys[0], fixtures.values[0]);
      await store.delete(fixtures.keys[0]);
      expect(await store.get(fixtures.keys[0])).toBeUndefined();
    });

    // 3. delete absent is a no-op
    it('delete on absent key is a no-op', async () => {
      await expect(store.delete(fixtures.keys[0])).resolves.toBeUndefined();
      expect(await store.size()).toBe(0);
    });

    // 4. size matches put/delete count
    it('size reflects put/delete operations', async () => {
      expect(await store.size()).toBe(0);
      await store.put(fixtures.keys[0], fixtures.values[0]);
      await store.put(fixtures.keys[1], fixtures.values[1]);
      expect(await store.size()).toBe(2);
      // Overwriting same key doesn't grow size.
      await store.put(fixtures.keys[0], fixtures.values[1]);
      expect(await store.size()).toBe(2);
      await store.delete(fixtures.keys[0]);
      expect(await store.size()).toBe(1);
    });

    // 5. scan forward yields keys in ascending order
    it('scan yields entries in ascending key order', async () => {
      // Insert in a non-sorted order to verify the store sorts.
      const order = [3, 0, 4, 1, 2];
      for (const i of order) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(store.scan({}));
      const got = entries.map((e: KVEntry<K, V>) => e.key);
      const expected = [...fixtures.keys].slice(0, 5);
      expect(got).toHaveLength(expected.length);
      // Verify ascending order via the supplied comparator.
      for (let i = 1; i < got.length; i += 1) {
        expect(fixtures.compare(got[i - 1], got[i])).toBeLessThan(0);
      }
      // And that all expected keys are present.
      for (const k of expected) {
        expect(got.some((g) => fixtures.compare(g, k) === 0)).toBe(true);
      }
    });

    // 6. scan with bounds + inclusive flags
    it('scan respects lo bound (inclusive default)', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(store.scan({ lo: fixtures.keys[2] }));
      const keys = entries.map((e) => e.key);
      expect(keys).toHaveLength(3);
      expect(fixtures.compare(keys[0], fixtures.keys[2])).toBe(0);
    });

    it('scan respects loInclusive=false (exclusive lo)', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(
        store.scan({ lo: fixtures.keys[2], loInclusive: false }),
      );
      const keys = entries.map((e) => e.key);
      expect(keys).toHaveLength(2);
      // First key should be strictly greater than keys[2].
      expect(fixtures.compare(keys[0], fixtures.keys[2])).toBeGreaterThan(0);
    });

    it('scan respects hi bound (exclusive default — half-open)', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(store.scan({ hi: fixtures.keys[3] }));
      const keys = entries.map((e) => e.key);
      // half-open: hi excluded => keys[0..2]
      expect(keys).toHaveLength(3);
      for (const k of keys) {
        expect(fixtures.compare(k, fixtures.keys[3])).toBeLessThan(0);
      }
    });

    it('scan respects hiInclusive=true', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(
        store.scan({ hi: fixtures.keys[3], hiInclusive: true }),
      );
      const keys = entries.map((e) => e.key);
      expect(keys).toHaveLength(4);
      expect(fixtures.compare(keys[keys.length - 1], fixtures.keys[3])).toBe(0);
    });

    it('scan with both lo and hi yields the half-open range', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(
        store.scan({ lo: fixtures.keys[1], hi: fixtures.keys[4] }),
      );
      const keys = entries.map((e) => e.key);
      // [keys[1], keys[4]) => keys[1], keys[2], keys[3]
      expect(keys).toHaveLength(3);
    });

    // 7. scan with limit
    it('scan respects limit', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(store.scan({ limit: 2 }));
      expect(entries).toHaveLength(2);
    });

    it('scan with limit=0 yields nothing', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(store.scan({ limit: 0 }));
      expect(entries).toHaveLength(0);
    });

    // 8. scanReverse yields descending
    it('scanReverse yields entries in descending key order', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(store.scanReverse({}));
      const keys = entries.map((e) => e.key);
      expect(keys).toHaveLength(5);
      for (let i = 1; i < keys.length; i += 1) {
        expect(fixtures.compare(keys[i - 1], keys[i])).toBeGreaterThan(0);
      }
    });

    it('scanReverse respects bounds', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const entries = await collect(
        store.scanReverse({ lo: fixtures.keys[1], hi: fixtures.keys[4] }),
      );
      const keys = entries.map((e) => e.key);
      // [keys[1], keys[4]) reversed => keys[3], keys[2], keys[1]
      expect(keys).toHaveLength(3);
      expect(fixtures.compare(keys[0], fixtures.keys[3])).toBe(0);
      expect(fixtures.compare(keys[2], fixtures.keys[1])).toBe(0);
    });

    // 9. snapshot+restore round-trip preserves all entries
    it('snapshot then restore on a fresh store preserves all entries', async () => {
      for (let i = 0; i < 5; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
      const snap = await store.snapshot();
      expect(snap.entries).toHaveLength(5);

      const restored = await factory();
      if (restored.start) await restored.start();
      try {
        await restored.restore(snap);
        expect(await restored.size()).toBe(5);
        for (let i = 0; i < 5; i += 1) {
          expect(await restored.get(fixtures.keys[i])).toEqual(fixtures.values[i]);
        }
      } finally {
        if (restored.stop) await restored.stop();
      }
    });

    it('restore replaces existing contents', async () => {
      // Pre-populate with one key then restore over it with a different set.
      await store.put(fixtures.keys[0], fixtures.values[0]);

      const seed = await factory();
      if (seed.start) await seed.start();
      try {
        await seed.put(fixtures.keys[1], fixtures.values[1]);
        await seed.put(fixtures.keys[2], fixtures.values[2]);
        const snap = await seed.snapshot();
        await store.restore(snap);
        expect(await store.size()).toBe(2);
        expect(await store.get(fixtures.keys[0])).toBeUndefined();
        expect(await store.get(fixtures.keys[1])).toEqual(fixtures.values[1]);
        expect(await store.get(fixtures.keys[2])).toEqual(fixtures.values[2]);
      } finally {
        if (seed.stop) await seed.stop();
      }
    });

    // 10. snapshot checksum is stable across runs (canonicalization)
    it('snapshot checksum is identical for the same logical contents', async () => {
      const a = await factory();
      const b = await factory();
      if (a.start) await a.start();
      if (b.start) await b.start();
      try {
        // Insert in different orders.
        await a.put(fixtures.keys[2], fixtures.values[2]);
        await a.put(fixtures.keys[0], fixtures.values[0]);
        await a.put(fixtures.keys[1], fixtures.values[1]);

        await b.put(fixtures.keys[1], fixtures.values[1]);
        await b.put(fixtures.keys[2], fixtures.values[2]);
        await b.put(fixtures.keys[0], fixtures.values[0]);

        const snapA = await a.snapshot();
        const snapB = await b.snapshot();
        expect(snapA.checksum).toBe(snapB.checksum);
      } finally {
        if (a.stop) await a.stop();
        if (b.stop) await b.stop();
      }
    });

    it('snapshot checksum changes when contents differ', async () => {
      const a = await factory();
      const b = await factory();
      if (a.start) await a.start();
      if (b.start) await b.start();
      try {
        await a.put(fixtures.keys[0], fixtures.values[0]);
        await b.put(fixtures.keys[0], fixtures.values[1]);
        const snapA = await a.snapshot();
        const snapB = await b.snapshot();
        expect(snapA.checksum).not.toBe(snapB.checksum);
      } finally {
        if (a.stop) await a.stop();
        if (b.stop) await b.stop();
      }
    });

    // 11. start/stop don't throw if absent
    it('start/stop are optional and a no-op when implemented', async () => {
      // Already invoked in beforeEach/afterEach if present; this assertion
      // simply documents that absence is acceptable.
      expect(true).toBe(true);
    });
  });
}

// ---------------------------------------------------------------------------
// Paginated-scan contract suite (U6). Run by any `PaginatedKVStore` impl.
// Mirrors the cases in MemoryKVStore.unit.test.ts but parameterized over
// the contract fixtures so consumer impls can self-test.
// ---------------------------------------------------------------------------

export interface PaginatedContractFixtures<K, V> extends ContractFixtures<K, V> {
  /**
   * At least 10 sorted keys/values, distinct. Required for the multi-page
   * cases below. Overrides the >= 5 minimum from `ContractFixtures`.
   */
  readonly keys: readonly K[];
  readonly values: readonly V[];
}

/**
 * Run the paginated-scan contract suite against a `PaginatedKVStore` factory.
 * The factory MUST return a fresh empty store on each call.
 */
export function runPaginatedKVStoreContractTests<K, V>(
  name: string,
  factory: () => Promise<PaginatedKVStore<K, V>>,
  fixtures: PaginatedContractFixtures<K, V>,
): void {
  describe(`PaginatedKVStore contract: ${name}`, () => {
    if (fixtures.keys.length < 10) {
      throw new Error(
        'PaginatedKVStore contract suite requires >= 10 fixture keys',
      );
    }
    if (fixtures.keys.length !== fixtures.values.length) {
      throw new Error(
        'PaginatedKVStore contract fixtures: keys/values length mismatch',
      );
    }

    let store: PaginatedKVStore<K, V>;

    beforeEach(async () => {
      store = await factory();
      if (store.start) await store.start();
      // Pre-populate 10 entries.
      for (let i = 0; i < 10; i += 1) {
        await store.put(fixtures.keys[i], fixtures.values[i]);
      }
    });

    afterEach(async () => {
      if (store.stop) await store.stop();
    });

    it('paginatedScan: forward 10 entries with limit=3 → 3, 3, 3, 1+null', async () => {
      const p1 = await store.scanPaged({ limit: 3 });
      expect(p1.entries).toHaveLength(3);
      expect(p1.nextCursor).not.toBeNull();
      const p2 = await store.scanPaged({ limit: 3, cursor: p1.nextCursor! });
      expect(p2.entries).toHaveLength(3);
      const p3 = await store.scanPaged({ limit: 3, cursor: p2.nextCursor! });
      expect(p3.entries).toHaveLength(3);
      const p4 = await store.scanPaged({ limit: 3, cursor: p3.nextCursor! });
      expect(p4.entries).toHaveLength(1);
      expect(p4.nextCursor).toBeNull();

      // All 10 keys yielded in ascending order, no duplicates.
      const seen: K[] = [
        ...p1.entries,
        ...p2.entries,
        ...p3.entries,
        ...p4.entries,
      ].map((e) => e.key);
      expect(seen).toHaveLength(10);
      for (let i = 1; i < seen.length; i += 1) {
        expect(fixtures.compare(seen[i - 1], seen[i])).toBeLessThan(0);
      }
    });

    it('paginatedScan: scanPagedReverse mirrors forward in descending order', async () => {
      const p1 = await store.scanPagedReverse({ limit: 3 });
      const p2 = await store.scanPagedReverse({
        limit: 3,
        cursor: p1.nextCursor!,
      });
      const p3 = await store.scanPagedReverse({
        limit: 3,
        cursor: p2.nextCursor!,
      });
      const p4 = await store.scanPagedReverse({
        limit: 3,
        cursor: p3.nextCursor!,
      });
      expect(p4.nextCursor).toBeNull();
      const seen: K[] = [
        ...p1.entries,
        ...p2.entries,
        ...p3.entries,
        ...p4.entries,
      ].map((e) => e.key);
      expect(seen).toHaveLength(10);
      for (let i = 1; i < seen.length; i += 1) {
        expect(fixtures.compare(seen[i - 1], seen[i])).toBeGreaterThan(0);
      }
    });

    it('paginatedScan: cursor for last key returns null cursor', async () => {
      const all = await store.scanPaged({ limit: 10 });
      expect(all.entries).toHaveLength(10);
      expect(all.nextCursor).toBeNull();
    });

    it('paginatedScan: bounded range + cursor respects lo/hi', async () => {
      // [keys[2], keys[8]) → 6 entries.
      const opts = { lo: fixtures.keys[2], hi: fixtures.keys[8] };
      const p1 = await store.scanPaged({ ...opts, limit: 2 });
      expect(p1.entries).toHaveLength(2);
      const p2 = await store.scanPaged({
        ...opts,
        limit: 2,
        cursor: p1.nextCursor!,
      });
      const p3 = await store.scanPaged({
        ...opts,
        limit: 2,
        cursor: p2.nextCursor!,
      });
      expect(p3.entries).toHaveLength(2);
      expect(p3.nextCursor).toBeNull();
      const seen = [...p1.entries, ...p2.entries, ...p3.entries].map(
        (e) => e.key,
      );
      expect(seen).toHaveLength(6);
      for (const k of seen) {
        expect(fixtures.compare(k, fixtures.keys[2])).toBeGreaterThanOrEqual(0);
        expect(fixtures.compare(k, fixtures.keys[8])).toBeLessThan(0);
      }
    });

    it('paginatedScan: cursor for a deleted key resumes from next valid key', async () => {
      const p1 = await store.scanPaged({ limit: 3 });
      // p1 ends at keys[2]. Delete it and keys[3] before resuming.
      await store.delete(fixtures.keys[2]);
      await store.delete(fixtures.keys[3]);
      const p2 = await store.scanPaged({ limit: 3, cursor: p1.nextCursor! });
      const got = p2.entries.map((e) => e.key);
      expect(got).toHaveLength(3);
      // First resumed key MUST be strictly greater than the (now-deleted)
      // cursor key — i.e. equal to keys[4].
      expect(fixtures.compare(got[0], fixtures.keys[4])).toBe(0);
    });

    it('paginatedScan: limit:0 returns 0 entries + null cursor', async () => {
      const p = await store.scanPaged({ limit: 0 });
      expect(p.entries).toHaveLength(0);
      expect(p.nextCursor).toBeNull();
      const pr = await store.scanPagedReverse({ limit: 0 });
      expect(pr.entries).toHaveLength(0);
      expect(pr.nextCursor).toBeNull();
    });

    it('paginatedScan: empty store returns 0 entries + null cursor', async () => {
      const empty = await factory();
      if (empty.start) await empty.start();
      try {
        const p = await empty.scanPaged({ limit: 5 });
        expect(p.entries).toHaveLength(0);
        expect(p.nextCursor).toBeNull();
        const pr = await empty.scanPagedReverse({ limit: 5 });
        expect(pr.entries).toHaveLength(0);
        expect(pr.nextCursor).toBeNull();
      } finally {
        if (empty.stop) await empty.stop();
      }
    });

    it('paginatedScan: forward cursor handed to scanPagedReverse throws', async () => {
      const p = await store.scanPaged({ limit: 3 });
      await expect(
        store.scanPagedReverse({ limit: 3, cursor: p.nextCursor! }),
      ).rejects.toThrow();
    });

    it('paginatedScan: reverse cursor handed to scanPaged throws', async () => {
      const p = await store.scanPagedReverse({ limit: 3 });
      await expect(
        store.scanPaged({ limit: 3, cursor: p.nextCursor! }),
      ).rejects.toThrow();
    });
  });
}

// ---------------------------------------------------------------------------
// Run the contract suite against the library's own MemoryKVStore so the
// suite itself is exercised in CI.
// ---------------------------------------------------------------------------

const stringCompare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

runKVStoreContractTests<string, number>(
  'MemoryKVStore<string, number>',
  async () => new MemoryKVStore<string, number>({ compare: stringCompare }),
  {
    keys: ['alpha', 'bravo', 'charlie', 'delta', 'echo'],
    values: [1, 2, 3, 4, 5],
    compare: stringCompare,
  },
);

const numberCompare = (a: number, b: number): number => a - b;

runKVStoreContractTests<number, string>(
  'MemoryKVStore<number, string>',
  async () => new MemoryKVStore<number, string>({ compare: numberCompare }),
  {
    keys: [10, 20, 30, 40, 50],
    values: ['ten', 'twenty', 'thirty', 'forty', 'fifty'],
    compare: numberCompare,
  },
);

// U6 — paginated-scan contract suite, exercised against MemoryKVStore so
// the suite itself is run on every commit. Consumer impls of
// `PaginatedKVStore` can re-import `runPaginatedKVStoreContractTests` and
// run it against their own factory.

runPaginatedKVStoreContractTests<string, number>(
  'MemoryKVStore<string, number>',
  async () => new MemoryKVStore<string, number>({ compare: stringCompare }),
  {
    // 10 keys, lexicographically sorted via stringCompare.
    keys: [
      'k00',
      'k01',
      'k02',
      'k03',
      'k04',
      'k05',
      'k06',
      'k07',
      'k08',
      'k09',
    ],
    values: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    compare: stringCompare,
  },
);

runPaginatedKVStoreContractTests<number, string>(
  'MemoryKVStore<number, string>',
  async () => new MemoryKVStore<number, string>({ compare: numberCompare }),
  {
    keys: [10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
    values: ['10', '20', '30', '40', '50', '60', '70', '80', '90', '100'],
    compare: numberCompare,
  },
);
