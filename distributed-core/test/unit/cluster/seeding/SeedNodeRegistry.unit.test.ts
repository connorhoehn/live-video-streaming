import { SeedNodeRegistry } from '../../../../src/cluster/seeding/SeedNodeRegistry';

function seed(id: string, priority = 100, isPermanent = true) {
  return { id, address: `host-${id}`, port: 7000, priority, isPermanent };
}

describe('SeedNodeRegistry', () => {
  let reg: SeedNodeRegistry;

  beforeEach(() => {
    reg = new SeedNodeRegistry({ maxFailures: 3, failureTimeout: 60_000 });
  });

  afterEach(() => reg.stopHealthMonitoring());

  describe('addSeed / removeSeed', () => {
    it('addSeed initialises health and fires seed-added', () => {
      const added = jest.fn();
      reg.on('seed-added', added);
      reg.addSeed(seed('s1'));
      expect(reg.getAllSeeds()).toHaveLength(1);
      expect(reg.getAllSeeds()[0]!.health.isAvailable).toBe(true);
      expect(added).toHaveBeenCalledTimes(1);
    });

    it('removeSeed removes and fires seed-removed', () => {
      const removed = jest.fn();
      reg.on('seed-removed', removed);
      reg.addSeed(seed('s1'));
      expect(reg.removeSeed('s1')).toBe(true);
      expect(reg.getAllSeeds()).toHaveLength(0);
      expect(removed).toHaveBeenCalledWith({ seedId: 's1' });
    });

    it('removeSeed returns false for unknown id', () => {
      expect(reg.removeSeed('ghost')).toBe(false);
    });
  });

  describe('getAvailableSeeds', () => {
    it('excludes unavailable seeds', () => {
      reg.addSeed(seed('s1'));
      // exhaust failures to mark unavailable
      for (let i = 0; i < 3; i++) reg.markSeedFailure('s1');
      expect(reg.getAvailableSeeds()).toHaveLength(0);
    });

    it('excludes seeds with priority 0', () => {
      reg.addSeed(seed('s1', 0));
      expect(reg.getAvailableSeeds()).toHaveLength(0);
    });

    it('sorts by priority descending', () => {
      reg.addSeed(seed('lo', 10));
      reg.addSeed(seed('hi', 50));
      reg.addSeed(seed('mid', 30));
      const ids = reg.getAvailableSeeds().map(s => s.id);
      expect(ids).toEqual(['hi', 'mid', 'lo']);
    });
  });

  describe('getBootstrapSeeds', () => {
    it('returns permanent seeds first, temporary limited to 3', () => {
      reg.addSeed(seed('p1', 100, true));
      reg.addSeed(seed('p2', 90, true));
      for (let i = 1; i <= 5; i++) reg.addSeed(seed(`t${i}`, 50 - i, false));

      const bs = reg.getBootstrapSeeds();
      const permanent = bs.filter(s => s.isPermanent);
      const temporary = bs.filter(s => !s.isPermanent);
      expect(permanent).toHaveLength(2);
      expect(temporary.length).toBeLessThanOrEqual(3);
    });

    it('excludes unavailable seeds', () => {
      reg.addSeed(seed('s1', 100, true));
      for (let i = 0; i < 3; i++) reg.markSeedFailure('s1');
      expect(reg.getBootstrapSeeds()).toHaveLength(0);
    });
  });

  describe('markSeedFailure / markSeedSuccess', () => {
    it('fires seed-degraded below maxFailures', () => {
      const degraded = jest.fn();
      reg.on('seed-degraded', degraded);
      reg.addSeed(seed('s1'));
      reg.markSeedFailure('s1');
      expect(degraded).toHaveBeenCalledTimes(1);
      expect(reg.getAllSeeds()[0]!.health.isAvailable).toBe(true);
    });

    it('fires seed-failed and marks unavailable at maxFailures', () => {
      const failed = jest.fn();
      reg.on('seed-failed', failed);
      reg.addSeed(seed('s1'));
      for (let i = 0; i < 3; i++) reg.markSeedFailure('s1');
      expect(failed).toHaveBeenCalledTimes(1);
      expect(reg.getAllSeeds()[0]!.health.isAvailable).toBe(false);
    });

    it('markSeedSuccess resets failures and fires seed-recovered', () => {
      const recovered = jest.fn();
      reg.on('seed-recovered', recovered);
      reg.addSeed(seed('s1'));
      reg.markSeedFailure('s1');
      reg.markSeedSuccess('s1');
      const s = reg.getAllSeeds()[0]!;
      expect(s.health.failures).toBe(0);
      expect(s.health.isAvailable).toBe(true);
      expect(recovered).toHaveBeenCalledTimes(1);
    });
  });

  describe('getHealthStatus', () => {
    it('reports correct counts and ratio', () => {
      reg.addSeed(seed('p1', 100, true));
      reg.addSeed(seed('t1', 80, false));
      reg.addSeed(seed('failing', 60, false));
      reg.markSeedFailure('failing'); // degraded, still available

      const hs = reg.getHealthStatus();
      expect(hs.totalSeeds).toBe(3);
      expect(hs.permanentSeeds).toBe(1);
      expect(hs.temporarySeeds).toBe(2);
      expect(hs.availableSeeds).toBe(3);
      expect(hs.degradedSeeds).toHaveLength(1);
      expect(hs.healthyRatio).toBeCloseTo(1);
    });

    it('returns ratio 0 when registry is empty', () => {
      expect(reg.getHealthStatus().healthyRatio).toBe(0);
    });
  });

  describe('startHealthMonitoring', () => {
    it('is idempotent — calling twice does not throw', () => {
      expect(() => {
        reg.startHealthMonitoring();
        reg.startHealthMonitoring();
      }).not.toThrow();
    });
  });

  describe('SeedNodeRegistry.fromStringArray', () => {
    it('parses host:port pairs', () => {
      const seeds = SeedNodeRegistry.fromStringArray(['alpha:9000', 'beta:9001']);
      expect(seeds[0]!.address).toBe('alpha');
      expect(seeds[0]!.port).toBe(9000);
      expect(seeds[1]!.address).toBe('beta');
    });

    it('defaults port to 8080 when absent', () => {
      const seeds = SeedNodeRegistry.fromStringArray(['myhost']);
      expect(seeds[0]!.port).toBe(8080);
    });

    it('assigns descending priority to earlier entries', () => {
      const seeds = SeedNodeRegistry.fromStringArray(['a:1', 'b:2', 'c:3']);
      expect(seeds[0]!.priority).toBeGreaterThan(seeds[1]!.priority);
    });
  });

  describe('toLegacyStringArray', () => {
    it('returns host:port for available seeds', () => {
      reg.addSeed(seed('s1', 100));
      expect(reg.toLegacyStringArray()).toContain('host-s1:7000');
    });
  });
});
