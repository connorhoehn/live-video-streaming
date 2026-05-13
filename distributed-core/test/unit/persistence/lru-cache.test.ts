import { LRUCache } from '../../../src/persistence/cache/LRUCache';

describe('LRUCache', () => {
  describe('construction', () => {
    it('throws on maxSize < 1', () => {
      expect(() => new LRUCache(0)).toThrow('LRUCache maxSize must be >= 1');
      expect(() => new LRUCache(-1)).toThrow('LRUCache maxSize must be >= 1');
    });

    it('starts empty', () => {
      const cache = new LRUCache<string, number>(10);
      expect(cache.size).toBe(0);
      expect(cache.maxSize).toBe(10);
    });
  });

  describe('get / put', () => {
    it('stores and retrieves a value', () => {
      const cache = new LRUCache<string, number>(5);
      cache.put('a', 1);
      expect(cache.get('a')).toBe(1);
    });

    it('returns undefined for missing keys', () => {
      const cache = new LRUCache<string, number>(5);
      expect(cache.get('missing')).toBeUndefined();
    });

    it('updates value on re-put without eviction', () => {
      const cache = new LRUCache<string, number>(5);
      cache.put('a', 1);
      const evicted = cache.put('a', 2);
      expect(evicted).toBeUndefined();
      expect(cache.get('a')).toBe(2);
      expect(cache.size).toBe(1);
    });

    it('evicts LRU entry when capacity is exceeded', () => {
      const cache = new LRUCache<string, number>(2);
      cache.put('a', 1);
      cache.put('b', 2);
      const evicted = cache.put('c', 3);
      expect(evicted).toEqual({ key: 'a', value: 1 });
      expect(cache.has('a')).toBe(false);
      expect(cache.size).toBe(2);
    });

    it('promotes accessed entry to MRU', () => {
      const cache = new LRUCache<string, number>(2);
      cache.put('a', 1);
      cache.put('b', 2);
      cache.get('a'); // promote 'a' to MRU
      const evicted = cache.put('c', 3);
      // 'b' should be evicted since 'a' was promoted
      expect(evicted).toEqual({ key: 'b', value: 2 });
    });
  });

  describe('has / peek', () => {
    it('has returns true for existing keys', () => {
      const cache = new LRUCache<string, number>(5);
      cache.put('x', 42);
      expect(cache.has('x')).toBe(true);
      expect(cache.has('y')).toBe(false);
    });

    it('peek does not promote the entry', () => {
      const cache = new LRUCache<string, number>(2);
      cache.put('a', 1);
      cache.put('b', 2);
      expect(cache.peek('a')).toBe(1); // does not promote
      const evicted = cache.put('c', 3);
      // 'a' was still LRU since peek doesn't promote
      expect(evicted).toEqual({ key: 'a', value: 1 });
    });
  });

  describe('delete', () => {
    it('removes an entry and returns its value', () => {
      const cache = new LRUCache<string, number>(5);
      cache.put('a', 1);
      expect(cache.delete('a')).toBe(1);
      expect(cache.has('a')).toBe(false);
      expect(cache.size).toBe(0);
    });

    it('returns undefined for missing keys', () => {
      const cache = new LRUCache<string, number>(5);
      expect(cache.delete('missing')).toBeUndefined();
    });
  });

  describe('metrics', () => {
    it('tracks hits and misses', () => {
      const cache = new LRUCache<string, number>(5);
      cache.put('a', 1);
      cache.get('a'); // hit
      cache.get('b'); // miss
      cache.get('c'); // miss
      const m = cache.metrics;
      expect(m.hits).toBe(1);
      expect(m.misses).toBe(2);
    });

    it('tracks evictions', () => {
      const cache = new LRUCache<string, number>(1);
      cache.put('a', 1);
      cache.put('b', 2); // evicts 'a'
      expect(cache.metrics.evictions).toBe(1);
    });
  });

  describe('resize', () => {
    it('evicts entries when shrinking below current size', () => {
      const cache = new LRUCache<string, number>(5);
      cache.put('a', 1);
      cache.put('b', 2);
      cache.put('c', 3);
      const evicted = cache.resize(1);
      expect(evicted).toHaveLength(2);
      expect(cache.size).toBe(1);
      // Only 'c' (MRU) should remain
      expect(cache.has('c')).toBe(true);
    });

    it('throws on newMaxSize < 1', () => {
      const cache = new LRUCache<string, number>(5);
      expect(() => cache.resize(0)).toThrow('LRUCache maxSize must be >= 1');
    });
  });

  describe('iterators', () => {
    it('entries yields [key, value] pairs in LRU-to-MRU order', () => {
      const cache = new LRUCache<string, number>(5);
      cache.put('a', 1);
      cache.put('b', 2);
      cache.put('c', 3);
      const entries = [...cache.entries()];
      expect(entries).toEqual([['a', 1], ['b', 2], ['c', 3]]);
    });

    it('keys yields keys in LRU-to-MRU order', () => {
      const cache = new LRUCache<string, number>(5);
      cache.put('a', 1);
      cache.put('b', 2);
      expect([...cache.keys()]).toEqual(['a', 'b']);
    });
  });
});
