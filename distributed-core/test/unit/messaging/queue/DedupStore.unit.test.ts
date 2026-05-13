import { InMemoryDedupStore } from '../../../../src/messaging/queue/DedupStore';

const TTL = 1000; // 1 s window for all tests

describe('InMemoryDedupStore', () => {
  it('putIfAbsent reserves a new key', () => {
    const store = new InMemoryDedupStore();
    const result = store.putIfAbsent('k1', 'msg-1', TTL);
    expect(result).toEqual({ reserved: true });
  });

  it('putIfAbsent deduplicates a live entry', () => {
    const store = new InMemoryDedupStore();
    store.putIfAbsent('k1', 'msg-1', TTL);
    const result = store.putIfAbsent('k1', 'msg-2', TTL);
    expect(result).toEqual({ reserved: false, existingId: 'msg-1' });
  });

  it('putIfAbsent overwrites an expired entry', () => {
    let now = 0;
    const store = new InMemoryDedupStore({ now: () => now });
    store.putIfAbsent('k1', 'msg-1', TTL, now);
    now += TTL + 1; // advance past expiry
    const result = store.putIfAbsent('k1', 'msg-2', TTL, now);
    expect(result).toEqual({ reserved: true });
  });

  it('get returns the originalId for a live entry', () => {
    const store = new InMemoryDedupStore();
    store.putIfAbsent('k1', 'msg-1', TTL);
    expect(store.get('k1')).toBe('msg-1');
  });

  it('get returns null for an absent key', () => {
    const store = new InMemoryDedupStore();
    expect(store.get('missing')).toBeNull();
  });

  it('get returns null and cleans up an expired entry', () => {
    let now = 0;
    const store = new InMemoryDedupStore({ now: () => now });
    store.putIfAbsent('k1', 'msg-1', TTL, now);
    now += TTL + 1;
    expect(store.get('k1', now)).toBeNull();
    // Confirm cleanup: a subsequent reservation on the same key succeeds
    const after = store.putIfAbsent('k1', 'msg-new', TTL, now);
    expect(after).toEqual({ reserved: true });
  });

  it('invalidate removes a live entry', () => {
    const store = new InMemoryDedupStore();
    store.putIfAbsent('k1', 'msg-1', TTL);
    store.invalidate('k1');
    expect(store.get('k1')).toBeNull();
  });

  it('size sweeps expired entries and returns the live count', () => {
    let now = 0;
    const store = new InMemoryDedupStore({ now: () => now });
    store.putIfAbsent('k1', 'msg-1', TTL, now);
    store.putIfAbsent('k2', 'msg-2', TTL * 2, now); // longer TTL
    expect(store.size(now)).toBe(2);
    now += TTL + 1; // k1 expired, k2 still live
    expect(store.size(now)).toBe(1);
  });

  it('clear drops all entries', () => {
    const store = new InMemoryDedupStore();
    store.putIfAbsent('k1', 'msg-1', TTL);
    store.putIfAbsent('k2', 'msg-2', TTL);
    store.clear();
    expect(store.size()).toBe(0);
    expect(store.get('k1')).toBeNull();
  });
});
