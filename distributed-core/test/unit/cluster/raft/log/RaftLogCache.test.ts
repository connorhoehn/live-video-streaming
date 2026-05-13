import { RaftLogCache } from '../../../../../src/cluster/raft/log/RaftLogCache';
import type { RaftLogEntry } from '../../../../../src/cluster/raft/types';

function noop(index: number, term: number): RaftLogEntry {
  return { index, term, command: { type: 'noop' } };
}

describe('RaftLogCache', () => {
  // -------------------------------------------------------------------------
  // Basic put / get
  // -------------------------------------------------------------------------

  it('stores and retrieves an entry', () => {
    const cache = new RaftLogCache();
    cache.put(noop(1, 1));
    expect(cache.get(1)).toEqual(expect.objectContaining({ index: 1, term: 1 }));
  });

  it('returns undefined for a missing index', () => {
    const cache = new RaftLogCache();
    expect(cache.get(42)).toBeUndefined();
  });

  it('stores multiple entries', () => {
    const cache = new RaftLogCache();
    cache.put(noop(1, 1));
    cache.put(noop(2, 1));
    cache.put(noop(3, 2));

    expect(cache.size).toBe(3);
    expect(cache.get(1)!.term).toBe(1);
    expect(cache.get(3)!.term).toBe(2);
  });

  // -------------------------------------------------------------------------
  // Eviction
  // -------------------------------------------------------------------------

  it('evicts the oldest entry when over capacity', () => {
    const cache = new RaftLogCache(3);

    cache.put(noop(1, 1));
    cache.put(noop(2, 1));
    cache.put(noop(3, 1));
    expect(cache.size).toBe(3);

    // Adding a 4th entry should evict index 1 (oldest insertion).
    cache.put(noop(4, 1));
    expect(cache.size).toBe(3);
    expect(cache.get(1)).toBeUndefined();
    expect(cache.get(2)).toBeDefined();
    expect(cache.get(4)).toBeDefined();
  });

  it('evicts multiple entries when many are added at once', () => {
    const cache = new RaftLogCache(2);

    cache.put(noop(1, 1));
    cache.put(noop(2, 1));
    cache.put(noop(3, 1));
    cache.put(noop(4, 1));

    // Only the 2 most recent should remain.
    expect(cache.size).toBe(2);
    expect(cache.get(1)).toBeUndefined();
    expect(cache.get(2)).toBeUndefined();
    expect(cache.get(3)).toBeDefined();
    expect(cache.get(4)).toBeDefined();
  });

  it('re-inserting an existing index refreshes it (not evicted first)', () => {
    const cache = new RaftLogCache(3);

    cache.put(noop(1, 1));
    cache.put(noop(2, 1));
    cache.put(noop(3, 1));

    // Re-insert index 1 to refresh it.
    cache.put(noop(1, 2));

    // Now add a 4th -- index 2 should be evicted (oldest after refresh).
    cache.put(noop(4, 1));
    expect(cache.size).toBe(3);
    expect(cache.get(2)).toBeUndefined();
    expect(cache.get(1)).toBeDefined();
    expect(cache.get(1)!.term).toBe(2); // Updated term.
  });

  // -------------------------------------------------------------------------
  // invalidateFrom
  // -------------------------------------------------------------------------

  it('removes entries with index >= the given index', () => {
    const cache = new RaftLogCache();
    cache.put(noop(1, 1));
    cache.put(noop(2, 1));
    cache.put(noop(3, 2));
    cache.put(noop(4, 2));

    cache.invalidateFrom(3);

    expect(cache.size).toBe(2);
    expect(cache.get(1)).toBeDefined();
    expect(cache.get(2)).toBeDefined();
    expect(cache.get(3)).toBeUndefined();
    expect(cache.get(4)).toBeUndefined();
  });

  it('is a no-op when no entries match', () => {
    const cache = new RaftLogCache();
    cache.put(noop(1, 1));
    cache.invalidateFrom(100);
    expect(cache.size).toBe(1);
  });

  // -------------------------------------------------------------------------
  // clear
  // -------------------------------------------------------------------------

  it('empties the cache', () => {
    const cache = new RaftLogCache();
    cache.put(noop(1, 1));
    cache.put(noop(2, 1));
    cache.put(noop(3, 1));
    expect(cache.size).toBe(3);

    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.get(1)).toBeUndefined();
  });
});
