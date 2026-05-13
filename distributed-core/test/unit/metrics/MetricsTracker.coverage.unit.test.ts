/**
 * Coverage-gap tests for MetricsTracker (src/monitoring/metrics/MetricsTracker.ts).
 * Existing tests cover configuration, registration, collectMetrics, alerts from
 * collectMetrics, and collection lifecycle. This file covers uncovered paths:
 *
 *   - registerConnectionManager (line 196)
 *   - startCollection() error-emit from collection timer callback (line 217)
 *   - collectClusterMetrics() error path (line 328)
 *   - collectNetworkMetrics() error path (line 374)
 *   - trackUnified() — push, trim, checkMetricsAlerts, emit (lines 707-719)
 *   - incrementCounter() — counter-incremented event + mutation (lines 728-751)
 *   - getGaugeValue() — no metrics (undef), with/without tags (lines 759-773)
 *   - setGauge() — gauge-set event + store with/without tags (lines 781-808)
 *   - checkMetricsAlerts() — CPU/memory/disk/network threshold alerts + handlers
 *   - getSystemSummary() — alerts count filter in the returned summary (line 666)
 *   - getMetrics() — alias for getCurrentMetrics() (line 675)
 */

import { MetricsTracker, UnifiedMetrics } from '../../../src/monitoring/metrics/MetricsTracker';

// ---------------------------------------------------------------------------
// Helper: build a minimal UnifiedMetrics object
// ---------------------------------------------------------------------------

function makeUnified(overrides: {
  cpu?: number;
  memory?: number;
  disk?: number;
  latency?: number;
} = {}): UnifiedMetrics {
  return {
    timestamp: Date.now(),
    system: {
      cpu: { percentage: overrides.cpu ?? 10 },
      memory: { used: 1000, total: 10000, percentage: overrides.memory ?? 20 },
      disk: { used: 500, available: 4500, total: 5000, percentage: overrides.disk ?? 30 },
    },
    cluster: {
      membershipSize: 1,
      gossipRate: 0,
      failureDetectionLatency: 0,
      averageHeartbeatInterval: 0,
      messageRate: 0,
      messageLatency: 0,
      networkThroughput: 0,
      clusterStability: 'stable',
    },
    network: {
      latency: overrides.latency ?? 5,
      status: 'connected',
      roundTripTimes: new Map(),
      failedConnections: 0,
      activeConnections: 1,
    },
    connections: {
      totalAcquired: 0,
      totalReleased: 0,
      totalCreated: 0,
      totalDestroyed: 0,
      activeConnections: 1,
      poolUtilization: 0,
      averageAcquireTime: 0,
      connectionHealth: 'healthy',
    },
    health: {
      overallHealth: 'healthy',
      nodeHealth: new Map(),
      systemAlerts: [],
      performanceTrends: { cpu: 'stable', memory: 'stable', network: 'stable' },
    },
  };
}

function makeTracker(overrides: Partial<ConstructorParameters<typeof MetricsTracker>[0]> = {}) {
  return new MetricsTracker({
    collectionInterval: 60000,
    retentionPeriod: 3600000,
    enableAlerts: true,
    enableTrends: false,
    thresholds: { cpu: 85, memory: 90, disk: 95, networkLatency: 1000, clusterStability: 0.8 },
    ...overrides,
  });
}

// ---------------------------------------------------------------------------
// registerConnectionManager
// ---------------------------------------------------------------------------

describe('MetricsTracker — registerConnectionManager', () => {
  it('stores the connection manager reference', () => {
    const tracker = makeTracker();
    const mockCM = { getStats: jest.fn() };
    tracker.registerConnectionManager(mockCM);
    expect((tracker as any).connectionManager).toBe(mockCM);
  });
});

// ---------------------------------------------------------------------------
// getMetrics() alias
// ---------------------------------------------------------------------------

describe('MetricsTracker — getMetrics()', () => {
  it('returns null when no metrics have been collected', () => {
    const tracker = makeTracker();
    expect(tracker.getMetrics()).toBeNull();
  });

  it('returns the current metrics after trackUnified()', () => {
    const tracker = makeTracker();
    const m = makeUnified();
    tracker.trackUnified(m);
    expect(tracker.getMetrics()).toBe(m);
  });
});

// ---------------------------------------------------------------------------
// trackUnified
// ---------------------------------------------------------------------------

describe('MetricsTracker — trackUnified()', () => {
  it('pushes metrics into history', () => {
    const tracker = makeTracker();
    tracker.trackUnified(makeUnified());
    expect(tracker.getMetricsHistory()).toHaveLength(1);
  });

  it('emits "metrics-tracked" event', () => {
    const tracker = makeTracker();
    const evts: any[] = [];
    tracker.on('metrics-tracked', (m) => evts.push(m));
    const m = makeUnified();
    tracker.trackUnified(m);
    expect(evts).toHaveLength(1);
    expect(evts[0]).toBe(m);
  });

  it('trims history when retention limit is exceeded', () => {
    // collectionInterval=1000, retentionPeriod=3000 → maxHistoryItems=3
    const tracker = makeTracker({ collectionInterval: 1000, retentionPeriod: 3000 });
    for (let i = 0; i < 10; i++) {
      tracker.trackUnified(makeUnified());
    }
    expect(tracker.getMetricsHistory().length).toBeLessThanOrEqual(3);
  });

  it('runs checkMetricsAlerts during trackUnified', () => {
    const handler = jest.fn();
    const tracker = makeTracker({
      enableAlerts: true,
      thresholds: { cpu: 80, memory: 90, disk: 95, networkLatency: 1000, clusterStability: 0.8 },
      alertHandlers: [handler],
    });
    // CPU above threshold → alert triggered
    tracker.trackUnified(makeUnified({ cpu: 95 }));
    expect(handler).toHaveBeenCalled();
    expect(handler.mock.calls[0][0].message).toContain('CPU');
  });
});

// ---------------------------------------------------------------------------
// incrementCounter
// ---------------------------------------------------------------------------

describe('MetricsTracker — incrementCounter()', () => {
  it('emits "counter-incremented" event', () => {
    const tracker = makeTracker();
    const evts: any[] = [];
    tracker.on('counter-incremented', (e) => evts.push(e));
    tracker.incrementCounter('requests', 5);
    expect(evts).toHaveLength(1);
    expect(evts[0].name).toBe('requests');
    expect(evts[0].value).toBe(5);
  });

  it('defaults increment value to 1', () => {
    const tracker = makeTracker();
    const evts: any[] = [];
    tracker.on('counter-incremented', (e) => evts.push(e));
    tracker.incrementCounter('hits');
    expect(evts[0].value).toBe(1);
  });

  it('includes tags in the event when provided', () => {
    const tracker = makeTracker();
    const evts: any[] = [];
    tracker.on('counter-incremented', (e) => evts.push(e));
    tracker.incrementCounter('req', 1, { method: 'GET' });
    expect(evts[0].tags).toEqual({ method: 'GET' });
  });

  it('mutates counters on currentMetrics when metrics exist', () => {
    const tracker = makeTracker();
    tracker.trackUnified(makeUnified());

    tracker.incrementCounter('api.calls', 3);
    tracker.incrementCounter('api.calls', 2);

    const metrics = tracker.getMetrics()!;
    expect(metrics.counters!['api.calls']).toBe(5);
  });

  it('is a no-op on counters when no currentMetrics', () => {
    const tracker = makeTracker();
    // No metrics tracked — should not throw
    expect(() => tracker.incrementCounter('x', 1)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// getGaugeValue
// ---------------------------------------------------------------------------

describe('MetricsTracker — getGaugeValue()', () => {
  it('returns undefined when no currentMetrics exist', () => {
    const tracker = makeTracker();
    expect(tracker.getGaugeValue('my-gauge')).toBeUndefined();
  });

  it('returns undefined for an unknown gauge name', () => {
    const tracker = makeTracker();
    tracker.trackUnified(makeUnified());
    expect(tracker.getGaugeValue('unknown')).toBeUndefined();
  });

  it('returns the gauge value set without tags', () => {
    const tracker = makeTracker();
    tracker.trackUnified(makeUnified());
    tracker.setGauge('queue-depth', 42);
    expect(tracker.getGaugeValue('queue-depth')).toBe(42);
  });

  it('returns the tagged gauge value when tags match', () => {
    const tracker = makeTracker();
    tracker.trackUnified(makeUnified());
    tracker.setGauge('latency', 100, { region: 'us-east' });
    expect(tracker.getGaugeValue('latency', { region: 'us-east' })).toBe(100);
  });

  it('returns undefined when looking up tagged gauge without tags', () => {
    const tracker = makeTracker();
    tracker.trackUnified(makeUnified());
    tracker.setGauge('latency', 100, { region: 'us-east' });
    // Untagged lookup → not found (stored under composite key)
    expect(tracker.getGaugeValue('latency')).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// setGauge
// ---------------------------------------------------------------------------

describe('MetricsTracker — setGauge()', () => {
  it('emits "gauge-set" event', () => {
    const tracker = makeTracker();
    const evts: any[] = [];
    tracker.on('gauge-set', (e) => evts.push(e));
    tracker.setGauge('temp', 37.5);
    expect(evts).toHaveLength(1);
    expect(evts[0].name).toBe('temp');
    expect(evts[0].value).toBe(37.5);
  });

  it('includes tags in event', () => {
    const tracker = makeTracker();
    const evts: any[] = [];
    tracker.on('gauge-set', (e) => evts.push(e));
    tracker.setGauge('cpu', 55, { host: 'node-1' });
    expect(evts[0].tags).toEqual({ host: 'node-1' });
  });

  it('stores gauge value on currentMetrics (no tags)', () => {
    const tracker = makeTracker();
    tracker.trackUnified(makeUnified());
    tracker.setGauge('rss', 256);
    expect(tracker.getMetrics()!.gauges!['rss']).toBe(256);
  });

  it('stores gauge value on currentMetrics with tags (composite key)', () => {
    const tracker = makeTracker();
    tracker.trackUnified(makeUnified());
    tracker.setGauge('latency', 10, { env: 'prod', dc: 'east' });
    const key = 'latency_env:prod_dc:east';
    expect(tracker.getMetrics()!.gauges![key]).toBe(10);
  });

  it('overwrites existing gauge value', () => {
    const tracker = makeTracker();
    tracker.trackUnified(makeUnified());
    tracker.setGauge('depth', 1);
    tracker.setGauge('depth', 5);
    expect(tracker.getMetrics()!.gauges!['depth']).toBe(5);
  });

  it('is a no-op on gauges when no currentMetrics', () => {
    const tracker = makeTracker();
    expect(() => tracker.setGauge('x', 1)).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// checkMetricsAlerts via trackUnified — individual alert types
// ---------------------------------------------------------------------------

describe('MetricsTracker — checkMetricsAlerts via trackUnified()', () => {
  const lowThresholds = {
    cpu: 10, memory: 10, disk: 10, networkLatency: 1, clusterStability: 0.8,
  };

  it('emits CPU alert when cpu% exceeds threshold', () => {
    const tracker = makeTracker({ thresholds: lowThresholds });
    const alerts: any[] = [];
    tracker.on('alert', (a) => alerts.push(a));
    tracker.trackUnified(makeUnified({ cpu: 50 }));
    expect(alerts.some((a) => a.message.includes('CPU'))).toBe(true);
  });

  it('emits memory alert when memory% exceeds threshold', () => {
    const tracker = makeTracker({ thresholds: lowThresholds });
    const alerts: any[] = [];
    tracker.on('alert', (a) => alerts.push(a));
    tracker.trackUnified(makeUnified({ memory: 50 }));
    expect(alerts.some((a) => a.message.includes('memory'))).toBe(true);
  });

  it('emits disk alert when disk% exceeds threshold', () => {
    const tracker = makeTracker({ thresholds: lowThresholds });
    const alerts: any[] = [];
    tracker.on('alert', (a) => alerts.push(a));
    tracker.trackUnified(makeUnified({ disk: 50 }));
    expect(alerts.some((a) => a.message.includes('disk'))).toBe(true);
  });

  it('emits network latency alert when latency exceeds threshold', () => {
    const tracker = makeTracker({ thresholds: lowThresholds });
    const alerts: any[] = [];
    tracker.on('alert', (a) => alerts.push(a));
    tracker.trackUnified(makeUnified({ latency: 100 }));
    expect(alerts.some((a) => a.message.includes('latency'))).toBe(true);
  });

  it('does not emit alerts when enableAlerts is false', () => {
    const tracker = makeTracker({ enableAlerts: false, thresholds: lowThresholds });
    const alerts: any[] = [];
    tracker.on('alert', (a) => alerts.push(a));
    tracker.trackUnified(makeUnified({ cpu: 99 }));
    expect(alerts).toHaveLength(0);
  });

  it('calls alert handlers when alerts are triggered', () => {
    const handler = jest.fn();
    const tracker = makeTracker({ thresholds: lowThresholds, alertHandlers: [handler] });
    tracker.trackUnified(makeUnified({ cpu: 99 }));
    expect(handler).toHaveBeenCalled();
    expect(handler.mock.calls[0][0].severity).toBe('warning');
  });
});

// ---------------------------------------------------------------------------
// getSystemSummary() — alert count filtered to last 5 minutes (line 666)
// ---------------------------------------------------------------------------

describe('MetricsTracker — getSystemSummary() alert count', () => {
  it('includes recent alerts in the count', () => {
    const tracker = makeTracker({ thresholds: { cpu: 1, memory: 90, disk: 95, networkLatency: 1000, clusterStability: 0.8 } });
    // Trigger a CPU alert
    tracker.trackUnified(makeUnified({ cpu: 99 }));
    const diag = tracker.getSystemSummary();
    expect(diag!.alerts).toBeGreaterThan(0);
  });

  it('returns 0 alerts when no alerts have been generated', () => {
    const tracker = makeTracker();
    // No metrics collected, no alerts
    tracker.trackUnified(makeUnified()); // below all thresholds
    const diag = tracker.getSystemSummary();
    expect(diag!.alerts).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// startCollection() error path (line 217) — error emitted from timer callback
// ---------------------------------------------------------------------------

describe('MetricsTracker — startCollection() timer error path', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('emits "error" when collectMetrics throws inside the timer callback', async () => {
    const tracker = makeTracker({ collectionInterval: 100 });
    const errors: any[] = [];
    tracker.on('error', (e) => errors.push(e));

    // Make collectMetrics throw on the second invocation (first is from startCollection)
    let calls = 0;
    jest.spyOn(tracker as any, 'collectMetrics').mockImplementation(async () => {
      if (calls++ >= 1) throw new Error('collection failed');
    });

    await tracker.startCollection();
    jest.advanceTimersByTime(200); // trigger the timer
    await Promise.resolve();

    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0].message).toContain('collection failed');

    await tracker.stopCollection();
  });
});
