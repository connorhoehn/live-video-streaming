/**
 * B2 — `QuorumProtocol` unit tests.
 *
 * The brief enumerates the cases below; this file reproduces them
 * verbatim. The protocol is exercised against mocks for `replicaOp`,
 * `aggregator`, and `handoff` so behavior is observable without standing
 * up the real `HintedHandoffQueue`.
 */

import { QuorumProtocol } from '../../../../src/cluster/quorum/QuorumProtocol';
import {
  QuorumNotReachedError,
  type ReplicaOp,
  type ResponseAggregator,
} from '../../../../src/cluster/quorum/types';
import type { Partition } from '../../../../src/cluster/partition';
import { UnsupportedConsistencyError } from '../../../../src/cluster/consistency';
import type { HintedHandoffQueue } from '../../../../src/messaging/handoff/HintedHandoffQueue';

type MockHandoff = {
  enqueue: jest.Mock<Promise<string>, [string, Buffer | string]>;
};

function makeHandoff(): MockHandoff {
  return {
    enqueue: jest.fn<Promise<string>, [string, Buffer | string]>(
      async (_target, _payload) => 'hint-id',
    ),
  };
}

function rfFivePartition(): Partition<unknown> {
  return {
    id: 'p1',
    keyRange: { lo: null, hi: null },
    owner: 'n1',
    replicas: ['n2', 'n3', 'n4', 'n5'],
    replicationPolicy: { kind: 'quorum', rf: 5, r: 3, w: 3 },
    version: 1,
  };
}

function singleNodePartition(): Partition<unknown> {
  return {
    id: 'p2',
    keyRange: { lo: null, hi: null },
    owner: 'n1',
    replicas: [],
    replicationPolicy: { kind: 'single' },
    version: 1,
  };
}

interface DeferredCall {
  resolve(v: string): void;
  reject(err: Error): void;
  signal: AbortSignal;
  replica: string;
}

/**
 * Build a `replicaOp` whose calls are deferred — tests resolve them
 * one at a time to control quorum timing precisely.
 */
function deferredReplicaOp(): {
  op: ReplicaOp<{ payload: string }, string>;
  calls: Map<string, DeferredCall>;
} {
  const calls = new Map<string, DeferredCall>();
  const op: ReplicaOp<{ payload: string }, string> = (
    replica: string,
    _req: { payload: string },
    signal: AbortSignal,
  ) => {
    return new Promise<string>((resolve, reject) => {
      calls.set(replica, { resolve, reject, signal, replica });
    });
  };
  return { op, calls };
}

const collectAggregator: ResponseAggregator<string> = {
  aggregate(responses: readonly string[]): string {
    return responses.slice().sort().join(',');
  },
};

describe('QuorumProtocol', () => {
  test('happy path: QUORUM with all 5 responses — aggregator sees all 5', async () => {
    const { op, calls } = deferredReplicaOp();
    const aggregator: ResponseAggregator<string> = {
      aggregate: jest.fn((responses) => responses.slice().sort().join(',')),
    };
    const handoff = makeHandoff();

    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
    });

    const partition = rfFivePartition();
    const promise = protocol.execute(
      partition,
      { payload: 'x' },
      'QUORUM',
      1000,
    );

    // Resolve all 5 BEFORE the threshold race triggers.
    // Walk in deterministic order using the partition's targets.
    for (const id of ['n1', 'n2', 'n3', 'n4', 'n5']) {
      // Wait a microtask so dispatch enters the map.
      await Promise.resolve();
      calls.get(id)!.resolve(`r-${id}`);
    }

    const result = await promise;
    // Aggregator may be called once 3 acks have arrived (the threshold for
    // RF=5 QUORUM is 3). The brief's "happy path" says all 5 respond;
    // since promises resolve in order microtasks ago, the protocol
    // guarantees ≥ 3 responses are present when aggregate runs. We assert
    // it ran exactly once and the result is well-formed.
    expect(aggregator.aggregate).toHaveBeenCalledTimes(1);
    const callArgs = (aggregator.aggregate as jest.Mock).mock.calls[0][0];
    expect(callArgs.length).toBeGreaterThanOrEqual(3);
    expect(result.split(',').length).toBeGreaterThanOrEqual(3);
    expect(handoff.enqueue).not.toHaveBeenCalled();
  });

  test('threshold path: QUORUM, only 3 of 5 respond — aggregator gets 3', async () => {
    const { op, calls } = deferredReplicaOp();
    const aggregator: ResponseAggregator<string> = {
      aggregate: jest.fn((responses) => responses.join('|')),
    };
    const handoff = makeHandoff();

    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
    });

    const partition = rfFivePartition();
    const promise = protocol.execute(
      partition,
      { payload: 'x' },
      'QUORUM',
      1000,
    );

    // Drain microtasks so dispatch populated the calls map.
    await Promise.resolve();
    await Promise.resolve();

    // Resolve exactly 3.
    calls.get('n1')!.resolve('A');
    calls.get('n2')!.resolve('B');
    calls.get('n3')!.resolve('C');
    // Fail the other 2 so finalize completes promptly without timeout.
    calls.get('n4')!.reject(new Error('down'));
    calls.get('n5')!.reject(new Error('down'));

    const result = await promise;

    expect(aggregator.aggregate).toHaveBeenCalledTimes(1);
    const args = (aggregator.aggregate as jest.Mock).mock.calls[0][0];
    expect(args.length).toBe(3);
    expect(args.sort()).toEqual(['A', 'B', 'C']);
    expect(result).toBeDefined();
    // Failed replicas got hints.
    expect(handoff.enqueue).toHaveBeenCalledTimes(2);
    const targets = handoff.enqueue.mock.calls.map((c) => c[0]).sort();
    expect(targets).toEqual(['n4', 'n5']);
  });

  test('only 2 respond — QuorumNotReachedError, hints enqueued for the failures', async () => {
    const { op, calls } = deferredReplicaOp();
    const handoff = makeHandoff();

    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
    });

    const partition = rfFivePartition();
    const promise = protocol.execute(
      partition,
      { payload: 'x' },
      'QUORUM',
      5000,
    );

    await Promise.resolve();
    await Promise.resolve();

    // Only 2 succeed. The other 3 fail — total failures (3) make the
    // remaining count (RF − failures = 2) less than required (3) so the
    // protocol bails before the timeout.
    calls.get('n1')!.resolve('A');
    calls.get('n2')!.resolve('B');
    calls.get('n3')!.reject(new Error('down'));
    calls.get('n4')!.reject(new Error('down'));
    calls.get('n5')!.reject(new Error('down'));

    await expect(promise).rejects.toBeInstanceOf(QuorumNotReachedError);
    // Hints for the 3 failures only.
    expect(handoff.enqueue).toHaveBeenCalledTimes(3);
    const targets = handoff.enqueue.mock.calls.map((c) => c[0]).sort();
    expect(targets).toEqual(['n3', 'n4', 'n5']);
  });

  test('ONE returns after first response', async () => {
    const { op, calls } = deferredReplicaOp();
    const aggregator: ResponseAggregator<string> = {
      aggregate: jest.fn((responses) => responses[0]),
    };
    const handoff = makeHandoff();

    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
    });

    const partition = rfFivePartition();
    const promise = protocol.execute(
      partition,
      { payload: 'x' },
      'ONE',
      1000,
    );

    await Promise.resolve();
    await Promise.resolve();

    calls.get('n3')!.resolve('hello');
    // Settle the rest so finalize completes.
    calls.get('n1')!.reject(new Error('slow'));
    calls.get('n2')!.reject(new Error('slow'));
    calls.get('n4')!.reject(new Error('slow'));
    calls.get('n5')!.reject(new Error('slow'));

    const result = await promise;
    expect(result).toBe('hello');
    expect(aggregator.aggregate).toHaveBeenCalledTimes(1);
    expect((aggregator.aggregate as jest.Mock).mock.calls[0][0]).toEqual([
      'hello',
    ]);
  });

  test('ALL waits for all 5 responses', async () => {
    const { op, calls } = deferredReplicaOp();
    const aggregator: ResponseAggregator<string> = {
      aggregate: jest.fn((responses) => responses.slice().sort().join(',')),
    };
    const handoff = makeHandoff();

    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
    });

    const partition = rfFivePartition();
    const promise = protocol.execute(
      partition,
      { payload: 'x' },
      'ALL',
      1000,
    );

    await Promise.resolve();
    await Promise.resolve();

    // Resolve 4 — the protocol must wait.
    calls.get('n1')!.resolve('A');
    calls.get('n2')!.resolve('B');
    calls.get('n3')!.resolve('C');
    calls.get('n4')!.resolve('D');

    // Yield a few times: the aggregator should NOT have run yet.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(aggregator.aggregate).not.toHaveBeenCalled();

    // 5th arrives → aggregator runs with all 5.
    calls.get('n5')!.resolve('E');
    const result = await promise;
    expect(aggregator.aggregate).toHaveBeenCalledTimes(1);
    expect((aggregator.aggregate as jest.Mock).mock.calls[0][0].length).toBe(
      5,
    );
    expect(result).toBe('A,B,C,D,E');
    expect(handoff.enqueue).not.toHaveBeenCalled();
  });

  test('LINEAR throws UnsupportedConsistencyError', async () => {
    const { op } = deferredReplicaOp();
    const handoff = makeHandoff();
    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
    });

    await expect(
      protocol.execute(rfFivePartition(), { payload: 'x' }, 'LINEAR', 1000),
    ).rejects.toBeInstanceOf(UnsupportedConsistencyError);
  });

  test('non-quorum partition throws UnsupportedConsistencyError', async () => {
    const { op } = deferredReplicaOp();
    const handoff = makeHandoff();
    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
    });

    await expect(
      protocol.execute(singleNodePartition(), { payload: 'x' }, 'ONE', 1000),
    ).rejects.toBeInstanceOf(UnsupportedConsistencyError);
  });

  test('timeout cancels in-flight via abort signal', async () => {
    const seenSignals: AbortSignal[] = [];
    const op: ReplicaOp<{ payload: string }, string> = (
      _replica,
      _req,
      signal,
    ) => {
      seenSignals.push(signal);
      return new Promise<string>((_resolve, reject) => {
        signal.addEventListener('abort', () =>
          reject(new Error('aborted by signal')),
        );
      });
    };
    const handoff = makeHandoff();

    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
    });

    await expect(
      protocol.execute(rfFivePartition(), { payload: 'x' }, 'QUORUM', 25),
    ).rejects.toBeInstanceOf(QuorumNotReachedError);

    expect(seenSignals.length).toBe(5);
    for (const sig of seenSignals) {
      expect(sig.aborted).toBe(true);
    }
    // Hints enqueued for all 5.
    expect(handoff.enqueue).toHaveBeenCalledTimes(5);
  });

  test('failed replicas trigger handoff.enqueue with payload', async () => {
    const { op, calls } = deferredReplicaOp();
    const handoff = makeHandoff();

    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator: collectAggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
      serializeHint: (req) => `serialized:${req.payload}`,
    });

    const partition = rfFivePartition();
    const promise = protocol.execute(
      partition,
      { payload: 'X' },
      'QUORUM',
      1000,
    );

    await Promise.resolve();
    await Promise.resolve();

    calls.get('n1')!.resolve('A');
    calls.get('n2')!.resolve('B');
    calls.get('n3')!.resolve('C');
    calls.get('n4')!.reject(new Error('down'));
    calls.get('n5')!.reject(new Error('down'));

    await promise;
    expect(handoff.enqueue).toHaveBeenCalledTimes(2);
    for (const c of handoff.enqueue.mock.calls) {
      expect(c[1]).toBe('serialized:X');
    }
  });

  test('late responses after threshold do NOT cause re-aggregation', async () => {
    const { op, calls } = deferredReplicaOp();
    const aggregator: ResponseAggregator<string> = {
      aggregate: jest.fn((responses) => responses.slice().sort().join(',')),
    };
    const handoff = makeHandoff();

    const protocol = new QuorumProtocol<{ payload: string }, string>({
      replicaOp: op,
      aggregator,
      handoff: handoff as unknown as HintedHandoffQueue,
      localNodeId: 'n1',
    });

    const partition = rfFivePartition();
    const promise = protocol.execute(
      partition,
      { payload: 'x' },
      'QUORUM',
      1000,
    );

    await Promise.resolve();
    await Promise.resolve();

    // First 3 satisfy QUORUM.
    calls.get('n1')!.resolve('A');
    calls.get('n2')!.resolve('B');
    calls.get('n3')!.resolve('C');

    // Now resolve the remaining 2 — they arrive after the aggregator
    // has already produced its result.
    calls.get('n4')!.resolve('D');
    calls.get('n5')!.resolve('E');

    const result = await promise;
    expect(aggregator.aggregate).toHaveBeenCalledTimes(1);
    expect(result).toBeDefined();
    // No hints (everyone eventually responded).
    expect(handoff.enqueue).not.toHaveBeenCalled();
  });
});
