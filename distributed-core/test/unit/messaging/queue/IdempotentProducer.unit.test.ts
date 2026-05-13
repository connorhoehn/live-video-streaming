/**
 * Unit tests for the idempotent producer + dedup store (T2 / library-expansion-3).
 *
 * Coverage (DedupStore):
 *   - putIfAbsent: reserves on absent; rejects with existingId on live;
 *     overwrites after expiry; honors injected clock
 *   - get: null on absent; null on expired (with cleanup); value on live
 *   - invalidate: removes entry; subsequent putIfAbsent succeeds
 *   - size: lazy sweep; clear wipes everything
 *
 * Coverage (IdempotentProducer):
 *   - send without dedupKey: pass-through; { accepted: true, id }
 *   - send with fresh dedupKey: reserves, enqueues, returns accepted
 *   - send repeat dedupKey within window: dropped, returns existingId
 *   - send after window expiry: re-accepted with new id
 *   - send when sink throws: reservation rolled back; future retry succeeds
 *   - constructor rejects windowMs <= 0
 *   - default windowMs is 5 * 60 * 1000 (SQS-style)
 */

import {
  InMemoryDedupStore,
  InMemoryIdempotentProducer,
  type DedupStore,
  type ProducerSink,
} from '../../../../src/messaging/queue';
import { wrap, type Envelope } from '../../../../src/messaging/envelope/Envelope';

// ---------------------------------------------------------------------------
// DedupStore
// ---------------------------------------------------------------------------

describe('InMemoryDedupStore (T2) — putIfAbsent', () => {
  it('reserves on absent key', () => {
    const store = new InMemoryDedupStore({ now: () => 1_000 });
    const result = store.putIfAbsent('key-a', 'id-1', 5_000);
    expect(result).toEqual({ reserved: true });
  });

  it('rejects with existingId on live key', () => {
    const store = new InMemoryDedupStore({ now: () => 1_000 });
    store.putIfAbsent('key-a', 'id-1', 5_000);
    const result = store.putIfAbsent('key-a', 'id-2', 5_000);
    expect(result).toEqual({ reserved: false, existingId: 'id-1' });
  });

  it('overwrites after expiry (lazy)', () => {
    let now = 1_000;
    const store = new InMemoryDedupStore({ now: () => now });
    store.putIfAbsent('key-a', 'id-1', 5_000); // expires at 6_000
    now = 7_000;
    const result = store.putIfAbsent('key-a', 'id-2', 5_000);
    expect(result).toEqual({ reserved: true });
    expect(store.get('key-a')).toBe('id-2');
  });

  it('honors per-call nowMs override', () => {
    const store = new InMemoryDedupStore({ now: () => 1_000 });
    store.putIfAbsent('key-a', 'id-1', 5_000, 1_000); // expires at 6_000
    // Call with explicit nowMs past expiry — should overwrite.
    const result = store.putIfAbsent('key-a', 'id-2', 5_000, 7_000);
    expect(result).toEqual({ reserved: true });
  });
});

describe('InMemoryDedupStore (T2) — get', () => {
  it('returns null for absent key', () => {
    const store = new InMemoryDedupStore();
    expect(store.get('nope')).toBeNull();
  });

  it('returns the stored id for live key', () => {
    const store = new InMemoryDedupStore({ now: () => 1_000 });
    store.putIfAbsent('key-a', 'id-1', 5_000);
    expect(store.get('key-a')).toBe('id-1');
  });

  it('returns null for expired key and cleans up lazily', () => {
    let now = 1_000;
    const store = new InMemoryDedupStore({ now: () => now });
    store.putIfAbsent('key-a', 'id-1', 5_000);
    now = 7_000;
    expect(store.get('key-a')).toBeNull();
    // Cleanup: subsequent putIfAbsent should reserve cleanly.
    expect(store.putIfAbsent('key-a', 'id-2', 5_000)).toEqual({ reserved: true });
  });
});

describe('InMemoryDedupStore (T2) — invalidate / size / clear', () => {
  it('invalidate removes the entry; future putIfAbsent reserves', () => {
    const store = new InMemoryDedupStore({ now: () => 1_000 });
    store.putIfAbsent('key-a', 'id-1', 5_000);
    store.invalidate('key-a');
    expect(store.get('key-a')).toBeNull();
    expect(store.putIfAbsent('key-a', 'id-2', 5_000)).toEqual({ reserved: true });
  });

  it('invalidate is a no-op for missing key', () => {
    const store = new InMemoryDedupStore();
    expect(() => store.invalidate('ghost')).not.toThrow();
  });

  it('size sweeps expired entries lazily', () => {
    let now = 1_000;
    const store = new InMemoryDedupStore({ now: () => now });
    store.putIfAbsent('a', 'id-a', 5_000);
    store.putIfAbsent('b', 'id-b', 5_000);
    expect(store.size()).toBe(2);
    now = 7_000;
    expect(store.size()).toBe(0);
  });

  it('clear wipes all entries', () => {
    const store = new InMemoryDedupStore({ now: () => 1_000 });
    store.putIfAbsent('a', 'id-a', 5_000);
    store.putIfAbsent('b', 'id-b', 5_000);
    store.clear();
    expect(store.size()).toBe(0);
    expect(store.get('a')).toBeNull();
    // After clear, putIfAbsent should reserve fresh.
    expect(store.putIfAbsent('a', 'id-c', 5_000)).toEqual({ reserved: true });
  });
});

// ---------------------------------------------------------------------------
// IdempotentProducer
// ---------------------------------------------------------------------------

interface JobBody {
  jobId: string;
}

function makeSink(): ProducerSink<JobBody> & { calls: Array<Envelope<JobBody>> } {
  const calls: Array<Envelope<JobBody>> = [];
  return {
    calls,
    async enqueue(env) {
      calls.push(env);
    },
  };
}

function makeFailingSink(err = new Error('downstream-down')): ProducerSink<JobBody> {
  return {
    async enqueue() {
      throw err;
    },
  };
}

describe('InMemoryIdempotentProducer (T2) — constructor', () => {
  it('rejects windowMs <= 0', () => {
    const dedupStore = new InMemoryDedupStore();
    const sink = makeSink();
    expect(
      () =>
        new InMemoryIdempotentProducer<JobBody>({
          sink,
          dedupStore,
          windowMs: 0,
        }),
    ).toThrow();
  });

  it('uses 5 * 60 * 1000 ms default windowMs (SQS-style)', async () => {
    let now = 0;
    const dedupStore = new InMemoryDedupStore({ now: () => now });
    const sink = makeSink();
    const producer = new InMemoryIdempotentProducer<JobBody>({
      sink,
      dedupStore,
      now: () => now,
    });

    // Send under default window (no `windowMs` supplied to producer).
    await producer.send(wrap({ jobId: 'a' }, { id: 'env-1', dedupKey: 'k' }));
    // 4 min later: still in window — duplicate dropped.
    now = 4 * 60 * 1_000;
    const r2 = await producer.send(wrap({ jobId: 'a' }, { id: 'env-2', dedupKey: 'k' }));
    expect(r2).toEqual({ accepted: false, existingId: 'env-1' });
    // Just past 5 minutes — accepted again.
    now = 5 * 60 * 1_000 + 1;
    const r3 = await producer.send(wrap({ jobId: 'a' }, { id: 'env-3', dedupKey: 'k' }));
    expect(r3).toEqual({ accepted: true, id: 'env-3' });
  });
});

describe('InMemoryIdempotentProducer (T2) — send', () => {
  it('passes through when env.dedupKey is undefined', async () => {
    const sink = makeSink();
    const dedupStore = new InMemoryDedupStore();
    const producer = new InMemoryIdempotentProducer<JobBody>({ sink, dedupStore });
    const env = wrap({ jobId: 'a' }, { id: 'env-1' });
    const result = await producer.send(env);
    expect(result).toEqual({ accepted: true, id: 'env-1' });
    expect(sink.calls).toHaveLength(1);
    expect(dedupStore.size()).toBe(0);
  });

  it('reserves + enqueues on fresh dedupKey', async () => {
    const sink = makeSink();
    const dedupStore = new InMemoryDedupStore({ now: () => 1_000 });
    const producer = new InMemoryIdempotentProducer<JobBody>({
      sink,
      dedupStore,
      windowMs: 5_000,
      now: () => 1_000,
    });
    const env = wrap({ jobId: 'a' }, { id: 'env-1', dedupKey: 'tx-1' });
    const result = await producer.send(env);
    expect(result).toEqual({ accepted: true, id: 'env-1' });
    expect(sink.calls.map((e) => e.id)).toEqual(['env-1']);
    expect(dedupStore.get('tx-1')).toBe('env-1');
  });

  it('drops repeat dedupKey within window with existingId', async () => {
    const sink = makeSink();
    let now = 1_000;
    const dedupStore = new InMemoryDedupStore({ now: () => now });
    const producer = new InMemoryIdempotentProducer<JobBody>({
      sink,
      dedupStore,
      windowMs: 5_000,
      now: () => now,
    });
    const first = wrap({ jobId: 'a' }, { id: 'env-1', dedupKey: 'tx-1' });
    const second = wrap({ jobId: 'a' }, { id: 'env-2', dedupKey: 'tx-1' });

    const r1 = await producer.send(first);
    expect(r1).toEqual({ accepted: true, id: 'env-1' });

    now = 3_000; // still in window
    const r2 = await producer.send(second);
    expect(r2).toEqual({ accepted: false, existingId: 'env-1' });
    expect(sink.calls.map((e) => e.id)).toEqual(['env-1']); // only one delivery
  });

  it('re-accepts dedupKey after window expiry', async () => {
    const sink = makeSink();
    let now = 1_000;
    const dedupStore = new InMemoryDedupStore({ now: () => now });
    const producer = new InMemoryIdempotentProducer<JobBody>({
      sink,
      dedupStore,
      windowMs: 5_000,
      now: () => now,
    });

    await producer.send(wrap({ jobId: 'a' }, { id: 'env-1', dedupKey: 'tx-1' }));
    now = 10_000; // past expiry
    const r2 = await producer.send(wrap({ jobId: 'a' }, { id: 'env-2', dedupKey: 'tx-1' }));
    expect(r2).toEqual({ accepted: true, id: 'env-2' });
    expect(sink.calls.map((e) => e.id)).toEqual(['env-1', 'env-2']);
  });

  it('rolls back reservation when sink throws; future retry succeeds', async () => {
    const sink = makeFailingSink(new Error('boom'));
    const dedupStore = new InMemoryDedupStore({ now: () => 1_000 });
    const producer = new InMemoryIdempotentProducer<JobBody>({
      sink,
      dedupStore,
      windowMs: 5_000,
      now: () => 1_000,
    });
    const env = wrap({ jobId: 'a' }, { id: 'env-1', dedupKey: 'tx-1' });

    await expect(producer.send(env)).rejects.toThrow('boom');
    // Reservation was rolled back.
    expect(dedupStore.get('tx-1')).toBeNull();

    // Retry with a working sink succeeds.
    const goodSink = makeSink();
    const retryProducer = new InMemoryIdempotentProducer<JobBody>({
      sink: goodSink,
      dedupStore,
      windowMs: 5_000,
      now: () => 1_000,
    });
    const retryResult = await retryProducer.send(env);
    expect(retryResult).toEqual({ accepted: true, id: 'env-1' });
    expect(goodSink.calls).toHaveLength(1);
  });

  it('handles concurrent sends with same dedupKey: one wins, rest dedupe', async () => {
    // Mock a slow sink so the await gap is observable.
    let resolveEnqueue!: () => void;
    const enqueueGate = new Promise<void>((r) => {
      resolveEnqueue = r;
    });
    const calls: Array<Envelope<JobBody>> = [];
    const sink: ProducerSink<JobBody> = {
      async enqueue(env) {
        calls.push(env);
        await enqueueGate;
      },
    };
    const dedupStore = new InMemoryDedupStore({ now: () => 1_000 });
    const producer = new InMemoryIdempotentProducer<JobBody>({
      sink,
      dedupStore,
      windowMs: 5_000,
      now: () => 1_000,
    });

    const env1 = wrap({ jobId: 'a' }, { id: 'env-1', dedupKey: 'tx-1' });
    const env2 = wrap({ jobId: 'a' }, { id: 'env-2', dedupKey: 'tx-1' });
    const env3 = wrap({ jobId: 'a' }, { id: 'env-3', dedupKey: 'tx-1' });

    // Fire all three; the first one's putIfAbsent succeeds, then it
    // awaits the slow enqueue. The next two should hit the dedup path
    // immediately (atomic putIfAbsent, no race).
    const p1 = producer.send(env1);
    const p2 = producer.send(env2);
    const p3 = producer.send(env3);

    // Let microtasks settle so the dedup-rejected sends complete first.
    await new Promise((r) => setImmediate(r));
    resolveEnqueue();

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect(r1).toEqual({ accepted: true, id: 'env-1' });
    expect(r2).toEqual({ accepted: false, existingId: 'env-1' });
    expect(r3).toEqual({ accepted: false, existingId: 'env-1' });
    expect(calls).toHaveLength(1);
    expect(calls[0].id).toBe('env-1');
  });

  it('typecheck: reference impl satisfies IdempotentProducer<T>', () => {
    const sink = makeSink();
    const dedupStore: DedupStore = new InMemoryDedupStore();
    const producer = new InMemoryIdempotentProducer<JobBody>({ sink, dedupStore });
    expect(producer).toBeDefined();
  });
});
