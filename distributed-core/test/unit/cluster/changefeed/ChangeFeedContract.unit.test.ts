/**
 * Phase B3 — `ChangeFeed<K,V>` contract suite.
 *
 * Parameterized so external (consumer-supplied) implementations can run the
 * same suite against their impl by importing `runChangeFeedContract` and
 * passing a factory + a `lossy` flag.
 *
 * The `lossy` flag toggles the eviction-error test on/off:
 *   - LOSSY impls (e.g. `InMemoryChangeFeed`) MUST throw `CursorEvictedError`
 *     when a subscriber's resume cursor has been dropped.
 *   - Non-lossy impls (durable WAL-backed) skip that test.
 */

import {
  InMemoryChangeFeed,
  CursorEvictedError,
} from '../../../../src/cluster/changefeed';
import type {
  ChangeFeed,
  Mutation,
  MutationWithCursor,
} from '../../../../src/cluster/changefeed';

type K = string;
type V = number;

function mkPut(key: K, value: V): Mutation<K, V> {
  return {
    type: 'put',
    key,
    value,
    previousValue: undefined,
    timestamp: Date.now(),
  };
}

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

export interface ChangeFeedContractFactory {
  /** Construct a feed with the given (small) capacity for eviction tests. */
  create(capacity: number): ChangeFeed<K, V>;
  /** Whether this impl is lossy (drops oldest on overflow). */
  lossy: boolean;
}

/**
 * The reusable contract suite. Call inside a `describe` to run.
 */
export function runChangeFeedContract(
  name: string,
  factory: ChangeFeedContractFactory,
): void {
  describe(`ChangeFeed contract — ${name}`, () => {
    it('append-then-tail: subscribe(null) sees prior publishes in order', async () => {
      const feed = factory.create(100);
      feed.publish(mkPut('a', 1));
      feed.publish(mkPut('b', 2));

      const iter = feed.subscribe(null)[Symbol.asyncIterator]();
      const got: MutationWithCursor<K, V>[] = await take(iter, 2);

      expect(got.map((m) => m.key)).toEqual(['a', 'b']);
      await iter.return?.();
    });

    it('cursor resumption: subscribe(cursor) yields strictly after that cursor', async () => {
      const feed = factory.create(100);
      feed.publish(mkPut('a', 1));
      feed.publish(mkPut('b', 2));
      feed.publish(mkPut('c', 3));

      // Drain to capture the 'b' cursor.
      const iterAll = feed.subscribe(null)[Symbol.asyncIterator]();
      const all = await take(iterAll, 3);
      await iterAll.return?.();

      const bCursor = all[1].cursor;
      const iter = feed.subscribe(bCursor)[Symbol.asyncIterator]();
      const got = await take(iter, 1);
      expect(got).toHaveLength(1);
      expect(got[0].key).toBe('c');
      await iter.return?.();
    });

    it('concurrent subscribers each see all subsequent mutations', async () => {
      const feed = factory.create(100);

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

    if (factory.lossy) {
      it('lossy: cursor referring to evicted mutation throws CursorEvictedError', async () => {
        const feed = factory.create(2);

        feed.publish(mkPut('a', 1)); // seq 0
        feed.publish(mkPut('b', 2)); // seq 1

        // Capture cursor for 'a'.
        const iterAll = feed.subscribe(null)[Symbol.asyncIterator]();
        const seen = await take(iterAll, 2);
        await iterAll.return?.();
        const aCursor = seen[0].cursor;

        // Force eviction of 'a'.
        feed.publish(mkPut('c', 3)); // drops seq 0
        feed.publish(mkPut('d', 4)); // drops seq 1
        feed.publish(mkPut('e', 5)); // drops seq 2

        const iter = feed.subscribe(aCursor)[Symbol.asyncIterator]();
        let threw: unknown = null;
        try {
          await iter.next();
        } catch (e) {
          threw = e;
        }
        expect(threw).toBeInstanceOf(CursorEvictedError);
      });
    }
  });
}

// --- Run the suite against the in-memory ref impl --------------------------

runChangeFeedContract('InMemoryChangeFeed', {
  create: (capacity: number) =>
    new InMemoryChangeFeed<K, V>('p-contract', { capacity }),
  lossy: true,
});
