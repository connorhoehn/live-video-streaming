/**
 * Unit tests for LogReplicator + LogReplicaReceiver.
 *
 * Tests cover: entry shipping, ack tracking, catch-up, buffer management,
 * multi-replica scenarios, and transport failures.
 */

import { LogReplicator } from '../../../src/cluster/replication/logReplica/LogReplicator';
import {
  LogReplicaReceiver,
  InMemoryLogReplicaTransport,
} from '../../../src/cluster/replication/logReplica/LogReplicaReceiver';
import type {
  LogReplicaTransport,
  SequencedEntry,
} from '../../../src/cluster/replication/logReplica/LogReplicator';

const tick = (ms = 0) => new Promise<void>((r) => setTimeout(r, ms));

describe('LogReplicator + LogReplicaReceiver', () => {
  let receiver: LogReplicaReceiver<string>;
  let transport: InMemoryLogReplicaTransport<string>;
  let replicator: LogReplicator<string>;

  beforeEach(() => {
    receiver = new LogReplicaReceiver<string>({ maxEntries: 1000 });
    transport = new InMemoryLogReplicaTransport<string>(receiver);
    replicator = new LogReplicator<string>({
      replicas: [transport],
      maxBatchSize: 10,
      syncIntervalMs: 50,
      maxBufferSize: 100,
    });
  });

  afterEach(async () => {
    await replicator.stop();
  });

  it('should assign monotonically increasing sequence numbers', () => {
    const seq1 = replicator.enqueue('entry-1');
    const seq2 = replicator.enqueue('entry-2');
    const seq3 = replicator.enqueue('entry-3');

    expect(seq1).toBe(1);
    expect(seq2).toBe(2);
    expect(seq3).toBe(3);
    expect(replicator.getCurrentSeq()).toBe(3);
  });

  it('should ship entries to receiver on flush', async () => {
    replicator.enqueue('hello');
    replicator.enqueue('world');

    await replicator.flush();

    expect(receiver.getAcknowledgedSeq()).toBe(2);
    expect(receiver.getEntryCount()).toBe(2);
    expect(receiver.getRawEntries(1, 2)).toEqual(['hello', 'world']);
  });

  it('should track per-replica ack sequences', async () => {
    const receiver2 = new LogReplicaReceiver<string>();
    const transport2 = new InMemoryLogReplicaTransport<string>(receiver2);

    const multiReplicator = new LogReplicator<string>({
      replicas: [transport, transport2],
      maxBatchSize: 50,
    });

    multiReplicator.enqueue('a');
    multiReplicator.enqueue('b');
    await multiReplicator.flush();

    expect(multiReplicator.getReplicaAckSeq(transport)).toBe(2);
    expect(multiReplicator.getReplicaAckSeq(transport2)).toBe(2);
    expect(multiReplicator.getMinAckSeq()).toBe(2);

    await multiReplicator.stop();
  });

  it('should handle transport failure gracefully and retry on next flush', async () => {
    let shouldFail = true;
    const failingTransport: LogReplicaTransport<string> = {
      async send(_entries: SequencedEntry<string>[]): Promise<number> {
        if (shouldFail) throw new Error('network down');
        return _entries[_entries.length - 1].seq;
      },
      async getAcknowledgedSeq(): Promise<number> {
        return 0;
      },
    };

    const r = new LogReplicator<string>({
      replicas: [failingTransport],
      maxBatchSize: 50,
    });

    r.enqueue('x');
    await r.flush();
    expect(r.getReplicaAckSeq(failingTransport)).toBe(0);

    // Recover and flush again
    shouldFail = false;
    await r.flush();
    expect(r.getReplicaAckSeq(failingTransport)).toBe(1);

    await r.stop();
  });

  it('should catch up a lagging replica', async () => {
    replicator.enqueue('e1');
    replicator.enqueue('e2');
    replicator.enqueue('e3');

    // First flush sends all entries
    await replicator.flush();
    expect(receiver.getAcknowledgedSeq()).toBe(3);

    // Simulate a new receiver that starts at 0
    const newReceiver = new LogReplicaReceiver<string>();
    const newTransport = new InMemoryLogReplicaTransport<string>(newReceiver);

    const catchUpReplicator = new LogReplicator<string>({
      replicas: [newTransport],
      maxBatchSize: 50,
    });

    // Load entries for catch-up
    catchUpReplicator.loadForCatchUp([
      { seq: 1, entry: 'e1' },
      { seq: 2, entry: 'e2' },
      { seq: 3, entry: 'e3' },
    ]);

    await catchUpReplicator.catchUpReplica(newTransport);
    expect(newReceiver.getAcknowledgedSeq()).toBe(3);
    expect(newReceiver.getEntryCount()).toBe(3);

    await catchUpReplicator.stop();
  });

  it('should enforce buffer size limits (evict oldest)', () => {
    const smallBufReplicator = new LogReplicator<string>({
      replicas: [transport],
      maxBufferSize: 5,
    });

    for (let i = 1; i <= 10; i++) {
      smallBufReplicator.enqueue(`entry-${i}`);
    }

    const buffered = smallBufReplicator.getBufferedEntries(1);
    expect(buffered.length).toBe(5);
    // Should retain the last 5 entries
    expect(buffered[0].seq).toBe(6);
    expect(buffered[4].seq).toBe(10);
  });

  it('should trim buffer after all replicas acknowledge', async () => {
    replicator.enqueue('a');
    replicator.enqueue('b');
    replicator.enqueue('c');

    await replicator.flush();

    // Buffer should be trimmed since all replicas ack'd
    const buffered = replicator.getBufferedEntries(1);
    expect(buffered.length).toBe(0);
  });

  it('should replicate entries via periodic sync when started', async () => {
    replicator.start();

    replicator.enqueue('periodic-1');
    replicator.enqueue('periodic-2');

    // Wait for at least one sync cycle
    await tick(100);

    expect(receiver.getAcknowledgedSeq()).toBe(2);
    expect(receiver.getRawEntries(1, 2)).toEqual(['periodic-1', 'periodic-2']);
  });

  it('should deduplicate entries in receiver (idempotent receive)', () => {
    // Send same entries twice
    receiver.receive([
      { seq: 1, entry: 'x' },
      { seq: 2, entry: 'y' },
    ]);
    receiver.receive([
      { seq: 1, entry: 'x' },
      { seq: 2, entry: 'y' },
      { seq: 3, entry: 'z' },
    ]);

    expect(receiver.getEntryCount()).toBe(3);
    expect(receiver.getAcknowledgedSeq()).toBe(3);
  });

  it('should support range queries on receiver', () => {
    receiver.receive([
      { seq: 1, entry: 'a' },
      { seq: 2, entry: 'b' },
      { seq: 3, entry: 'c' },
      { seq: 4, entry: 'd' },
      { seq: 5, entry: 'e' },
    ]);

    const subset = receiver.getEntries(2, 4);
    expect(subset.length).toBe(3);
    expect(subset.map(e => e.entry)).toEqual(['b', 'c', 'd']);
  });

  it('should report minAckSeq as currentSeq when no replicas configured', () => {
    const noReplicaReplicator = new LogReplicator<string>({ replicas: [] });
    noReplicaReplicator.enqueue('solo');
    expect(noReplicaReplicator.getMinAckSeq()).toBe(1);
  });

  it('should batch entries according to maxBatchSize', async () => {
    const sendCalls: number[] = [];
    const batchTracker: LogReplicaTransport<string> = {
      async send(entries: SequencedEntry<string>[]): Promise<number> {
        sendCalls.push(entries.length);
        return entries[entries.length - 1].seq;
      },
      async getAcknowledgedSeq(): Promise<number> {
        return 0;
      },
    };

    const batchReplicator = new LogReplicator<string>({
      replicas: [batchTracker],
      maxBatchSize: 3,
    });

    // Enqueue 7 entries => should send batches of 3, 3, 1
    for (let i = 0; i < 7; i++) {
      batchReplicator.enqueue(`e${i}`);
    }

    await batchReplicator.flush();
    expect(sendCalls).toEqual([3, 3, 1]);

    await batchReplicator.stop();
  });

  it('should evict old entries in receiver when maxEntries exceeded', () => {
    const smallReceiver = new LogReplicaReceiver<string>({ maxEntries: 3 });

    smallReceiver.receive([
      { seq: 1, entry: 'a' },
      { seq: 2, entry: 'b' },
      { seq: 3, entry: 'c' },
      { seq: 4, entry: 'd' },
      { seq: 5, entry: 'e' },
    ]);

    expect(smallReceiver.getEntryCount()).toBe(3);
    expect(smallReceiver.getLowestSeq()).toBe(3);
    expect(smallReceiver.hasSeq(1)).toBe(false);
    expect(smallReceiver.hasSeq(5)).toBe(true);
  });
});
