/**
 * Coverage-gap tests for BootstrapConfig (src/config/BootstrapConfig.ts).
 * The existing topology test covers constructor/validation paths.
 * This file covers lines 292-540:
 *
 *   - static fromStringArray() (lines 292-304)
 *   - constructor processSeedNodes (string with/without port) (lines 311-331)
 *   - addSeed / addStructuredSeed / addSeedNode (lines 336-378)
 *   - removeSeed (lines 383-389)
 *   - getAllSeeds / getStructuredSeeds / getAvailableSeeds / getPermanentSeeds /
 *     getBootstrapSeeds / getSeedNodes (lines 394-447)
 *   - markSeedSuccess / markSeedFailure (lines 452-479)
 *   - startHealthMonitoring / stopHealthMonitoring (lines 484-502)
 *   - getHealthStatus (lines 507-523)
 *   - performHealthCheck auto-recovery (lines 528-542)
 */

import { BootstrapConfig } from '../../../src/config/BootstrapConfig';
import type { SeedNodeInfo } from '../../../src/config/BootstrapConfig';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeSeedInfo(id: string, overrides: Partial<Omit<SeedNodeInfo, 'health'>> = {}): Omit<SeedNodeInfo, 'health'> {
  return {
    id,
    address: '10.0.0.1',
    port: 7001,
    priority: 100,
    isPermanent: true,
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// static fromStringArray
// ---------------------------------------------------------------------------

describe('BootstrapConfig.fromStringArray()', () => {
  it('parses address:port format', () => {
    const results = BootstrapConfig.fromStringArray(['10.0.0.1:9000', '10.0.0.2:9001']);
    expect(results).toHaveLength(2);
    expect(results[0]!.address).toBe('10.0.0.1');
    expect(results[0]!.port).toBe(9000);
    expect(results[1]!.address).toBe('10.0.0.2');
    expect(results[1]!.port).toBe(9001);
  });

  it('defaults port to 8080 when no port is specified', () => {
    const results = BootstrapConfig.fromStringArray(['192.168.1.5']);
    expect(results[0]!.port).toBe(8080);
  });

  it('assigns decreasing priority based on index', () => {
    const results = BootstrapConfig.fromStringArray(['a:1', 'b:2', 'c:3']);
    expect(results[0]!.priority).toBe(100);
    expect(results[1]!.priority).toBe(99);
    expect(results[2]!.priority).toBe(98);
  });

  it('marks all seeds as isPermanent=true', () => {
    const results = BootstrapConfig.fromStringArray(['x:1']);
    expect(results[0]!.isPermanent).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// processSeedNodes via constructor (string seeds)
// ---------------------------------------------------------------------------

describe('BootstrapConfig constructor — processSeedNodes', () => {
  it('parses string seed with port in constructor', () => {
    const cfg = new BootstrapConfig(['10.0.0.1:7001']);
    const seeds = cfg.getAllSeeds();
    expect(seeds).toHaveLength(1);
    expect(seeds[0]!.address).toBe('10.0.0.1');
    expect(seeds[0]!.port).toBe(7001);
  });

  it('parses string seed without port in constructor (defaults to 8080)', () => {
    const cfg = new BootstrapConfig(['10.0.0.2']);
    const seeds = cfg.getAllSeeds();
    expect(seeds[0]!.port).toBe(8080);
  });

  it('accepts structured seed objects in constructor', () => {
    const cfg = new BootstrapConfig([makeSeedInfo('s1')]);
    const seeds = cfg.getAllSeeds();
    expect(seeds[0]!.id).toBe('s1');
  });
});

// ---------------------------------------------------------------------------
// addSeed / addStructuredSeed
// ---------------------------------------------------------------------------

describe('BootstrapConfig — addSeed', () => {
  it('adds a seed with initialized health fields', () => {
    const cfg = new BootstrapConfig();
    cfg.addSeed(makeSeedInfo('node-1'));
    const seeds = cfg.getAllSeeds();
    expect(seeds).toHaveLength(1);
    expect(seeds[0]!.health.isAvailable).toBe(true);
    expect(seeds[0]!.health.failures).toBe(0);
  });

  it('emits "seed-added" event', () => {
    const cfg = new BootstrapConfig();
    const events: any[] = [];
    cfg.on('seed-added', (e) => events.push(e));
    cfg.addSeed(makeSeedInfo('node-2'));
    expect(events).toHaveLength(1);
    expect(events[0].seed.id).toBe('node-2');
  });

  it('addStructuredSeed is an alias for addSeed', () => {
    const cfg = new BootstrapConfig();
    cfg.addStructuredSeed(makeSeedInfo('node-3'));
    expect(cfg.getAllSeeds()).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// addSeedNode (both string and object)
// ---------------------------------------------------------------------------

describe('BootstrapConfig — addSeedNode', () => {
  it('adds structured seed via addSeedNode(object)', () => {
    const cfg = new BootstrapConfig();
    cfg.addSeedNode(makeSeedInfo('obj-node'));
    expect(cfg.getAllSeeds().some((s) => s.id === 'obj-node')).toBe(true);
  });

  it('adds string seed with port via addSeedNode(string)', () => {
    const cfg = new BootstrapConfig();
    cfg.addSeedNode('10.1.1.1:5000');
    const seeds = cfg.getAllSeeds();
    expect(seeds).toHaveLength(1);
    expect(seeds[0]!.address).toBe('10.1.1.1');
    expect(seeds[0]!.port).toBe(5000);
  });

  it('adds string seed without port via addSeedNode (defaults to 8080)', () => {
    const cfg = new BootstrapConfig();
    cfg.addSeedNode('10.1.1.2');
    expect(cfg.getAllSeeds()[0]!.port).toBe(8080);
  });
});

// ---------------------------------------------------------------------------
// removeSeed
// ---------------------------------------------------------------------------

describe('BootstrapConfig — removeSeed', () => {
  it('removes a known seed and returns true', () => {
    const cfg = new BootstrapConfig();
    cfg.addSeed(makeSeedInfo('rm-me'));
    expect(cfg.removeSeed('rm-me')).toBe(true);
    expect(cfg.getAllSeeds()).toHaveLength(0);
  });

  it('emits "seed-removed" when a seed is removed', () => {
    const cfg = new BootstrapConfig();
    cfg.addSeed(makeSeedInfo('evict'));
    const events: any[] = [];
    cfg.on('seed-removed', (e) => events.push(e));
    cfg.removeSeed('evict');
    expect(events[0].seedId).toBe('evict');
  });

  it('returns false for an unknown seedId', () => {
    const cfg = new BootstrapConfig();
    expect(cfg.removeSeed('nobody')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Seed query methods
// ---------------------------------------------------------------------------

describe('BootstrapConfig — seed query methods', () => {
  let cfg: BootstrapConfig;

  beforeEach(() => {
    cfg = new BootstrapConfig();
    cfg.addSeed(makeSeedInfo('perm-high', { priority: 100, isPermanent: true }));
    cfg.addSeed(makeSeedInfo('perm-low', { priority: 50, isPermanent: true }));
    cfg.addSeed(makeSeedInfo('temp-1', { priority: 70, isPermanent: false }));
    cfg.addSeed(makeSeedInfo('temp-2', { priority: 40, isPermanent: false }));
  });

  it('getStructuredSeeds returns all seeds', () => {
    expect(cfg.getStructuredSeeds()).toHaveLength(4);
  });

  it('getAvailableSeeds returns only available seeds sorted by priority', () => {
    const available = cfg.getAvailableSeeds();
    expect(available).toHaveLength(4);
    expect(available[0]!.id).toBe('perm-high'); // priority 100 first
    expect(available[1]!.id).toBe('temp-1');    // priority 70
  });

  it('getAvailableSeeds excludes unavailable seeds', () => {
    // Mark perm-high as unavailable
    const seed = cfg.getAllSeeds().find((s) => s.id === 'perm-high')!;
    seed.health.isAvailable = false;
    expect(cfg.getAvailableSeeds().map((s) => s.id)).not.toContain('perm-high');
  });

  it('getPermanentSeeds returns only isPermanent=true seeds', () => {
    const perms = cfg.getPermanentSeeds();
    expect(perms.every((s) => s.isPermanent)).toBe(true);
    expect(perms).toHaveLength(2);
  });

  it('getBootstrapSeeds returns available permanent seeds first, then up to 3 temporary', () => {
    const bs = cfg.getBootstrapSeeds();
    const ids = bs.map((s) => s.id);
    expect(ids.indexOf('perm-high')).toBeLessThan(ids.indexOf('temp-1'));
  });

  it('getSeedNodes returns address:port strings for seeds with port format', () => {
    const nodes = cfg.getSeedNodes();
    expect(nodes[0]).toMatch(/10\.0\.0\.1:\d+/);
  });

  it('getSeedNodes returns bare address for seeds with originalFormat=address', () => {
    cfg.addSeed({ ...makeSeedInfo('bare'), metadata: { source: 'string', originalFormat: 'address' } });
    const nodes = cfg.getSeedNodes();
    expect(nodes.some((n) => !n.includes(':'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// markSeedSuccess / markSeedFailure
// ---------------------------------------------------------------------------

describe('BootstrapConfig — health tracking', () => {
  it('markSeedSuccess resets health and emits "seed-success"', () => {
    const cfg = new BootstrapConfig();
    cfg.addSeed(makeSeedInfo('healthy-node'));
    const seed = cfg.getAllSeeds()[0]!;
    seed.health.failures = 2;
    seed.health.isAvailable = false;

    const events: any[] = [];
    cfg.on('seed-success', (e) => events.push(e));
    cfg.markSeedSuccess('healthy-node');

    expect(seed.health.isAvailable).toBe(true);
    expect(seed.health.failures).toBe(0);
    expect(events).toHaveLength(1);
  });

  it('markSeedSuccess is a no-op for unknown seedId', () => {
    const cfg = new BootstrapConfig();
    expect(() => cfg.markSeedSuccess('ghost')).not.toThrow();
  });

  it('markSeedFailure increments failures without marking unavailable (below threshold)', () => {
    const cfg = new BootstrapConfig([], undefined, undefined, false, {}, {}, {}, { maxFailures: 5 });
    cfg.addSeed(makeSeedInfo('flaky'));

    cfg.markSeedFailure('flaky', new Error('timeout'));
    const seed = cfg.getAllSeeds()[0]!;
    expect(seed.health.failures).toBe(1);
    expect(seed.health.isAvailable).toBe(true); // still available, threshold=5
  });

  it('markSeedFailure marks unavailable and emits "seed-failed" at threshold', () => {
    const cfg = new BootstrapConfig([], undefined, undefined, false, {}, {}, {}, { maxFailures: 2 });
    cfg.addSeed(makeSeedInfo('unreliable'));

    const events: any[] = [];
    cfg.on('seed-failed', (e) => events.push(e));

    cfg.markSeedFailure('unreliable');
    expect(cfg.getAllSeeds()[0]!.health.isAvailable).toBe(true); // 1 failure, threshold=2

    cfg.markSeedFailure('unreliable', new Error('down'));
    expect(cfg.getAllSeeds()[0]!.health.isAvailable).toBe(false); // 2nd failure hits threshold
    expect(events).toHaveLength(1);
    expect(events[0].error?.message).toBe('down');
  });

  it('markSeedFailure is a no-op for unknown seedId', () => {
    const cfg = new BootstrapConfig();
    expect(() => cfg.markSeedFailure('ghost')).not.toThrow();
  });
});

// ---------------------------------------------------------------------------
// startHealthMonitoring / stopHealthMonitoring / getHealthStatus
// ---------------------------------------------------------------------------

describe('BootstrapConfig — health monitoring', () => {
  beforeEach(() => { jest.useFakeTimers(); });
  afterEach(() => { jest.useRealTimers(); });

  it('startHealthMonitoring starts an interval', () => {
    const cfg = new BootstrapConfig([], undefined, undefined, false, {}, {}, {}, {
      enabled: true, healthCheckInterval: 1000,
    });
    cfg.startHealthMonitoring();
    expect((cfg as any).healthCheckInterval).toBeDefined();
    cfg.stopHealthMonitoring();
  });

  it('startHealthMonitoring is idempotent', () => {
    const cfg = new BootstrapConfig([], undefined, undefined, false, {}, {}, {}, {
      enabled: true, healthCheckInterval: 1000,
    });
    cfg.startHealthMonitoring();
    const first = (cfg as any).healthCheckInterval;
    cfg.startHealthMonitoring(); // second call should not replace
    expect((cfg as any).healthCheckInterval).toBe(first);
    cfg.stopHealthMonitoring();
  });

  it('stopHealthMonitoring clears the interval', () => {
    const cfg = new BootstrapConfig([], undefined, undefined, false, {}, {}, {}, {
      enabled: true, healthCheckInterval: 500,
    });
    cfg.startHealthMonitoring();
    cfg.stopHealthMonitoring();
    expect((cfg as any).healthCheckInterval).toBeUndefined();
  });

  it('performHealthCheck auto-recovers failed seeds past failureTimeout', () => {
    const cfg = new BootstrapConfig([], undefined, undefined, false, {}, {}, {}, {
      enabled: true,
      healthCheckInterval: 100,
      maxFailures: 1,
      failureTimeout: 1, // eligible for recovery after 1ms
    });
    cfg.addSeed(makeSeedInfo('recovering'));
    cfg.markSeedFailure('recovering'); // marks unavailable (threshold=1)

    const seed = cfg.getAllSeeds()[0]!;
    seed.health.lastFailure = Date.now() - 100; // set lastFailure 100ms in the past

    const events: any[] = [];
    cfg.on('seed-recovered', (e) => events.push(e));

    cfg.startHealthMonitoring();
    jest.advanceTimersByTime(200); // trigger the health check

    expect(seed.health.isAvailable).toBe(true);
    expect(events).toHaveLength(1);
    cfg.stopHealthMonitoring();
  });
});

// ---------------------------------------------------------------------------
// getHealthStatus
// ---------------------------------------------------------------------------

describe('BootstrapConfig — getHealthStatus()', () => {
  it('returns correct counts', () => {
    const cfg = new BootstrapConfig();
    cfg.addSeed(makeSeedInfo('a'));
    cfg.addSeed(makeSeedInfo('b'));
    // mark b as unavailable
    cfg.getAllSeeds().find((s) => s.id === 'b')!.health.isAvailable = false;

    const status = cfg.getHealthStatus();
    expect(status.totalSeeds).toBe(2);
    expect(status.availableSeeds).toBe(1);
    expect(status.failedSeeds).toBe(1);
    expect(status.seedDetails).toHaveLength(2);
  });
});
