/**
 * Implementation-specific edge-case tests for `MemoryKVStore`. The shared
 * contract suite (`KVStoreContract.unit.test.ts`) covers the spec; this
 * file covers behaviours specific to the in-memory reference impl that the
 * brief calls out:
 *
 *   - Empty store: get returns undefined, scan yields zero entries
 *   - Single entry: scan and scanReverse each yield one
 *   - Overwriting put doesn't grow size
 *   - scan with limit:0 yields nothing
 *   - scan with lo > hi yields nothing (degenerate range)
 *   - Concurrency: 100 interleaved put/get with Promise.all
 *
 * Plus a few internal-invariant checks (sorted-key array stays consistent,
 * snapshot returns sorted entries) that future maintainers will appreciate.
 */

import { MemoryKVStore } from '../../../../src/persistence/kv/MemoryKVStore';
import type { KVEntry } from '../../../../src/persistence/kv/KVStore';

const stringCompare = (a: string, b: string): number =>
  a < b ? -1 : a > b ? 1 : 0;

async function collect<T>(it: AsyncIterable<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const x of it) out.push(x);
  return out;
}

describe('MemoryKVStore — implementation specifics', () => {
  describe('empty store', () => {
    it('get returns undefined', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      expect(await s.get('anything')).toBeUndefined();
    });

    it('size returns 0', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      expect(await s.size()).toBe(0);
    });

    it('scan yields zero entries', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      const entries = await collect(s.scan({}));
      expect(entries).toHaveLength(0);
    });

    it('scanReverse yields zero entries', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      const entries = await collect(s.scanReverse({}));
      expect(entries).toHaveLength(0);
    });

    it('snapshot returns empty entries with a stable checksum', async () => {
      const s1 = new MemoryKVStore<string, number>({ compare: stringCompare });
      const s2 = new MemoryKVStore<string, number>({ compare: stringCompare });
      const snap1 = await s1.snapshot();
      const snap2 = await s2.snapshot();
      expect(snap1.entries).toEqual([]);
      expect(snap1.checksum).toBe(snap2.checksum);
    });

    it('delete on empty store is a no-op', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.delete('absent');
      expect(await s.size()).toBe(0);
    });
  });

  describe('single entry', () => {
    it('scan yields one entry', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('only', 42);
      const entries = await collect(s.scan({}));
      expect(entries).toEqual<KVEntry<string, number>[]>([
        { key: 'only', value: 42 },
      ]);
    });

    it('scanReverse yields one entry', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('only', 42);
      const entries = await collect(s.scanReverse({}));
      expect(entries).toEqual<KVEntry<string, number>[]>([
        { key: 'only', value: 42 },
      ]);
    });
  });

  describe('overwriting put', () => {
    it("doesn't grow size when overwriting an existing key", async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('k', 1);
      expect(await s.size()).toBe(1);
      await s.put('k', 2);
      expect(await s.size()).toBe(1);
      await s.put('k', 3);
      expect(await s.size()).toBe(1);
      expect(await s.get('k')).toBe(3);
    });

    it('preserves sort order across many overwrites', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('b', 1);
      await s.put('a', 1);
      await s.put('c', 1);
      // Overwrite middle key.
      await s.put('b', 99);
      const keys = (await collect(s.scan({}))).map((e) => e.key);
      expect(keys).toEqual(['a', 'b', 'c']);
    });
  });

  describe('scan edge cases', () => {
    it('limit=0 yields nothing', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('a', 1);
      await s.put('b', 2);
      const entries = await collect(s.scan({ limit: 0 }));
      expect(entries).toHaveLength(0);
    });

    it('limit larger than store size yields all entries', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('a', 1);
      await s.put('b', 2);
      const entries = await collect(s.scan({ limit: 100 }));
      expect(entries).toHaveLength(2);
    });

    it('lo > hi yields nothing (degenerate range)', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('a', 1);
      await s.put('b', 2);
      await s.put('c', 3);
      const entries = await collect(s.scan({ lo: 'c', hi: 'a' }));
      expect(entries).toHaveLength(0);
    });

    it('lo === hi (half-open default) yields nothing', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('a', 1);
      await s.put('b', 2);
      const entries = await collect(s.scan({ lo: 'b', hi: 'b' }));
      expect(entries).toHaveLength(0);
    });

    it('lo === hi with both inclusive yields exactly one', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('a', 1);
      await s.put('b', 2);
      const entries = await collect(
        s.scan({ lo: 'b', hi: 'b', loInclusive: true, hiInclusive: true }),
      );
      expect(entries).toHaveLength(1);
      expect(entries[0].key).toBe('b');
    });

    it('bounds outside the populated range yield nothing', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('m', 1);
      const above = await collect(s.scan({ lo: 'z' }));
      const below = await collect(s.scan({ hi: 'a' }));
      expect(above).toHaveLength(0);
      expect(below).toHaveLength(0);
    });

    it('scan is lazy — iterator advances one at a time', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      for (const k of ['a', 'b', 'c', 'd']) await s.put(k, k.charCodeAt(0));
      const it = s.scan({})[Symbol.asyncIterator]();
      const first = await it.next();
      expect(first.done).toBe(false);
      expect((first.value as KVEntry<string, number>).key).toBe('a');
      // Mutate while the iterator is paused. Since the iterator captures a
      // reference to the same sortedKeys array (snapshot-at-start
      // semantics), removing 'a' is fine but inserting 'aa' would shift
      // indices — so we don't insert; we just verify the iterator can
      // still advance.
      const second = await it.next();
      expect((second.value as KVEntry<string, number>).key).toBe('b');
    });
  });

  describe('snapshot/restore', () => {
    it('snapshot entries are sorted by compare', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      // Insert out of order.
      for (const k of ['mike', 'alpha', 'zulu', 'foxtrot', 'golf']) {
        await s.put(k, k.length);
      }
      const snap = await s.snapshot();
      const keys = snap.entries.map((e) => e.key);
      const sorted = [...keys].sort(stringCompare);
      expect(keys).toEqual(sorted);
    });

    it('restore on empty snapshot clears the store', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      await s.put('a', 1);
      await s.put('b', 2);
      await s.restore({ entries: [], checksum: 'irrelevant' });
      expect(await s.size()).toBe(0);
      expect(await s.get('a')).toBeUndefined();
    });

    it('restore from a snapshot of unsorted entries still produces sorted iteration', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      // Defensive: even if a hostile snapshot has unsorted entries, the
      // restored store iterates in sorted order.
      await s.restore({
        entries: [
          { key: 'c', value: 3 },
          { key: 'a', value: 1 },
          { key: 'b', value: 2 },
        ],
        checksum: 'irrelevant',
      });
      const keys = (await collect(s.scan({}))).map((e) => e.key);
      expect(keys).toEqual(['a', 'b', 'c']);
    });
  });

  describe('concurrency (event-loop serialization)', () => {
    it('handles 100 interleaved put/get with no lost writes', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      const keys = Array.from({ length: 100 }, (_, i) => `k${i.toString().padStart(3, '0')}`);

      // Interleave puts and gets through Promise.all. The JS event loop
      // serializes microtasks, so async methods that don't await between
      // their internal sync steps cannot interleave at sub-method
      // granularity. Each put completes atomically before the next runs.
      const ops: Promise<unknown>[] = [];
      for (let i = 0; i < keys.length; i += 1) {
        ops.push(s.put(keys[i], i));
        if (i % 3 === 0) ops.push(s.get(keys[Math.max(0, i - 1)]));
      }
      await Promise.all(ops);

      expect(await s.size()).toBe(100);
      for (let i = 0; i < keys.length; i += 1) {
        expect(await s.get(keys[i])).toBe(i);
      }
      // And ordered iteration produces all keys in ascending order.
      const ordered = (await collect(s.scan({}))).map((e) => e.key);
      expect(ordered).toEqual([...keys].sort(stringCompare));
    });
  });

  describe('start/stop are optional', () => {
    it('does not implement start/stop (allowed by interface)', () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      // The reference impl deliberately omits these — confirm they are
      // truly absent so the type-check matches the runtime shape.
      expect((s as unknown as { start?: unknown }).start).toBeUndefined();
      expect((s as unknown as { stop?: unknown }).stop).toBeUndefined();
    });
  });

  // ---------------------------------------------------------------------
  // U6 — paginated scan with opaque cursor
  // ---------------------------------------------------------------------
  describe('paginated scan (U6)', () => {
    /** Populate a store with 10 keys k00..k09 mapped to ints 0..9. */
    function tenKeyStore(): MemoryKVStore<string, number> {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      for (let i = 0; i < 10; i += 1) {
        // synchronous fire-and-forget is safe: put resolves on the
        // microtask queue but the underlying mutation is sync.
        void s.put(`k${i.toString().padStart(2, '0')}`, i);
      }
      return s;
    }

    it('scanPaged returns 3+cursor, 3+cursor, 3+cursor, 1+null over 10 entries with limit=3', async () => {
      const s = tenKeyStore();
      // Page 1
      const p1 = await s.scanPaged({ limit: 3 });
      expect(p1.entries).toHaveLength(3);
      expect(p1.entries.map((e) => e.key)).toEqual(['k00', 'k01', 'k02']);
      expect(p1.nextCursor).not.toBeNull();
      // Page 2
      const p2 = await s.scanPaged({ limit: 3, cursor: p1.nextCursor! });
      expect(p2.entries.map((e) => e.key)).toEqual(['k03', 'k04', 'k05']);
      expect(p2.nextCursor).not.toBeNull();
      // Page 3
      const p3 = await s.scanPaged({ limit: 3, cursor: p2.nextCursor! });
      expect(p3.entries.map((e) => e.key)).toEqual(['k06', 'k07', 'k08']);
      expect(p3.nextCursor).not.toBeNull();
      // Page 4 — last page, only 1 entry, null cursor
      const p4 = await s.scanPaged({ limit: 3, cursor: p3.nextCursor! });
      expect(p4.entries.map((e) => e.key)).toEqual(['k09']);
      expect(p4.nextCursor).toBeNull();
    });

    it('scanPagedReverse mirrors forward scan in descending order', async () => {
      const s = tenKeyStore();
      const p1 = await s.scanPagedReverse({ limit: 3 });
      expect(p1.entries.map((e) => e.key)).toEqual(['k09', 'k08', 'k07']);
      expect(p1.nextCursor).not.toBeNull();
      const p2 = await s.scanPagedReverse({ limit: 3, cursor: p1.nextCursor! });
      expect(p2.entries.map((e) => e.key)).toEqual(['k06', 'k05', 'k04']);
      const p3 = await s.scanPagedReverse({ limit: 3, cursor: p2.nextCursor! });
      expect(p3.entries.map((e) => e.key)).toEqual(['k03', 'k02', 'k01']);
      const p4 = await s.scanPagedReverse({ limit: 3, cursor: p3.nextCursor! });
      expect(p4.entries.map((e) => e.key)).toEqual(['k00']);
      expect(p4.nextCursor).toBeNull();
    });

    it('cursor for the very last key returns null cursor', async () => {
      const s = tenKeyStore();
      // Forward: page that ends exactly on k09 → null cursor.
      const all = await s.scanPaged({ limit: 10 });
      expect(all.entries).toHaveLength(10);
      expect(all.nextCursor).toBeNull();
      // Resume from the last key just to verify behavior — should produce
      // an empty page + null cursor.
      const p1 = await s.scanPaged({ limit: 3 });
      // Walk to the last page.
      let cur = p1.nextCursor!;
      while (true) {
        const next = await s.scanPaged({ limit: 3, cursor: cur });
        if (next.nextCursor === null) {
          // The final page yielded ≤ limit entries, no more entries.
          const probe = await s.scanPaged({
            limit: 3,
            // Past-the-end cursor: take a fresh cursor whose lastKey is
            // the current last entry.
            cursor: encodeOpaqueForwardCursor(
              next.entries[next.entries.length - 1].key,
            ),
          });
          expect(probe.entries).toHaveLength(0);
          expect(probe.nextCursor).toBeNull();
          break;
        }
        cur = next.nextCursor;
      }
    });

    it('bounded range + cursor: paging respects lo/hi', async () => {
      const s = tenKeyStore();
      // Half-open [k02, k08) → k02..k07 (6 entries)
      const opts = { lo: 'k02', hi: 'k08' };
      const p1 = await s.scanPaged({ ...opts, limit: 2 });
      expect(p1.entries.map((e) => e.key)).toEqual(['k02', 'k03']);
      expect(p1.nextCursor).not.toBeNull();
      const p2 = await s.scanPaged({ ...opts, limit: 2, cursor: p1.nextCursor! });
      expect(p2.entries.map((e) => e.key)).toEqual(['k04', 'k05']);
      expect(p2.nextCursor).not.toBeNull();
      const p3 = await s.scanPaged({ ...opts, limit: 2, cursor: p2.nextCursor! });
      expect(p3.entries.map((e) => e.key)).toEqual(['k06', 'k07']);
      // Next call should yield nothing — bound excludes k08.
      expect(p3.nextCursor).toBeNull();
    });

    it('reverse bounded range + cursor: paging respects lo/hi', async () => {
      const s = tenKeyStore();
      const opts = { lo: 'k02', hi: 'k08' }; // [k02, k08) reversed → k07..k02
      const p1 = await s.scanPagedReverse({ ...opts, limit: 2 });
      expect(p1.entries.map((e) => e.key)).toEqual(['k07', 'k06']);
      const p2 = await s.scanPagedReverse({
        ...opts,
        limit: 2,
        cursor: p1.nextCursor!,
      });
      expect(p2.entries.map((e) => e.key)).toEqual(['k05', 'k04']);
      const p3 = await s.scanPagedReverse({
        ...opts,
        limit: 2,
        cursor: p2.nextCursor!,
      });
      expect(p3.entries.map((e) => e.key)).toEqual(['k03', 'k02']);
      expect(p3.nextCursor).toBeNull();
    });

    it('cursor for a deleted key resumes from the next valid key', async () => {
      const s = tenKeyStore();
      const p1 = await s.scanPaged({ limit: 3 });
      // p1 ends at k02; delete k02 and k03, then resume.
      await s.delete('k02');
      await s.delete('k03');
      const p2 = await s.scanPaged({ limit: 3, cursor: p1.nextCursor! });
      // Resume should jump past the deleted lastKey AND the deleted next
      // key, picking up at k04.
      expect(p2.entries.map((e) => e.key)).toEqual(['k04', 'k05', 'k06']);
    });

    it('reverse cursor for a deleted key resumes from the next valid key', async () => {
      const s = tenKeyStore();
      const p1 = await s.scanPagedReverse({ limit: 3 });
      // p1 ends at k07; delete k07 and k06, then resume.
      await s.delete('k07');
      await s.delete('k06');
      const p2 = await s.scanPagedReverse({ limit: 3, cursor: p1.nextCursor! });
      expect(p2.entries.map((e) => e.key)).toEqual(['k05', 'k04', 'k03']);
    });

    it('limit:0 returns 0 entries + null cursor (degenerate)', async () => {
      const s = tenKeyStore();
      const p = await s.scanPaged({ limit: 0 });
      expect(p.entries).toHaveLength(0);
      expect(p.nextCursor).toBeNull();
      const pr = await s.scanPagedReverse({ limit: 0 });
      expect(pr.entries).toHaveLength(0);
      expect(pr.nextCursor).toBeNull();
    });

    it('empty store returns 0 entries + null cursor', async () => {
      const s = new MemoryKVStore<string, number>({ compare: stringCompare });
      const p = await s.scanPaged({ limit: 5 });
      expect(p.entries).toHaveLength(0);
      expect(p.nextCursor).toBeNull();
      const pr = await s.scanPagedReverse({ limit: 5 });
      expect(pr.entries).toHaveLength(0);
      expect(pr.nextCursor).toBeNull();
    });

    it('scanPaged without limit returns all in-range entries + null cursor', async () => {
      // Documented behavior: undefined limit means no cap; cursor is null
      // because the whole range is consumed.
      const s = tenKeyStore();
      const p = await s.scanPaged({});
      expect(p.entries).toHaveLength(10);
      expect(p.nextCursor).toBeNull();
    });

    it('scanPaged that exactly fills `limit` and has more in-range yields a non-null cursor', async () => {
      const s = tenKeyStore();
      const p = await s.scanPaged({ limit: 5 });
      expect(p.entries).toHaveLength(5);
      expect(p.nextCursor).not.toBeNull();
    });

    it('scanPaged that exactly fills `limit` with no more in-range yields a null cursor', async () => {
      const s = tenKeyStore();
      // 10 entries, limit=10 → fills exactly, no more remain → null.
      const p = await s.scanPaged({ limit: 10 });
      expect(p.entries).toHaveLength(10);
      expect(p.nextCursor).toBeNull();
    });

    it('forward cursor handed to scanPagedReverse throws on direction mismatch', async () => {
      const s = tenKeyStore();
      const p = await s.scanPaged({ limit: 3 });
      await expect(
        s.scanPagedReverse({ limit: 3, cursor: p.nextCursor! }),
      ).rejects.toThrow(/direction mismatch/);
    });

    it('reverse cursor handed to scanPaged throws on direction mismatch', async () => {
      const s = tenKeyStore();
      const p = await s.scanPagedReverse({ limit: 3 });
      await expect(
        s.scanPaged({ limit: 3, cursor: p.nextCursor! }),
      ).rejects.toThrow(/direction mismatch/);
    });

    it('cursor is opaque base64 — consumers do not need to inspect it', async () => {
      const s = tenKeyStore();
      const p = await s.scanPaged({ limit: 1 });
      expect(typeof p.nextCursor!.opaque).toBe('string');
      // Round-trip through the API rather than peeking at the encoding.
      const next = await s.scanPaged({ limit: 1, cursor: p.nextCursor! });
      expect(next.entries[0].key).toBe('k01');
    });

    it('malformed cursor throws a clear error', async () => {
      const s = tenKeyStore();
      await expect(
        s.scanPaged({ limit: 3, cursor: { opaque: 'not-base64-json!!!' } }),
      ).rejects.toThrow(/malformed scan cursor/);
    });

    it('caller lo bound stricter than cursor takes precedence', async () => {
      // Edge case: caller resumes a cursor pointing at k02 but also passes
      // lo=k05, expecting the higher (stricter) bound to win.
      const s = tenKeyStore();
      const p1 = await s.scanPaged({ limit: 3 }); // ends at k02
      const p2 = await s.scanPaged({
        limit: 3,
        lo: 'k05',
        cursor: p1.nextCursor!,
      });
      expect(p2.entries.map((e) => e.key)).toEqual(['k05', 'k06', 'k07']);
    });
  });
});

// ── peek / peekRange (sync read API) ─────────────────────────────────────────

describe('peek()', () => {
  function numStore() {
    return new MemoryKVStore<number, string>({ compare: (a, b) => a - b });
  }

  it('returns undefined for an absent key', () => {
    const s = numStore();
    expect(s.peek(42)).toBeUndefined();
  });

  it('returns the value for a present key without awaiting', async () => {
    const s = numStore();
    await s.put(1, 'one');
    await s.put(2, 'two');
    expect(s.peek(1)).toBe('one');
    expect(s.peek(2)).toBe('two');
  });

  it('returns undefined after the key is deleted', async () => {
    const s = numStore();
    await s.put(5, 'five');
    await s.delete(5);
    expect(s.peek(5)).toBeUndefined();
  });
});

describe('peekRange()', () => {
  function strStore() {
    return new MemoryKVStore<string, number>({ compare: (a, b) => (a < b ? -1 : a > b ? 1 : 0) });
  }

  it('returns empty array when store is empty', () => {
    const s = strStore();
    expect(s.peekRange('a', 'z')).toEqual([]);
  });

  it('returns entries in [lo, hi) half-open order', async () => {
    const s = strStore();
    await s.put('b', 2);
    await s.put('d', 4);
    await s.put('a', 1);
    await s.put('c', 3);
    await s.put('e', 5);
    expect(s.peekRange('b', 'e')).toEqual([['b', 2], ['c', 3], ['d', 4]]);
  });

  it('excludes hi (half-open)', async () => {
    const s = strStore();
    await s.put('x', 10);
    await s.put('y', 20);
    expect(s.peekRange('x', 'y')).toEqual([['x', 10]]);
  });

  it('returns empty array when lo >= hi', async () => {
    const s = strStore();
    await s.put('m', 1);
    expect(s.peekRange('z', 'a')).toEqual([]);
    expect(s.peekRange('m', 'm')).toEqual([]);
  });
});

describe('peekEntries()', () => {
  function strStore() {
    return new MemoryKVStore<string, number>({
      compare: (a, b) => a.localeCompare(b),
    });
  }

  it('yields nothing for an empty store', () => {
    const s = strStore();
    expect([...s.peekEntries()]).toEqual([]);
  });

  it('yields all entries in comparator-sorted key order', async () => {
    const s = strStore();
    // Insert out of order to confirm the iterator uses sortedKeys, not
    // insertion order.
    await s.put('c', 3);
    await s.put('a', 1);
    await s.put('b', 2);
    expect([...s.peekEntries()]).toEqual([['a', 1], ['b', 2], ['c', 3]]);
  });

  it('skips deleted keys (matches scan liveness check)', async () => {
    const s = strStore();
    await s.put('a', 1);
    await s.put('b', 2);
    await s.put('c', 3);
    await s.delete('b');
    expect([...s.peekEntries()]).toEqual([['a', 1], ['c', 3]]);
  });
});

describe('peekSize()', () => {
  function numStore() {
    return new MemoryKVStore<number, string>({ compare: (a, b) => a - b });
  }

  it('returns 0 for an empty store', () => {
    const s = numStore();
    expect(s.peekSize()).toBe(0);
  });

  it('reflects live entry count after put + delete', async () => {
    const s = numStore();
    await s.put(1, 'a');
    await s.put(2, 'b');
    await s.put(3, 'c');
    expect(s.peekSize()).toBe(3);
    await s.delete(2);
    expect(s.peekSize()).toBe(2);
    // Overwrite is not a new entry — still 2.
    await s.put(1, 'A');
    expect(s.peekSize()).toBe(2);
  });

  it('agrees with await size()', async () => {
    const s = numStore();
    await s.put(7, 'seven');
    expect(s.peekSize()).toBe(await s.size());
  });
});

/**
 * Helper to build a forward cursor against the in-memory codec without
 * exporting it from the source. Used in one cursor-edge test where we want
 * to probe past-the-end behavior with a synthetic resume key.
 */
function encodeOpaqueForwardCursor(lastKey: string): { opaque: string } {
  const json = JSON.stringify({ lastKey, direction: 'forward' });
  return { opaque: Buffer.from(json, 'utf8').toString('base64') };
}
