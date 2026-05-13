/**
 * Phase B3 — `DurableChangeFeed` unit tests.
 *
 * Covers the WAL-backed durable change-feed contract:
 *   1. Basic publish/subscribe
 *   2. Resume from cursor
 *   3. Tailing (subscriber awaits new mutations)
 *   4. Segment rotation
 *   5. Retention pruning
 *   6. CursorEvictedError on pruned segments
 *   7. Crash recovery
 *   8. Concurrent subscribers
 */

import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

import {
  DurableChangeFeed,
  CursorEvictedError,
} from '../../../../src/cluster/changefeed';
import type {
  Mutation,
  MutationWithCursor,
  DurableChangeFeedOptions,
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
 * Pull at most `n` mutations from an async iterator. Bails out after a
 * timeout to avoid hanging the suite on regressions.
 */
async function take<T>(
  iter: AsyncIterator<T>,
  n: number,
  timeoutMs = 2_000,
): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < n; i++) {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ done: true; value: undefined }>((resolve) => {
      timer = setTimeout(
        () => resolve({ done: true, value: undefined }),
        timeoutMs,
      );
    });
    const result = await Promise.race([iter.next(), timeout]);
    if (timer !== undefined) clearTimeout(timer);
    if (result.done) break;
    out.push(result.value);
  }
  return out;
}

/** Create a temp dir for test data. */
async function makeTmpDir(): Promise<string> {
  return fsp.mkdtemp(path.join(os.tmpdir(), 'durable-cf-test-'));
}

/** Recursively remove a directory. */
async function rmDir(dir: string): Promise<void> {
  await fsp.rm(dir, { recursive: true, force: true });
}

describe('DurableChangeFeed', () => {
  let dataDir: string;
  let feed: DurableChangeFeed<K, V>;

  beforeEach(async () => {
    dataDir = await makeTmpDir();
  });

  afterEach(async () => {
    if (feed) {
      try {
        await feed.stop();
      } catch {
        // ignore
      }
    }
    await rmDir(dataDir);
  });

  // -------------------------------------------------------------------------
  // 1. Basic publish/subscribe
  // -------------------------------------------------------------------------

  it('publishes mutations and delivers them via subscribe(null)', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    await feed.start();

    const count = 100;
    for (let i = 0; i < count; i++) {
      feed.publish(mkPut(`key-${i}`, i));
    }

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const results = await take(iter, count);
    await iter.return!();

    expect(results).toHaveLength(count);
    for (let i = 0; i < count; i++) {
      expect(results[i]!.type).toBe('put');
      expect(results[i]!.key).toBe(`key-${i}`);
      expect(results[i]!.value).toBe(i);
      expect(results[i]!.cursor).toBeDefined();
    }
  });

  it('preserves delete mutations with previousValue', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    await feed.start();

    feed.publish(mkPut('a', 1));
    feed.publish(mkDelete('a', 1));

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const results = await take(iter, 2);
    await iter.return!();

    expect(results[0]!.type).toBe('put');
    expect(results[0]!.key).toBe('a');
    expect(results[0]!.value).toBe(1);

    expect(results[1]!.type).toBe('delete');
    expect(results[1]!.key).toBe('a');
    expect(results[1]!.value).toBeUndefined();
    expect(results[1]!.previousValue).toBe(1);
  });

  // -------------------------------------------------------------------------
  // 2. Resume from cursor
  // -------------------------------------------------------------------------

  it('resumes from a cursor — subscriber picks up where it left off', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    await feed.start();

    for (let i = 0; i < 100; i++) {
      feed.publish(mkPut(`key-${i}`, i));
    }

    // Read first 50.
    const iter1 = feed.subscribe(null)[Symbol.asyncIterator]();
    const first50 = await take(iter1, 50);
    await iter1.return!();
    expect(first50).toHaveLength(50);

    // Resume from last cursor.
    const resumeCursor = first50[49]!.cursor;
    const iter2 = feed.subscribe(resumeCursor)[Symbol.asyncIterator]();
    const next50 = await take(iter2, 50);
    await iter2.return!();

    expect(next50).toHaveLength(50);
    expect(next50[0]!.key).toBe('key-50');
    expect(next50[49]!.key).toBe('key-99');
  });

  // -------------------------------------------------------------------------
  // 3. Tailing — subscriber awaits new mutations
  // -------------------------------------------------------------------------

  it('subscriber blocks when caught up and wakes on new publish', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    await feed.start();

    feed.publish(mkPut('a', 1));

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const first = await take(iter, 1);
    expect(first).toHaveLength(1);
    expect(first[0]!.key).toBe('a');

    // Subscriber should now be blocked waiting. Publish after a tick.
    const tailPromise = iter.next();

    // Small delay to ensure subscriber is actually waiting.
    await new Promise((r) => setTimeout(r, 50));

    feed.publish(mkPut('b', 2));

    const result = await tailPromise;
    expect(result.done).toBe(false);
    expect(result.value!.key).toBe('b');
    expect(result.value!.value).toBe(2);

    await iter.return!();
  });

  it('subscriber terminates when feed is stopped', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    await feed.start();

    feed.publish(mkPut('a', 1));

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    await take(iter, 1); // consume the one mutation

    // Now subscriber is blocked.
    const tailPromise = iter.next();
    await new Promise((r) => setTimeout(r, 20));
    await feed.stop();

    const result = await tailPromise;
    expect(result.done).toBe(true);
  });

  // -------------------------------------------------------------------------
  // 4. Segment rotation
  // -------------------------------------------------------------------------

  it('rotates segments when size threshold is exceeded', async () => {
    // Small segment size to force rotation.
    feed = new DurableChangeFeed('partition-1', {
      dataDir,
      segmentSizeBytes: 256, // very small — forces rotation quickly
    });
    await feed.start();

    // Publish enough to trigger multiple rotations.
    for (let i = 0; i < 50; i++) {
      feed.publish(mkPut(`key-${i}`, i * 100));
    }

    // Verify segment files exist.
    const files = await fsp.readdir(dataDir);
    const segmentFiles = files.filter((f) => f.startsWith('segment-'));
    expect(segmentFiles.length).toBeGreaterThan(0);

    // All mutations should still be readable.
    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const results = await take(iter, 50);
    await iter.return!();

    expect(results).toHaveLength(50);
    for (let i = 0; i < 50; i++) {
      expect(results[i]!.key).toBe(`key-${i}`);
      expect(results[i]!.value).toBe(i * 100);
    }
  });

  it('reads seamlessly span rotated segments', async () => {
    feed = new DurableChangeFeed('partition-1', {
      dataDir,
      segmentSizeBytes: 128,
    });
    await feed.start();

    for (let i = 0; i < 30; i++) {
      feed.publish(mkPut(`k${i}`, i));
    }

    // Subscribe from beginning and verify order.
    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const all = await take(iter, 30);
    await iter.return!();

    expect(all).toHaveLength(30);
    for (let i = 0; i < 30; i++) {
      expect(all[i]!.key).toBe(`k${i}`);
    }
  });

  // -------------------------------------------------------------------------
  // 5. Retention pruning
  // -------------------------------------------------------------------------

  it('prunes segments older than retentionMs', async () => {
    feed = new DurableChangeFeed('partition-1', {
      dataDir,
      segmentSizeBytes: 128,
      retentionMs: 100, // 100ms retention
    });
    await feed.start();

    // Publish enough to create some rotated segments.
    for (let i = 0; i < 20; i++) {
      feed.publish(mkPut(`key-${i}`, i));
    }

    const filesBefore = await fsp.readdir(dataDir);
    const segsBefore = filesBefore.filter((f) => f.startsWith('segment-'));
    expect(segsBefore.length).toBeGreaterThan(0);

    // Wait for retention to expire.
    await new Promise((r) => setTimeout(r, 200));

    // Trigger pruning manually (the timer interval is 60s).
    // Access the private method via casting for testing.
    (feed as any).doPrune();

    const filesAfter = await fsp.readdir(dataDir);
    const segsAfter = filesAfter.filter((f) => f.startsWith('segment-'));
    expect(segsAfter.length).toBeLessThan(segsBefore.length);
  });

  it('prunes oldest segments when total size exceeds retentionBytes', async () => {
    feed = new DurableChangeFeed('partition-1', {
      dataDir,
      segmentSizeBytes: 128,
      retentionBytes: 512, // very low
      retentionMs: 86_400_000, // don't prune by time
    });
    await feed.start();

    // Publish enough to create many segments.
    for (let i = 0; i < 50; i++) {
      feed.publish(mkPut(`key-${i}`, i));
    }

    // Trigger prune.
    (feed as any).doPrune();

    // Compute remaining total size.
    const files = await fsp.readdir(dataDir);
    let totalSize = 0;
    for (const f of files) {
      if (f.startsWith('segment-') || f === 'active.log') {
        const stat = await fsp.stat(path.join(dataDir, f));
        totalSize += stat.size;
      }
    }

    // Should be approximately within retentionBytes (or at least reduced).
    // The active segment is never pruned, so total might slightly exceed
    // retentionBytes due to the active segment's size.
    const activeSize = (await fsp.stat(path.join(dataDir, 'active.log'))).size;
    const segsSize = totalSize - activeSize;
    // After pruning, remaining segments + active should be <= retentionBytes
    // (or close to it — the prune only removes full segments, doesn't split them).
    expect(totalSize).toBeLessThanOrEqual(512 + activeSize + 128); // some tolerance
  });

  // -------------------------------------------------------------------------
  // 6. CursorEvictedError
  // -------------------------------------------------------------------------

  it('throws CursorEvictedError when cursor references a pruned segment', async () => {
    feed = new DurableChangeFeed('partition-1', {
      dataDir,
      segmentSizeBytes: 128,
      retentionMs: 50,
    });
    await feed.start();

    // Publish and get a cursor from an early segment.
    for (let i = 0; i < 10; i++) {
      feed.publish(mkPut(`key-${i}`, i));
    }

    const iter1 = feed.subscribe(null)[Symbol.asyncIterator]();
    const first = await take(iter1, 1);
    await iter1.return!();
    const earlyCursor = first[0]!.cursor;

    // Publish more to force rotation.
    for (let i = 10; i < 30; i++) {
      feed.publish(mkPut(`key-${i}`, i));
    }

    // Wait for retention to expire and prune.
    await new Promise((r) => setTimeout(r, 100));
    (feed as any).doPrune();

    // Attempt to subscribe from the evicted cursor.
    const iter2 = feed.subscribe(earlyCursor)[Symbol.asyncIterator]();
    await expect(iter2.next()).rejects.toThrow(CursorEvictedError);
  });

  // -------------------------------------------------------------------------
  // 7. Crash recovery
  // -------------------------------------------------------------------------

  it('recovers mutations after restart without calling stop()', async () => {
    const feed1 = new DurableChangeFeed<K, V>('partition-1', {
      dataDir,
      segmentSizeBytes: 128,
    });
    await feed1.start();

    const count = 20;
    for (let i = 0; i < count; i++) {
      feed1.publish(mkPut(`key-${i}`, i));
    }

    // Simulate crash: do NOT call stop(). Just close the fd.
    // The data is in OS page cache (from writeSync) and on disk (segments).
    // Force close to simulate abrupt termination.
    if ((feed1 as any).activeFd !== null) {
      fs.closeSync((feed1 as any).activeFd);
      (feed1 as any).activeFd = null;
    }
    (feed1 as any).started = false;

    // Create a new instance on the same directory.
    feed = new DurableChangeFeed('partition-1', {
      dataDir,
      segmentSizeBytes: 128,
    });
    await feed.start();

    // Should be able to read all previously published mutations.
    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const results = await take(iter, count);
    await iter.return!();

    expect(results).toHaveLength(count);
    for (let i = 0; i < count; i++) {
      expect(results[i]!.key).toBe(`key-${i}`);
      expect(results[i]!.value).toBe(i);
    }

    // New publishes should continue from the recovered sequence.
    feed.publish(mkPut('new-key', 999));

    const iter2 = feed.subscribe(results[count - 1]!.cursor)[Symbol.asyncIterator]();
    const newResults = await take(iter2, 1);
    await iter2.return!();

    expect(newResults).toHaveLength(1);
    expect(newResults[0]!.key).toBe('new-key');
    expect(newResults[0]!.value).toBe(999);
  });

  // -------------------------------------------------------------------------
  // 8. Concurrent subscribers
  // -------------------------------------------------------------------------

  it('supports multiple concurrent subscribers at different positions', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    await feed.start();

    // Publish initial batch.
    for (let i = 0; i < 50; i++) {
      feed.publish(mkPut(`key-${i}`, i));
    }

    // Subscriber A: starts from beginning.
    const iterA = feed.subscribe(null)[Symbol.asyncIterator]();
    const batchA1 = await take(iterA, 20);
    expect(batchA1).toHaveLength(20);
    expect(batchA1[0]!.key).toBe('key-0');

    // Subscriber B: starts from cursor after first 10.
    const cursorAfter10 = batchA1[9]!.cursor;
    const iterB = feed.subscribe(cursorAfter10)[Symbol.asyncIterator]();
    const batchB1 = await take(iterB, 10);
    expect(batchB1).toHaveLength(10);
    expect(batchB1[0]!.key).toBe('key-10');

    // Subscriber C: starts from null (beginning).
    const iterC = feed.subscribe(null)[Symbol.asyncIterator]();
    const batchC1 = await take(iterC, 50);
    expect(batchC1).toHaveLength(50);
    expect(batchC1[49]!.key).toBe('key-49');

    // Publish more — all tailing subscribers should wake and receive.
    const tailA = iterA.next(); // A is at position 20, should get key-20
    const tailB = iterB.next(); // B is at position 20, should get key-20
    const tailC = iterC.next(); // C is at position 50, will block

    await new Promise((r) => setTimeout(r, 30));

    feed.publish(mkPut('key-50', 50));

    // A and B should get their respective next mutations immediately (from disk).
    const resultA = await tailA;
    expect(resultA.done).toBe(false);
    expect(resultA.value!.key).toBe('key-20');

    const resultB = await tailB;
    expect(resultB.done).toBe(false);
    expect(resultB.value!.key).toBe('key-20');

    // C was caught up — should get the new mutation.
    const resultC = await tailC;
    expect(resultC.done).toBe(false);
    expect(resultC.value!.key).toBe('key-50');

    await iterA.return!();
    await iterB.return!();
    await iterC.return!();
  });

  // -------------------------------------------------------------------------
  // Additional edge cases
  // -------------------------------------------------------------------------

  it('subscribe(null) on empty feed blocks until first publish', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    await feed.start();

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const tailPromise = iter.next();

    await new Promise((r) => setTimeout(r, 50));
    feed.publish(mkPut('first', 1));

    const result = await tailPromise;
    expect(result.done).toBe(false);
    expect(result.value!.key).toBe('first');
    expect(result.value!.value).toBe(1);

    await iter.return!();
  });

  it('preserves originClusterId through serialization roundtrip', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    await feed.start();

    const mutation: Mutation<K, V> = {
      type: 'put',
      key: 'replicated-key',
      value: 42,
      previousValue: undefined,
      timestamp: Date.now(),
      originClusterId: 'cluster-west-2',
    };
    feed.publish(mutation);

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const results = await take(iter, 1);
    await iter.return!();

    expect(results[0]!.originClusterId).toBe('cluster-west-2');
  });

  it('handles publish before start gracefully (no-op)', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    // Don't start yet.
    expect(() => feed.publish(mkPut('a', 1))).not.toThrow();
    await feed.start();

    // Should have nothing to read.
    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const tailPromise = iter.next();
    await new Promise((r) => setTimeout(r, 50));

    // Publish now.
    feed.publish(mkPut('b', 2));
    const result = await tailPromise;
    expect(result.value!.key).toBe('b');

    await iter.return!();
  });

  it('start() is idempotent', async () => {
    feed = new DurableChangeFeed('partition-1', { dataDir });
    await feed.start();
    await feed.start(); // no-op, no error

    feed.publish(mkPut('a', 1));
    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const results = await take(iter, 1);
    await iter.return!();
    expect(results[0]!.key).toBe('a');
  });

  it('tailing subscriber receives mutations across a rotation boundary', async () => {
    feed = new DurableChangeFeed('partition-1', {
      dataDir,
      segmentSizeBytes: 200,
    });
    await feed.start();

    // Publish a few mutations (within one segment).
    feed.publish(mkPut('a', 1));
    feed.publish(mkPut('b', 2));

    const iter = feed.subscribe(null)[Symbol.asyncIterator]();
    const initial = await take(iter, 2);
    expect(initial).toHaveLength(2);

    // Now the subscriber is tailing. Publish enough to trigger rotation.
    // Each mutation is ~50-80 bytes, so ~4 should exceed 200 bytes.
    const tailPromise = iter.next();
    await new Promise((r) => setTimeout(r, 20));

    feed.publish(mkPut('c', 3));
    feed.publish(mkPut('d', 4));
    feed.publish(mkPut('e', 5));
    feed.publish(mkPut('f', 6));
    feed.publish(mkPut('g', 7));

    const result = await tailPromise;
    expect(result.done).toBe(false);
    expect(result.value!.key).toBe('c');

    // Read the rest.
    const rest = await take(iter, 4);
    expect(rest.map((r) => r.key)).toEqual(['d', 'e', 'f', 'g']);

    await iter.return!();
  });
});
