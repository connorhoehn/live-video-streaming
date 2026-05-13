import { InMemoryWriteAheadLog } from '../../../../src/persistence/memory/InMemoryWriteAheadLog';
import { InMemoryBroadcastBuffer } from '../../../../src/persistence/memory/InMemoryBroadcastBuffer';
import { InMemoryStateStore } from '../../../../src/persistence/memory/InMemoryStateStore';

describe('InMemoryWriteAheadLog', () => {
  it('readAll returns deep copies so mutations do not affect the log', () => {
    const wal = new InMemoryWriteAheadLog();
    const entry = { op: 'write', key: 'k1' };
    wal.append(entry);
    const [copy] = wal.readAll() as Array<{ op: string; key: string }>;
    copy.key = 'mutated';
    expect((wal.readAll()[0] as { key: string }).key).toBe('k1');
  });

  it('preserves append order across multiple entries', () => {
    const wal = new InMemoryWriteAheadLog();
    wal.append('a');
    wal.append('b');
    wal.append('c');
    expect(wal.readAll()).toEqual(['a', 'b', 'c']);
  });

  it('clear empties the log', () => {
    const wal = new InMemoryWriteAheadLog();
    wal.append('x');
    wal.clear();
    expect(wal.readAll()).toHaveLength(0);
  });
});

describe('InMemoryBroadcastBuffer', () => {
  it('drain returns deep copies and clears the buffer', () => {
    const buf = new InMemoryBroadcastBuffer();
    buf.add({ value: 42 });
    const [msg] = buf.drain() as Array<{ value: number }>;
    msg.value = 99;
    expect(buf.size()).toBe(0);
    buf.add({ value: 42 });
    expect((buf.drain()[0] as { value: number }).value).toBe(42); // original was not mutated
  });

  it('size reflects the number of buffered messages', () => {
    const buf = new InMemoryBroadcastBuffer();
    expect(buf.size()).toBe(0);
    buf.add('m1');
    buf.add('m2');
    expect(buf.size()).toBe(2);
    buf.drain();
    expect(buf.size()).toBe(0);
  });

  it('successive drains each start from an empty buffer', () => {
    const buf = new InMemoryBroadcastBuffer();
    buf.add('first');
    buf.drain();
    buf.add('second');
    expect(buf.drain()).toEqual(['second']);
  });
});

describe('InMemoryStateStore', () => {
  it('get returns undefined for an absent key', () => {
    const store = new InMemoryStateStore();
    expect(store.get('missing')).toBeUndefined();
  });

  it('set and get round-trip a value', () => {
    const store = new InMemoryStateStore();
    store.set('counter', 5);
    expect(store.get<number>('counter')).toBe(5);
  });

  it('delete removes a key', () => {
    const store = new InMemoryStateStore();
    store.set('k', 'v');
    store.delete('k');
    expect(store.get('k')).toBeUndefined();
  });

  it('snapshot returns a shallow copy of the current store', () => {
    const store = new InMemoryStateStore();
    store.set('x', 1);
    store.set('y', 2);
    const snap = store.snapshot();
    expect(snap).toEqual({ x: 1, y: 2 });
    snap['z'] = 3; // mutating snapshot must not affect the store
    expect(store.get('z')).toBeUndefined();
  });
});
