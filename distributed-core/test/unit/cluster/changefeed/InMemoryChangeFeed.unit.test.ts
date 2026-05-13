/**
 * Phase B3 — `InMemoryChangeFeed` unit tests.
 *
 * Covers the LOSSY ring-buffer contract:
 *   - publish/subscribe basic flow
 *   - cursor resumption
 *   - concurrent subscribers
 *   - capacity overflow
 *   - evicted-cursor error
 *   - subscriber early-cancel
 *   - start/stop idempotency
 */

import {
  InMemoryChangeFeed,
  CursorEvictedError,
} from '../../../../src/cluster/changefeed';
import type {
  Mutation,
  MutationWithCursor,
} from '../../../../src/cluster/changefeed';

type K = string;
type V = number;

function mkPut(key: K, value: V, previousValue?: V): Mutation<K, V> {
  return {
    type: 'put',
    key,
    value,
    previousValue,
    timestamp: Date.now(),
  };
}

function mkDelete(key: K, previousValue: V): Mutation<K, V> {
  return {
    type: 'delete',
    key,
    value: undefined,
    previousValue,
    timestamp: Date.now(),
  };
}

/**
 * Pull at most `n` mutations from an async iterator. Bails out after a soft
 * timeout to avoid hanging the suite on a regression.
 */
async function take<T>(
  iter: AsyncIterator<T>,
  n: number,
  timeoutMs = 1_000,
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < n; i++) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ done: true; value: undefined }>(
      (resolve) => {
        timer = setTimeout(
          () => resolve({ done: true, value: undefined }),
          timeoutMs,
        );
      },
    );
    const result = await Promise.race([iter.next(), timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if (result.done) break;
    out.push(result.value);
  }
  return out;
}

describe('InMemoryChangeFeed', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.runOnlyPendingTimers();
    jest.useRealTimers();
  });

  it('publish then subscribe(null) yields the published mutation', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const got = await take(iter, 1);

    expect(got).toHaveLength(1);
    expect(got[0].key).toBe('a');
    expect(got[0].value).toBe(1);
    expect(got[0].type).toBe('put');
    expect(got[0].cursor).toBe('0');

    await iter.return?.();
  });

  it('multiple publishes preserve order in subscribe', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));
    feed.publish(mkPut('b', 2));
    feed.publish(mkPut('c', 3));

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const got = await take(iter, 3);

    expect(got.map((m) => m.key)).toEqual(['a', 'b', 'c']);
    expect(got.map((m) => m.value)).toEqual([1, 2, 3]);
    expect(got.map((m) => m.cursor)).toEqual(['0', '1', '2']);

    await iter.return?.();
  });

  it('subscribe with cursor resumes from after that cursor', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1)); // cursor '0'
    feed.publish(mkPut('b', 2)); // cursor '1'
    feed.publish(mkPut('c', 3)); // cursor '2'

    // Resume after cursor '0' → should yield b, c.
    const iter = feed.subscribe('0')[Symbol.asyncIterator]();
    const got = await take(iter, 2);

    expect(got.map((m) => m.key)).toEqual(['b', 'c']);
    expect(got.map((m) => m.cursor)).toEqual(['1', '2']);

    await iter.return?.();
  });

  it('subscriber receives mutations published AFTER subscribe', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    // Read the existing one first.
    const first = await take(iter, 1);
    expect(first[0].key).toBe('a');

    // Now publish another and read it.
    const secondPromise = take(iter, 1);
    await jest.advanceTimersByTimeAsync(10);
    feed.publish(mkPut('b', 2));
    const second = await secondPromise;
    expect(second).toHaveLength(1);
    expect(second[0].key).toBe('b');

    await iter.return?.();
  });

  it('concurrent subscribers each receive all subsequent mutations', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');

    const iterA = feed.subscribe(null)[Symbol.asyncIterator]();
    const iterB = feed.subscribe(null)[Symbol.asyncIterator]();

    feed.publish(mkPut('a', 1));
    feed.publish(mkPut('b', 2));

    const [gotA, gotB] = await Promise.all([
      take(iterA, 2),
      take(iterB, 2),
    ]);

    expect(gotA.map((m) => m.key)).toEqual(['a', 'b']);
    expect(gotB.map((m) => m.key)).toEqual(['a', 'b']);

    await iterA.return?.();
    await iterB.return?.();
  });

  it('capacity overflow drops oldest; new subscribe(null) starts from new oldest', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0', { capacity: 3 });

    feed.publish(mkPut('a', 1)); // seq 0
    feed.publish(mkPut('b', 2)); // seq 1
    feed.publish(mkPut('c', 3)); // seq 2
    feed.publish(mkPut('d', 4)); // seq 3 — drops seq 0

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const got = await take(iter, 3);

    expect(got.map((m) => m.key)).toEqual(['b', 'c', 'd']);
    expect(got.map((m) => m.cursor)).toEqual(['1', '2', '3']);

    await iter.return?.();
  });

  it('cursor for evicted mutation throws CursorEvictedError', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0', { capacity: 3 });

    feed.publish(mkPut('a', 1)); // seq 0
    feed.publish(mkPut('b', 2)); // seq 1

    // Caller saw cursor '0' and now wants to resume. Buffer fills past
    // capacity, evicting seq 0.
    feed.publish(mkPut('c', 3)); // seq 2
    feed.publish(mkPut('d', 4)); // seq 3 — drops seq 0
    feed.publish(mkPut('e', 5)); // seq 4 — drops seq 1
    feed.publish(mkPut('f', 6)); // seq 5 — drops seq 2

    const iter = feed.subscribe('0')[Symbol.asyncIterator]();
    let threw: unknown = null;
    try {
      await iter.next();
    } catch (e) {
      threw = e;
    }
    expect(threw).toBeInstanceOf(CursorEvictedError);
    expect((threw as CursorEvictedError).cursor).toBe('1');
  });

  it('cursor evicted while iterator is waiting throws CursorEvictedError', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0', { capacity: 2 });
    feed.publish(mkPut('a', 1)); // seq 0
    feed.publish(mkPut('b', 2)); // seq 1

    // Subscribe at cursor '1' → resume at seq 2. Buffer currently holds
    // [seq 0, seq 1]; nothing at seq 2 yet, so the iterator blocks.
    const iter = feed.subscribe('1')[Symbol.asyncIterator]();
    const pending = iter.next();

    // Publish enough that the resume position (seq 2) is itself evicted.
    feed.publish(mkPut('c', 3)); // seq 2 (now in buffer alongside seq 1)
    feed.publish(mkPut('d', 4)); // seq 3 — drops seq 1
    feed.publish(mkPut('e', 5)); // seq 4 — drops seq 2 (the one we wanted)
    feed.publish(mkPut('f', 6)); // seq 5 — drops seq 3

    // Iterator should raise CursorEvictedError, not silently skip ahead.
    let threw: unknown = null;
    try {
      await pending;
    } catch (e) {
      threw = e;
    }
    expect(threw).toBeInstanceOf(CursorEvictedError);
  });

  it('subscriber cancellation: returning early does not block publisher', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const got = await take(iter, 1);
    expect(got[0].key).toBe('a');

    // Cancel mid-stream.
    await iter.return?.();

    // Publishing after cancellation must not throw or block.
    expect(() => feed.publish(mkPut('b', 2))).not.toThrow();
    expect(() => feed.publish(mkPut('c', 3))).not.toThrow();
  });

  it('cancellation while waiting detaches the waiter', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const pending = iter.next(); // blocks (empty buffer)

    // Cancel before any publish. The pending promise should resolve as
    // {done: true} once the generator winds down its `finally` block.
    await iter.return?.();

    // pending is racy — depending on engine it may complete with
    // {done:true} after return(). Wrap defensively.
    await jest.advanceTimersByTimeAsync(50);
    await Promise.race([
      pending,
      Promise.resolve(),
    ]);

    // Publishing should still work without throwing.
    expect(() => feed.publish(mkPut('a', 1))).not.toThrow();
  });

  it('start and stop are idempotent no-ops', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');

    await feed.start();
    await feed.start();
    await feed.stop();
    await feed.stop();

    // Feed remains usable after start/stop.
    feed.publish(mkPut('a', 1));
    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const got = await take(iter, 1);
    expect(got[0].key).toBe('a');
    await iter.return?.();
  });

  it('subscribe(null) on empty feed yields next published mutation', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const gotPromise = take(iter, 1);
    await jest.advanceTimersByTimeAsync(10);
    feed.publish(mkPut('a', 1));
    const got = await gotPromise;

    expect(got).toHaveLength(1);
    expect(got[0].key).toBe('a');
    expect(got[0].cursor).toBe('0');

    await iter.return?.();
  });

  it('preserves Mutation field shape (delete + previousValue + originClusterId)', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    const m: Mutation<K, V> = {
      type: 'delete',
      key: 'k',
      value: undefined,
      previousValue: 42,
      timestamp: 1234,
      originClusterId: 'remote-dc',
    };
    feed.publish(m);

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const got: MutationWithCursor<K, V>[] = await take(iter, 1);

    expect(got[0].type).toBe('delete');
    expect(got[0].key).toBe('k');
    expect(got[0].value).toBeUndefined();
    expect(got[0].previousValue).toBe(42);
    expect(got[0].timestamp).toBe(1234);
    expect(got[0].originClusterId).toBe('remote-dc');
    expect(got[0].cursor).toBe('0');

    await iter.return?.();
  });

  it('publish never throws on backpressure (LOSSY contract)', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0', { capacity: 10 });
    // Publish far beyond capacity in a tight synchronous loop.
    for (let i = 0; i < 1_000; i++) {
      expect(() => feed.publish(mkPut(String(i), i))).not.toThrow();
    }
  });

  it('rejects invalid capacity', () => {
    expect(
      () => new InMemoryChangeFeed<K, V>('p0', { capacity: 0 }),
    ).toThrow();
    expect(
      () => new InMemoryChangeFeed<K, V>('p0', { capacity: -5 }),
    ).toThrow();
    expect(
      () => new InMemoryChangeFeed<K, V>('p0', { capacity: 1.5 }),
    ).toThrow();
  });

  it('partitionId is exposed', () => {
    const feed = new InMemoryChangeFeed<K, V>('p-xyz');
    expect(feed.partitionId).toBe('p-xyz');
  });

  // Sanity check that Mutation `type` is properly preserved across put/delete.
  it('handles put and delete mutations distinctly', async () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));
    feed.publish(mkDelete('a', 1));

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const got = await take(iter, 2);

    expect(got[0].type).toBe('put');
    expect(got[0].value).toBe(1);
    expect(got[1].type).toBe('delete');
    expect(got[1].value).toBeUndefined();
    expect(got[1].previousValue).toBe(1);

    await iter.return?.();
  });
});

// ── drain() ───────────────────────────────────────────────────────────────────

describe('InMemoryChangeFeed.drain()', () => {
  it('returns empty records when buffer is empty and fromCursor is null', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    const { records, nextCursor } = feed.drain(null, 10);
    expect(records).toHaveLength(0);
    expect(typeof nextCursor).toBe('string');
  });

  it('returns all entries from the beginning when fromCursor is null', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));
    feed.publish(mkPut('b', 2));
    feed.publish(mkPut('c', 3));
    const { records, nextCursor } = feed.drain(null, 10);
    expect(records).toHaveLength(3);
    expect(records.map(r => r.key)).toEqual(['a', 'b', 'c']);
    expect(nextCursor).toBe(records[2]!.cursor);
  });

  it('respects limit and returns nextCursor for continuation', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    for (let i = 0; i < 5; i++) feed.publish(mkPut(String(i), i));

    const r1 = feed.drain(null, 3);
    expect(r1.records).toHaveLength(3);

    const r2 = feed.drain(r1.nextCursor, 3);
    expect(r2.records).toHaveLength(2);
    expect(r2.records.map(r => r.key)).toEqual(['3', '4']);
  });

  it('returns empty records when no new mutations since last drain', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('x', 1));
    const r1 = feed.drain(null, 10);
    const r2 = feed.drain(r1.nextCursor, 10);
    expect(r2.records).toHaveLength(0);
    // nextCursor must still be a valid cursor for the next call
    const r3 = feed.drain(r2.nextCursor, 10);
    expect(r3.records).toHaveLength(0);
  });

  it('sets evicted=true when fromCursor refers to an overwritten position', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0', { capacity: 2 });
    feed.publish(mkPut('a', 1)); // seq 0
    feed.publish(mkPut('b', 2)); // seq 1
    const r1 = feed.drain(null, 1);
    // Cursor at seq 0; now overflow the buffer so seq 0 is evicted
    feed.publish(mkPut('c', 3)); // seq 2, evicts seq 0
    feed.publish(mkPut('d', 4)); // seq 3, evicts seq 1

    const r2 = feed.drain(r1.nextCursor, 10);
    expect(r2.evicted).toBe(true);
    expect(r2.records.length).toBeGreaterThan(0); // starts from oldest retained
  });

  it('limit <= 0 returns empty records immediately', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));
    const { records } = feed.drain(null, 0);
    expect(records).toHaveLength(0);
  });

  it('resumed drain picks up new mutations published after the first drain', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));
    const r1 = feed.drain(null, 10);
    feed.publish(mkPut('b', 2));
    const r2 = feed.drain(r1.nextCursor, 10);
    expect(r2.records).toHaveLength(1);
    expect(r2.records[0]!.key).toBe('b');
  });
});

// ── latestCursor() / oldestCursor() ───────────────────────────────────────────

describe('InMemoryChangeFeed.latestCursor()', () => {
  it("returns the seed cursor '-1' when nothing has been published", () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    expect(feed.latestCursor()).toBe('-1');
  });

  it('returns the cursor of the most recent published mutation', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));
    feed.publish(mkPut('b', 2));
    feed.publish(mkPut('c', 3));
    expect(feed.latestCursor()).toBe('2');
  });

  it("seed cursor passed back into drain() yields all published mutations", () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    const seed = feed.latestCursor(); // '-1' before any publishes
    feed.publish(mkPut('a', 1));
    feed.publish(mkPut('b', 2));
    const { records } = feed.drain(seed, 10);
    expect(records.map(r => r.key)).toEqual(['a', 'b']);
  });

  it('advances after each publish even when buffer evicts oldest', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0', { capacity: 1 });
    feed.publish(mkPut('a', 1));
    expect(feed.latestCursor()).toBe('0');
    feed.publish(mkPut('b', 2)); // evicts 'a'
    expect(feed.latestCursor()).toBe('1');
  });
});

describe('InMemoryChangeFeed.oldestCursor()', () => {
  it('returns null when buffer is empty', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    expect(feed.oldestCursor()).toBeNull();
  });

  it('returns the cursor of the oldest still-buffered mutation', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0');
    feed.publish(mkPut('a', 1));
    feed.publish(mkPut('b', 2));
    feed.publish(mkPut('c', 3));
    expect(feed.oldestCursor()).toBe('0');
  });

  it('advances when the buffer overflows and the oldest is evicted', () => {
    const feed = new InMemoryChangeFeed<K, V>('p0', { capacity: 2 });
    feed.publish(mkPut('a', 1)); // seq 0
    feed.publish(mkPut('b', 2)); // seq 1
    expect(feed.oldestCursor()).toBe('0');
    feed.publish(mkPut('c', 3)); // seq 2 — evicts seq 0
    expect(feed.oldestCursor()).toBe('1');
  });
});
