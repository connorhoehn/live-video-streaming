import { FailureDetector } from '../../../src/monitoring/FailureDetector';
import { MembershipTable } from '../../../src/cluster/membership/MembershipTable';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import {
  HistogramSnapshot,
  MetricsRegistry,
} from '../../../src/monitoring/metrics/MetricsRegistry';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface Harness {
  detector: FailureDetector;
  membership: MembershipTable;
  metrics: MetricsRegistry;
  cleanup: () => Promise<void>;
}

/**
 * Build a FailureDetector with very long timers so nothing fires unless we
 * deliberately drive checkForFailures via the private API.
 */
function makeHarness(opts: { withMetrics: boolean }): Harness {
  const localId = 'local';
  const localNode = { id: localId, address: '127.0.0.1', port: 9000 };
  const transport = new InMemoryAdapter(localNode);
  const membership = new MembershipTable(localId);
  const metrics = new MetricsRegistry(localId);

  const detector = new FailureDetector(
    localId,
    localNode,
    transport,
    membership,
    {
      heartbeatInterval: 60_000,
      failureTimeout: 1_000,
      deadTimeout: 5_000,
      pingTimeout: 60_000,
      maxMissedHeartbeats: 3,
      maxMissedPings: 2,
      enableActiveProbing: false,
      enableLogging: false,
    },
    opts.withMetrics ? metrics : undefined,
  );

  return {
    detector,
    membership,
    metrics,
    cleanup: async () => {
      await detector.stop();
    },
  };
}

/**
 * Add a remote member, then push its lastSeen far enough in the past to be
 * considered SUSPECT (or DEAD, depending on `agedMs`).
 */
function addAgedMember(
  harness: Harness,
  nodeId: string,
  agedMs: number,
): void {
  const now = Date.now();
  harness.membership.addMember({
    id: nodeId,
    status: 'ALIVE',
    lastSeen: now,
    version: 1,
    metadata: { address: '127.0.0.1', port: 9100 },
  });
  // Force the detector's view of last-seen to a stale time so checkForFailures
  // will trip the SUSPECT/DEAD threshold on the next tick.
  (harness.detector as any).lastSeenTimestamps.set(nodeId, now - agedMs);
  (harness.detector as any).missedHeartbeats.set(nodeId, 0);
  (harness.detector as any).missedPings.set(nodeId, 0);
}

function runFailureCheck(detector: FailureDetector): void {
  (detector as any).checkForFailures();
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('FailureDetector metrics', () => {
  it('increments node_suspected.total when a node enters SUSPECT', async () => {
    const h = makeHarness({ withMetrics: true });
    try {
      addAgedMember(h, 'remote-1', 2_000); // > failureTimeout (1_000), < deadTimeout (5_000)

      runFailureCheck(h.detector);

      const counter = h.metrics.counter('failure_detector.node_suspected.total', {
        node: 'remote-1',
      });
      expect(counter.get()).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('increments node_failed.total when a node is marked DEAD', async () => {
    const h = makeHarness({ withMetrics: true });
    try {
      addAgedMember(h, 'remote-2', 6_000); // > deadTimeout (5_000)

      runFailureCheck(h.detector);

      const counter = h.metrics.counter('failure_detector.node_failed.total', {
        node: 'remote-2',
      });
      expect(counter.get()).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('observes phi.value on suspect and fail transitions', async () => {
    const h = makeHarness({ withMetrics: true });
    try {
      addAgedMember(h, 'remote-3', 2_000); // SUSPECT
      runFailureCheck(h.detector);

      addAgedMember(h, 'remote-4', 6_000); // DEAD
      runFailureCheck(h.detector);

      const hist = h.metrics.histogram('failure_detector.phi.value');
      const snap: HistogramSnapshot = hist.getSnapshot();
      expect(snap.count).toBe(2);
      // suspect: ~2000/1000 = 2.0; failed: ~6000/1000 = 6.0
      expect(snap.min).toBeGreaterThanOrEqual(1.9);
      expect(snap.max).toBeGreaterThanOrEqual(5.9);
    } finally {
      await h.cleanup();
    }
  });

  it('manual markNodeFailed records node_failed.total + phi observation', async () => {
    const h = makeHarness({ withMetrics: true });
    try {
      h.membership.addMember({
        id: 'remote-5',
        status: 'ALIVE',
        lastSeen: Date.now(),
        version: 1,
        metadata: { address: '127.0.0.1', port: 9101 },
      });
      // Seed lastSeen so phi has a meaningful value.
      (h.detector as any).lastSeenTimestamps.set('remote-5', Date.now() - 3_000);

      const ok = h.detector.markNodeFailed('remote-5', 'manual');
      expect(ok).toBe(true);

      expect(
        h.metrics
          .counter('failure_detector.node_failed.total', { node: 'remote-5' })
          .get(),
      ).toBe(1);
      const snap = h.metrics.histogram('failure_detector.phi.value').getSnapshot();
      expect(snap.count).toBe(1);
    } finally {
      await h.cleanup();
    }
  });

  it('does not register any failure_detector.* metrics when no registry is passed', async () => {
    const h = makeHarness({ withMetrics: false });
    try {
      addAgedMember(h, 'remote-6', 6_000);
      // Should not throw — the detector must run cleanly without a registry.
      expect(() => runFailureCheck(h.detector)).not.toThrow();

      // The harness's registry was never wired in, so it must contain no
      // failure_detector.* entries.
      const names = h.metrics.getMetricNames();
      expect(names.filter((n) => n.startsWith('failure_detector.'))).toHaveLength(0);
    } finally {
      await h.cleanup();
    }
  });

  it('SUSPECT then later DEAD on same node accumulates both counters', async () => {
    const h = makeHarness({ withMetrics: true });
    try {
      addAgedMember(h, 'remote-7', 2_000); // SUSPECT
      runFailureCheck(h.detector);

      // Re-age the same node beyond deadTimeout to trip DEAD on next tick.
      (h.detector as any).lastSeenTimestamps.set(
        'remote-7',
        Date.now() - 6_000,
      );
      runFailureCheck(h.detector);

      expect(
        h.metrics
          .counter('failure_detector.node_suspected.total', { node: 'remote-7' })
          .get(),
      ).toBe(1);
      expect(
        h.metrics
          .counter('failure_detector.node_failed.total', { node: 'remote-7' })
          .get(),
      ).toBe(1);
      expect(h.metrics.histogram('failure_detector.phi.value').getSnapshot().count).toBe(2);
    } finally {
      await h.cleanup();
    }
  });
});
