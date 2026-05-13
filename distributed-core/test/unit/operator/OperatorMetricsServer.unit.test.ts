/**
 * Unit tests for `OperatorMetricsServer`.
 *
 * The HTTP exporter is mocked so no actual port is bound.
 * Fake timers let us trigger `scrapeControllers` deterministically.
 *
 * Covers:
 *   - constructor: creates MetricsRegistry with leader_status gauge at 0
 *   - registerController: added to the controller list
 *   - setLeader: sets leader_status gauge to 1 or 0
 *   - getRegistry: returns the internal MetricsRegistry
 *   - start / stop lifecycle: calls exporter.start / stop, clears timer
 *   - scrapeControllers: accumulates deltas in counters, sets gauge, observes histogram
 *   - scrapeControllers: idempotent on zero-delta (no double-inc)
 *   - scrapeControllers: multiple controllers tracked independently
 */

// Mock the HTTP exporter so no real port is bound.
jest.mock('../../../src/monitoring/metrics/PrometheusExporter', () => ({
  PrometheusHttpExporter: jest.fn().mockImplementation(() => ({
    start: jest.fn().mockResolvedValue(undefined),
    stop: jest.fn().mockResolvedValue(undefined),
    port: 0,
  })),
}));

import { OperatorMetricsServer } from '../../../src/operator/OperatorMetricsServer';
import type { ControllerMetrics } from '../../../src/controlplane/k8s/operator/Controller';

// ─── Helpers ──────────────────────────────────────────────────────────────────

function makeControllerSource(name: string, metrics: ControllerMetrics) {
  return { name, metrics: () => metrics };
}

function baseMetrics(overrides: Partial<ControllerMetrics> = {}): ControllerMetrics {
  return {
    reconcileTotal: 0,
    reconcileErrors: 0,
    queueDepth: 0,
    durationSamples: [],
    ...overrides,
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('OperatorMetricsServer', () => {
  let server: OperatorMetricsServer;

  beforeEach(() => {
    jest.useFakeTimers();
    server = new OperatorMetricsServer({ port: 0 });
  });

  afterEach(async () => {
    await server.stop();
    jest.useRealTimers();
  });

  // ─── constructor ──────────────────────────────────────────────────────────

  describe('constructor', () => {
    it('initialises leader_status gauge at 0', () => {
      const reg = server.getRegistry();
      const g = reg.gauge('leader_status', {});
      expect(g.get()).toBe(0);
    });
  });

  // ─── setLeader ────────────────────────────────────────────────────────────

  describe('setLeader', () => {
    it('sets leader_status to 1 when true', () => {
      server.setLeader(true);
      expect(server.getRegistry().gauge('leader_status', {}).get()).toBe(1);
    });

    it('sets leader_status to 0 when false', () => {
      server.setLeader(true);
      server.setLeader(false);
      expect(server.getRegistry().gauge('leader_status', {}).get()).toBe(0);
    });
  });

  // ─── registerController ───────────────────────────────────────────────────

  describe('registerController', () => {
    it('adds the controller to the scrape list (reflected after scrape)', async () => {
      const ctrl = makeControllerSource('foo', baseMetrics({ reconcileTotal: 3 }));
      server.registerController(ctrl);
      await server.start();
      jest.advanceTimersByTime(5_000);
      // After one scrape interval, the counter for 'foo' should be present
      const reg = server.getRegistry();
      expect(reg.counter('reconcile_total', { controller: 'foo' }).get()).toBe(3);
    });
  });

  // ─── getRegistry ─────────────────────────────────────────────────────────

  describe('getRegistry', () => {
    it('returns the internal MetricsRegistry', () => {
      const reg = server.getRegistry();
      expect(reg).toBeDefined();
      // Smoke-test: can register a custom counter on it
      const c = reg.counter('custom', {});
      c.inc(5);
      expect(c.get()).toBe(5);
    });
  });

  // ─── start / stop ─────────────────────────────────────────────────────────

  describe('start / stop', () => {
    it('calls exporter.start on start()', async () => {
      const { PrometheusHttpExporter } = jest.requireMock('../../../src/monitoring/metrics/PrometheusExporter');
      const exporterInstance = (PrometheusHttpExporter as jest.Mock).mock.results.at(-1)?.value;
      await server.start();
      expect(exporterInstance.start).toHaveBeenCalledTimes(1);
    });

    it('calls exporter.stop on stop()', async () => {
      const { PrometheusHttpExporter } = jest.requireMock('../../../src/monitoring/metrics/PrometheusExporter');
      const exporterInstance = (PrometheusHttpExporter as jest.Mock).mock.results.at(-1)?.value;
      await server.start();
      await server.stop();
      expect(exporterInstance.stop).toHaveBeenCalledTimes(1);
    });

    it('start() is idempotent (calling twice does not create duplicate timers)', async () => {
      await server.start();
      await server.start(); // second call should be ignored
      const ctrl = makeControllerSource('idempotent', baseMetrics({ reconcileTotal: 2 }));
      server.registerController(ctrl);
      jest.advanceTimersByTime(5_000);
      // Counter should be 2, not 4 (would be 4 if two timers fired)
      expect(server.getRegistry().counter('reconcile_total', { controller: 'idempotent' }).get()).toBe(2);
    });
  });

  // ─── scrapeControllers ───────────────────────────────────────────────────

  describe('scrapeControllers', () => {
    it('accumulates reconcileTotal deltas across multiple scrapes', async () => {
      let total = 0;
      const ctrl = { name: 'my-ctrl', metrics: () => baseMetrics({ reconcileTotal: total }) };
      server.registerController(ctrl);
      await server.start();

      // First scrape: total goes from 0 → 5
      total = 5;
      jest.advanceTimersByTime(5_000);
      expect(server.getRegistry().counter('reconcile_total', { controller: 'my-ctrl' }).get()).toBe(5);

      // Second scrape: total goes from 5 → 8 (delta = 3)
      total = 8;
      jest.advanceTimersByTime(5_000);
      expect(server.getRegistry().counter('reconcile_total', { controller: 'my-ctrl' }).get()).toBe(8);
    });

    it('accumulates reconcileErrors deltas', async () => {
      let errors = 0;
      const ctrl = { name: 'err-ctrl', metrics: () => baseMetrics({ reconcileErrors: errors }) };
      server.registerController(ctrl);
      await server.start();

      errors = 2;
      jest.advanceTimersByTime(5_000);
      expect(server.getRegistry().counter('reconcile_errors_total', { controller: 'err-ctrl' }).get()).toBe(2);
    });

    it('sets queueDepth gauge to the current value', async () => {
      let depth = 10;
      const ctrl = { name: 'q-ctrl', metrics: () => baseMetrics({ queueDepth: depth }) };
      server.registerController(ctrl);
      await server.start();

      jest.advanceTimersByTime(5_000);
      expect(server.getRegistry().gauge('workqueue_depth', { controller: 'q-ctrl' }).get()).toBe(10);

      depth = 3;
      jest.advanceTimersByTime(5_000);
      expect(server.getRegistry().gauge('workqueue_depth', { controller: 'q-ctrl' }).get()).toBe(3);
    });

    it('does not increment counters when delta is zero', async () => {
      const ctrl = makeControllerSource('stable', baseMetrics({ reconcileTotal: 5 }));
      server.registerController(ctrl);
      await server.start();

      jest.advanceTimersByTime(5_000); // first scrape — delta = 5
      jest.advanceTimersByTime(5_000); // second scrape — delta = 0 (same value)

      expect(server.getRegistry().counter('reconcile_total', { controller: 'stable' }).get()).toBe(5);
    });

    it('observes durationSamples in the histogram', async () => {
      const ctrl = {
        name: 'dur-ctrl',
        metrics: () => baseMetrics({ durationSamples: [0.1, 0.2, 0.3] }),
      };
      server.registerController(ctrl);
      await server.start();
      jest.advanceTimersByTime(5_000);

      const snap = server.getRegistry()
        .histogram('reconcile_duration_seconds', { controller: 'dur-ctrl' }, 1000)
        .getSnapshot();
      expect(snap.count).toBe(3);
    });

    it('tracks multiple controllers independently', async () => {
      let a = 0, b = 0;
      server.registerController({ name: 'ctrl-a', metrics: () => baseMetrics({ reconcileTotal: a }) });
      server.registerController({ name: 'ctrl-b', metrics: () => baseMetrics({ reconcileTotal: b }) });
      await server.start();

      a = 10; b = 20;
      jest.advanceTimersByTime(5_000);

      expect(server.getRegistry().counter('reconcile_total', { controller: 'ctrl-a' }).get()).toBe(10);
      expect(server.getRegistry().counter('reconcile_total', { controller: 'ctrl-b' }).get()).toBe(20);
    });
  });
});
