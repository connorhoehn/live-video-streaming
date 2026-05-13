/**
 * B1 — RequestCoordinator unit tests.
 *
 * The coordinator is a stateless orchestration shell. These tests mock
 * `resolvePartition`, `fanOut`, and `MetricsRegistry` to exercise the
 * full surface area without spinning up replicas.
 */

import {
  CoordinateOptions,
  CoordinatorTimeoutError,
  PartitionNotFoundError,
  RequestCoordinator,
} from '../../../../src/cluster/coordinator';
import { UnsupportedConsistencyError } from '../../../../src/cluster/consistency';
import type { Partition, ReplicationPolicy } from '../../../../src/cluster/partition';
import { MetricsRegistry } from '../../../../src/monitoring/metrics/MetricsRegistry';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makePartition(
  id: string,
  policy: ReplicationPolicy,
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

const RAFT_POLICY: ReplicationPolicy = { kind: 'raft', quorumSize: 2 };
const QUORUM_POLICY: ReplicationPolicy = { kind: 'quorum', rf: 3, r: 2, w: 2 };
const SINGLE_POLICY: ReplicationPolicy = { kind: 'single' };

const baseOpts: CoordinateOptions = { consistency: 'QUORUM' };

function snapshotCounter(
  metrics: MetricsRegistry,
  name: string,
  outcome: string,
): number {
  const snap = metrics.getSnapshot();
  const sample = snap.metrics.find(
    (m) => m.name === name && m.labels.outcome === outcome,
  );
  return sample ? (sample.value as number) : 0;
}

function snapshotHistogramCount(
  metrics: MetricsRegistry,
  name: string,
  outcome: string,
): number {
  const snap = metrics.getSnapshot();
  const sample = snap.metrics.find(
    (m) => m.name === name && m.labels.outcome === outcome,
  );
  if (!sample) return 0;
  // value is HistogramSnapshot here.
  return (sample.value as { count: number }).count;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('RequestCoordinator (unit)', () => {
  describe('happy path', () => {
    it('returns the fanned-out response', async () => {
      const partition = makePartition('p1', RAFT_POLICY);
      const fanOut = jest.fn().mockResolvedValue('OK');
      const coord = new RequestCoordinator<{ key: string }, string>({
        resolvePartition: () => partition,
        fanOut,
      });

      const resp = await coord.coordinate({ key: 'k' }, { consistency: 'QUORUM' });
      expect(resp).toBe('OK');
      expect(fanOut).toHaveBeenCalledTimes(1);
      const args = fanOut.mock.calls[0];
      expect(args[0]).toBe(partition);
      expect(args[1]).toBe('QUORUM');
      expect(args[2]).toEqual({ key: 'k' });
      expect(args[3]).toBeInstanceOf(AbortSignal);
    });

    it('passes an un-aborted signal when no timeout supplied', async () => {
      const partition = makePartition('p1', SINGLE_POLICY);
      let observedAborted: boolean | undefined;
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async (_p, _c, _r, signal) => {
          observedAborted = signal.aborted;
          return 'ok';
        },
      });
      await coord.coordinate({}, { consistency: 'ONE' });
      expect(observedAborted).toBe(false);
    });
  });

  describe('partition resolution', () => {
    it('throws PartitionNotFoundError when resolver returns null', async () => {
      const coord = new RequestCoordinator<unknown, unknown>({
        resolvePartition: () => null,
        fanOut: jest.fn(),
      });
      await expect(
        coord.coordinate({}, { consistency: 'QUORUM' }),
      ).rejects.toBeInstanceOf(PartitionNotFoundError);
    });

    it('throws PartitionNotFoundError when resolver returns undefined', async () => {
      const coord = new RequestCoordinator<unknown, unknown>({
        resolvePartition: () => undefined,
        fanOut: jest.fn(),
      });
      await expect(
        coord.coordinate({}, { consistency: 'QUORUM' }),
      ).rejects.toBeInstanceOf(PartitionNotFoundError);
    });

    it('does not invoke fanOut when partition resolution fails', async () => {
      const fanOut = jest.fn();
      const coord = new RequestCoordinator<unknown, unknown>({
        resolvePartition: () => null,
        fanOut,
      });
      await expect(
        coord.coordinate({}, { consistency: 'QUORUM' }),
      ).rejects.toBeInstanceOf(PartitionNotFoundError);
      expect(fanOut).not.toHaveBeenCalled();
    });
  });

  describe('consistency-level validation', () => {
    it('raft + LINEAR is allowed', async () => {
      const partition = makePartition('p1', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => 'ok',
      });
      await expect(coord.coordinate({}, { consistency: 'LINEAR' })).resolves.toBe('ok');
    });

    it('raft + ONE is allowed', async () => {
      const partition = makePartition('p1', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => 'ok',
      });
      await expect(coord.coordinate({}, { consistency: 'ONE' })).resolves.toBe('ok');
    });

    it('raft + QUORUM is allowed', async () => {
      const partition = makePartition('p1', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => 'ok',
      });
      await expect(coord.coordinate({}, { consistency: 'QUORUM' })).resolves.toBe('ok');
    });

    it('raft + ALL throws UnsupportedConsistencyError', async () => {
      const partition = makePartition('p1', RAFT_POLICY);
      const fanOut = jest.fn();
      const coord = new RequestCoordinator<unknown, unknown>({
        resolvePartition: () => partition,
        fanOut,
      });
      await expect(
        coord.coordinate({}, { consistency: 'ALL' }),
      ).rejects.toBeInstanceOf(UnsupportedConsistencyError);
      expect(fanOut).not.toHaveBeenCalled();
    });

    it('quorum + LINEAR throws UnsupportedConsistencyError', async () => {
      const partition = makePartition('p1', QUORUM_POLICY);
      const fanOut = jest.fn();
      const coord = new RequestCoordinator<unknown, unknown>({
        resolvePartition: () => partition,
        fanOut,
      });
      await expect(
        coord.coordinate({}, { consistency: 'LINEAR' }),
      ).rejects.toBeInstanceOf(UnsupportedConsistencyError);
      expect(fanOut).not.toHaveBeenCalled();
    });

    it('quorum + ALL is allowed', async () => {
      const partition = makePartition('p1', QUORUM_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => 'ok',
      });
      await expect(coord.coordinate({}, { consistency: 'ALL' })).resolves.toBe('ok');
    });

    it('single policy accepts every level', async () => {
      const partition = makePartition('p1', SINGLE_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => 'ok',
      });
      for (const level of ['ONE', 'QUORUM', 'ALL', 'LINEAR'] as const) {
        await expect(
          coord.coordinate({}, { consistency: level }),
        ).resolves.toBe('ok');
      }
    });
  });

  describe('timeout behaviour', () => {
    it('aborts the fanOut signal after timeoutMs', async () => {
      const partition = makePartition('p1', RAFT_POLICY);
      let signalRef: AbortSignal | undefined;
      const fanOut = jest.fn(
        (_p, _c, _r, signal: AbortSignal) =>
          new Promise<string>((_resolve, reject) => {
            signalRef = signal;
            signal.addEventListener('abort', () => {
              reject(signal.reason ?? new Error('aborted'));
            });
          }),
      );
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut,
      });
      await expect(
        coord.coordinate({}, { consistency: 'QUORUM', timeoutMs: 25 }),
      ).rejects.toBeInstanceOf(CoordinatorTimeoutError);
      expect(signalRef!.aborted).toBe(true);
    });

    it('CoordinatorTimeoutError carries the configured timeoutMs', async () => {
      const partition = makePartition('p1', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: (_p, _c, _r, signal) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason));
          }),
      });
      try {
        await coord.coordinate({}, { consistency: 'QUORUM', timeoutMs: 10 });
        fail('expected timeout');
      } catch (err) {
        expect(err).toBeInstanceOf(CoordinatorTimeoutError);
        expect((err as CoordinatorTimeoutError).timeoutMs).toBe(10);
      }
    });

    it('does not throw timeout when fanOut resolves before timer', async () => {
      const partition = makePartition('p1', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => 'fast',
      });
      await expect(
        coord.coordinate({}, { consistency: 'QUORUM', timeoutMs: 200 }),
      ).resolves.toBe('fast');
    });
  });

  describe('error propagation', () => {
    it('propagates fanOut errors that are not timeouts', async () => {
      const partition = makePartition('p1', RAFT_POLICY);
      const cause = new Error('rpc-failed');
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => {
          throw cause;
        },
      });
      await expect(coord.coordinate({}, { consistency: 'QUORUM' })).rejects.toBe(cause);
    });
  });

  describe('metrics emission', () => {
    it('emits success metrics on a successful call', async () => {
      const metrics = new MetricsRegistry('node-1');
      const partition = makePartition('p1', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => 'ok',
        metrics,
      });
      await coord.coordinate({}, { consistency: 'QUORUM' });

      expect(snapshotCounter(metrics, 'coordinator.requests.total', 'success')).toBe(1);
      expect(snapshotCounter(metrics, 'coordinator.requests.errors', 'success')).toBe(0);
      expect(
        snapshotHistogramCount(metrics, 'coordinator.request.duration', 'success'),
      ).toBe(1);
    });

    it('emits error metrics when fanOut throws', async () => {
      const metrics = new MetricsRegistry('node-1');
      const partition = makePartition('p1', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => {
          throw new Error('boom');
        },
        metrics,
      });
      await expect(
        coord.coordinate({}, { consistency: 'QUORUM' }),
      ).rejects.toThrow('boom');

      expect(snapshotCounter(metrics, 'coordinator.requests.total', 'error')).toBe(1);
      expect(snapshotCounter(metrics, 'coordinator.requests.errors', 'error')).toBe(1);
    });

    it('emits timeout metrics on coordinator timeout', async () => {
      const metrics = new MetricsRegistry('node-1');
      const partition = makePartition('p1', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: (_p, _c, _r, signal) =>
          new Promise<string>((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason));
          }),
        metrics,
      });
      await expect(
        coord.coordinate({}, { consistency: 'QUORUM', timeoutMs: 15 }),
      ).rejects.toBeInstanceOf(CoordinatorTimeoutError);

      expect(snapshotCounter(metrics, 'coordinator.requests.total', 'timeout')).toBe(1);
      expect(snapshotCounter(metrics, 'coordinator.requests.errors', 'timeout')).toBe(1);
    });

    it('emits unsupported_consistency outcome on policy mismatch', async () => {
      const metrics = new MetricsRegistry('node-1');
      const partition = makePartition('p1', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, unknown>({
        resolvePartition: () => partition,
        fanOut: jest.fn(),
        metrics,
      });
      await expect(
        coord.coordinate({}, { consistency: 'ALL' }),
      ).rejects.toBeInstanceOf(UnsupportedConsistencyError);

      expect(
        snapshotCounter(metrics, 'coordinator.requests.total', 'unsupported_consistency'),
      ).toBe(1);
      expect(
        snapshotCounter(metrics, 'coordinator.requests.errors', 'unsupported_consistency'),
      ).toBe(1);
    });

    it('labels include consistency and partitionId', async () => {
      const metrics = new MetricsRegistry('node-1');
      const partition = makePartition('part-xyz', RAFT_POLICY);
      const coord = new RequestCoordinator<unknown, string>({
        resolvePartition: () => partition,
        fanOut: async () => 'ok',
        metrics,
      });
      await coord.coordinate({}, baseOpts);

      const sample = metrics
        .getSnapshot()
        .metrics.find(
          (m) => m.name === 'coordinator.requests.total' && m.labels.outcome === 'success',
        );
      expect(sample).toBeDefined();
      expect(sample!.labels.consistency).toBe('QUORUM');
      expect(sample!.labels.partitionId).toBe('part-xyz');
    });
  });
});
