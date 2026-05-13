/**
 * U3 — `raftFanOut` unit tests.
 *
 * The adapter is a thin shim around `RaftGroup.propose`. Tests use a
 * minimal stub group (just enough surface for the adapter) so we exercise
 * the closure semantics, signal propagation, metrics, and end-to-end
 * composition with `RequestCoordinator` without spinning up Raft.
 */

import {
  raftFanOut,
  type RaftFanOutOptions,
} from '../../../../../src/cluster/raft/multi/raftFanOut';
import type { RaftGroup } from '../../../../../src/cluster/raft/multi/RaftGroup';
import { UnsupportedConsistencyError } from '../../../../../src/cluster/consistency';
import {
  RequestCoordinator,
} from '../../../../../src/cluster/coordinator';
import type { Partition, ReplicationPolicy } from '../../../../../src/cluster/partition';
import { MetricsRegistry } from '../../../../../src/monitoring/metrics/MetricsRegistry';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const RAFT_POLICY: ReplicationPolicy = { kind: 'raft', quorumSize: 2 };
const QUORUM_POLICY: ReplicationPolicy = { kind: 'quorum', rf: 3, r: 2, w: 2 };

function makePartition(
  id: string,
  policy: ReplicationPolicy = RAFT_POLICY,
): Partition<unknown> {
  return {
    id,
    keyRange: { lo: null, hi: null },
    owner: 'n1',
    replicas: ['n2', 'n3'],
    replicationPolicy: policy,
    version: 1,
  };
}

interface FakeRaftGroup {
  groupId: string;
  propose: jest.Mock;
}

function makeFakeGroup(opts?: {
  result?: unknown;
  index?: number;
  proposeImpl?: (cmd: unknown, deadlineMs?: number) => Promise<{ index: number; result: unknown }>;
  groupId?: string;
}): FakeRaftGroup {
  const propose = opts?.proposeImpl
    ? jest.fn(opts.proposeImpl)
    : jest.fn(async () => ({
        index: opts?.index ?? 1,
        result: opts?.result ?? 'applied',
      }));
  return {
    groupId: opts?.groupId ?? 'g1',
    propose,
  };
}

/** Cast a fake group to the public `RaftGroup<unknown,unknown>` surface. */
function asRaftGroup(g: FakeRaftGroup): RaftGroup<unknown, unknown> {
  return g as unknown as RaftGroup<unknown, unknown>;
}

function findCounter(metrics: MetricsRegistry, name: string, outcome: string): number {
  const snap = metrics.getSnapshot();
  const sample = snap.metrics.find(
    (m) => m.name === name && m.labels.outcome === outcome,
  );
  return sample ? (sample.value as number) : 0;
}

function findHistogramCount(metrics: MetricsRegistry, name: string, outcome: string): number {
  const snap = metrics.getSnapshot();
  const sample = snap.metrics.find(
    (m) => m.name === name && m.labels.outcome === outcome,
  );
  if (!sample) return 0;
  return (sample.value as { count: number }).count;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('raftFanOut (unit)', () => {
  describe('happy path', () => {
    it('translates request via commandFromReq and response via resultFromResp', async () => {
      const group = makeFakeGroup({ result: { value: 7 } });
      const opts: RaftFanOutOptions<{ key: string; n: number }, number> = {
        group: asRaftGroup(group),
        commandFromReq: (req) => ({ type: 'inc', key: req.key, delta: req.n }),
        resultFromResp: (resp) => (resp as { value: number }).value,
      };
      const fanOut = raftFanOut(opts);
      const partition = makePartition('p-raft');

      const resp = await fanOut(
        partition,
        'QUORUM',
        { key: 'k', n: 3 },
        new AbortController().signal,
      );

      expect(resp).toBe(7);
      expect(group.propose).toHaveBeenCalledTimes(1);
      const proposeArgs = group.propose.mock.calls[0];
      expect(proposeArgs[0]).toEqual({ type: 'inc', key: 'k', delta: 3 });
      // Default deadline is 30s.
      expect(typeof proposeArgs[1]).toBe('number');
      expect(proposeArgs[1]).toBeGreaterThan(0);
    });

    it('forwards a custom timeoutMs to propose', async () => {
      const group = makeFakeGroup();
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (req: unknown) => req,
        resultFromResp: (resp) => resp,
        timeoutMs: 1234,
      });
      await fanOut(makePartition('p1'), 'ONE', { x: 1 }, new AbortController().signal);
      expect(group.propose.mock.calls[0][1]).toBe(1234);
    });
  });

  describe('consistency levels', () => {
    it('LINEAR routes to propose', async () => {
      const group = makeFakeGroup({ result: 'L' });
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r as string,
      });
      const resp = await fanOut(
        makePartition('p1'),
        'LINEAR',
        { x: 1 },
        new AbortController().signal,
      );
      expect(resp).toBe('L');
      expect(group.propose).toHaveBeenCalledTimes(1);
    });

    it('ONE routes to propose', async () => {
      const group = makeFakeGroup({ result: 'one' });
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r as string,
      });
      const resp = await fanOut(
        makePartition('p1'),
        'ONE',
        { x: 1 },
        new AbortController().signal,
      );
      expect(resp).toBe('one');
      expect(group.propose).toHaveBeenCalledTimes(1);
    });

    it('QUORUM routes to propose', async () => {
      const group = makeFakeGroup({ result: 'q' });
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r as string,
      });
      const resp = await fanOut(
        makePartition('p1'),
        'QUORUM',
        { x: 1 },
        new AbortController().signal,
      );
      expect(resp).toBe('q');
      expect(group.propose).toHaveBeenCalledTimes(1);
    });

    it('ALL throws UnsupportedConsistencyError without calling propose', async () => {
      const group = makeFakeGroup();
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r,
      });
      await expect(
        fanOut(makePartition('p1'), 'ALL', { x: 1 }, new AbortController().signal),
      ).rejects.toBeInstanceOf(UnsupportedConsistencyError);
      expect(group.propose).not.toHaveBeenCalled();
    });

    it('ALL error carries protocol name "raft"', async () => {
      const group = makeFakeGroup();
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r,
      });
      try {
        await fanOut(makePartition('p1'), 'ALL', {}, new AbortController().signal);
        fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(UnsupportedConsistencyError);
        expect((err as UnsupportedConsistencyError).protocol).toBe('raft');
        expect((err as UnsupportedConsistencyError).level).toBe('ALL');
      }
    });
  });

  describe('partition policy guard', () => {
    it('throws UnsupportedConsistencyError when partition is not raft-replicated', async () => {
      const group = makeFakeGroup();
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r,
      });
      await expect(
        fanOut(
          makePartition('p1', QUORUM_POLICY),
          'QUORUM',
          {},
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(UnsupportedConsistencyError);
      expect(group.propose).not.toHaveBeenCalled();
    });
  });

  describe('abort signal', () => {
    it('rejects immediately if the signal is already aborted', async () => {
      const group = makeFakeGroup();
      const ctrl = new AbortController();
      ctrl.abort();
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r,
      });
      await expect(
        fanOut(makePartition('p1'), 'QUORUM', {}, ctrl.signal),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(group.propose).not.toHaveBeenCalled();
    });

    it('aborts the in-flight propose when the signal fires', async () => {
      // propose hangs forever; the abort should reject the fan-out promise.
      const proposeImpl = (): Promise<{ index: number; result: unknown }> =>
        new Promise(() => {
          /* never resolves */
        });
      const group = makeFakeGroup({ proposeImpl });

      const ctrl = new AbortController();
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r,
      });

      const p = fanOut(makePartition('p1'), 'QUORUM', {}, ctrl.signal);
      // Fire the abort on a microtask to give addEventListener a chance to wire.
      await Promise.resolve();
      ctrl.abort();
      await expect(p).rejects.toMatchObject({ name: 'AbortError' });
      // propose was invoked but the promise was rejected by the abort race.
      expect(group.propose).toHaveBeenCalledTimes(1);
    });
  });

  describe('metrics', () => {
    it('emits success counter + duration on happy path', async () => {
      const metrics = new MetricsRegistry('node-1');
      const group = makeFakeGroup({ result: 'ok' });
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r as string,
        metrics,
      });
      await fanOut(makePartition('p1'), 'QUORUM', {}, new AbortController().signal);

      expect(findCounter(metrics, 'raft.fanout.total', 'success')).toBe(1);
      expect(findCounter(metrics, 'raft.fanout.errors', 'success')).toBe(0);
      expect(findHistogramCount(metrics, 'raft.fanout.duration', 'success')).toBe(1);
    });

    it('emits error counter when propose rejects', async () => {
      const metrics = new MetricsRegistry('node-1');
      const proposeImpl = async (): Promise<{ index: number; result: unknown }> => {
        throw new Error('boom');
      };
      const group = makeFakeGroup({ proposeImpl });
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r,
        metrics,
      });
      await expect(
        fanOut(makePartition('p1'), 'QUORUM', {}, new AbortController().signal),
      ).rejects.toThrow('boom');

      expect(findCounter(metrics, 'raft.fanout.total', 'error')).toBe(1);
      expect(findCounter(metrics, 'raft.fanout.errors', 'error')).toBe(1);
      expect(findHistogramCount(metrics, 'raft.fanout.duration', 'error')).toBe(1);
    });

    it('emits unsupported_consistency outcome for ALL', async () => {
      const metrics = new MetricsRegistry('node-1');
      const group = makeFakeGroup();
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r,
        metrics,
      });
      await expect(
        fanOut(makePartition('p1'), 'ALL', {}, new AbortController().signal),
      ).rejects.toBeInstanceOf(UnsupportedConsistencyError);

      expect(findCounter(metrics, 'raft.fanout.total', 'unsupported_consistency')).toBe(1);
      expect(findCounter(metrics, 'raft.fanout.errors', 'unsupported_consistency')).toBe(1);
    });
  });

  describe('composition with RequestCoordinator', () => {
    it('drives the full chain: resolve → coordinate → raftFanOut → propose', async () => {
      type Req = { key: string; delta: number };
      type Resp = { newValue: number };
      const partition = makePartition('p-raft');
      const group = makeFakeGroup({ result: { value: 42 } });

      const fanOut = raftFanOut<Req, Resp>({
        group: asRaftGroup(group),
        commandFromReq: (req) => ({ op: 'inc', key: req.key, by: req.delta }),
        resultFromResp: (resp) => ({ newValue: (resp as { value: number }).value }),
      });

      const coord = new RequestCoordinator<Req, Resp>({
        resolvePartition: () => partition,
        fanOut,
      });

      const resp = await coord.coordinate(
        { key: 'counter', delta: 5 },
        { consistency: 'QUORUM', timeoutMs: 5_000 },
      );

      expect(resp).toEqual({ newValue: 42 });
      expect(group.propose).toHaveBeenCalledTimes(1);
      expect(group.propose.mock.calls[0][0]).toEqual({
        op: 'inc',
        key: 'counter',
        by: 5,
      });
    });

    it('coordinator-level ALL rejection short-circuits before propose', async () => {
      const partition = makePartition('p-raft');
      const group = makeFakeGroup();
      const fanOut = raftFanOut({
        group: asRaftGroup(group),
        commandFromReq: (r: unknown) => r,
        resultFromResp: (r) => r,
      });
      const coord = new RequestCoordinator<unknown, unknown>({
        resolvePartition: () => partition,
        fanOut,
      });
      await expect(
        coord.coordinate({}, { consistency: 'ALL' }),
      ).rejects.toBeInstanceOf(UnsupportedConsistencyError);
      expect(group.propose).not.toHaveBeenCalled();
    });
  });
});
