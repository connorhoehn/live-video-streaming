/**
 * Validation tests for `BootstrapConfig.topology` — the multi-AZ
 * topology config block added in P1 of the multi-AZ rollout.
 *
 * Single-AZ deployments (no `topology`, or `mode: 'single-az'`) must
 * remain first-class — none of these constructions should throw.
 */

import { BootstrapConfig, TopologyConfig } from '../../../src/config/BootstrapConfig';

function makeConfig(topology?: TopologyConfig, enableLogging = false): BootstrapConfig {
  return BootstrapConfig.create({ topology, enableLogging });
}

describe('BootstrapConfig.topology validation', () => {
  describe('default / single-AZ', () => {
    it('accepts no topology block (single-AZ default)', () => {
      const cfg = BootstrapConfig.create();
      expect(cfg.topology).toBeUndefined();
    });

    it("accepts mode: 'single-az' with no other fields", () => {
      const cfg = makeConfig({ mode: 'single-az' });
      expect(cfg.topology?.mode).toBe('single-az');
    });
  });

  describe('multi-AZ — required fields', () => {
    it("rejects mode: 'multi-az' without localZone", () => {
      expect(() =>
        makeConfig({
          mode: 'multi-az',
          expectedZones: ['az-a', 'az-b', 'az-c'],
        } as TopologyConfig),
      ).toThrow(/localZone/);
    });

    it("rejects mode: 'multi-az' without expectedZones", () => {
      expect(() =>
        makeConfig({
          mode: 'multi-az',
          localZone: 'az-a',
        } as TopologyConfig),
      ).toThrow(/expectedZones/);
    });

    it('rejects localZone not in expectedZones', () => {
      expect(() =>
        makeConfig({
          mode: 'multi-az',
          localZone: 'az-x',
          expectedZones: ['az-a', 'az-b', 'az-c'],
        }),
      ).toThrow(/localZone .* must appear in expectedZones/);
    });

    it('rejects expectedZones with fewer than 2 zones', () => {
      expect(() =>
        makeConfig({
          mode: 'multi-az',
          localZone: 'az-a',
          expectedZones: ['az-a'],
        }),
      ).toThrow(/at least 2 zones/);
    });

    it('rejects duplicate entries in expectedZones', () => {
      expect(() =>
        makeConfig({
          mode: 'multi-az',
          localZone: 'az-a',
          expectedZones: ['az-a', 'az-b', 'az-a'],
        }),
      ).toThrow(/duplicates/);
    });

    it("rejects an unrecognized mode value", () => {
      expect(() =>
        makeConfig({ mode: 'bogus' as unknown as 'multi-az' }),
      ).toThrow(/mode/);
    });
  });

  describe('multi-AZ — 2-zone acceptance', () => {
    it('accepts a 2-zone configuration without throwing', () => {
      expect(() =>
        makeConfig(
          {
            mode: 'multi-az',
            localZone: 'az-a',
            expectedZones: ['az-a', 'az-b'],
          },
          true,
        ),
      ).not.toThrow();
    });
  });

  describe('multi-AZ — minZonesForQuorum', () => {
    it('defaults to floor(N/2)+1 when not provided', () => {
      const cfg = makeConfig({
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      expect(cfg.topology?.minZonesForQuorum).toBe(2);
    });

    it('rejects values < 1', () => {
      expect(() =>
        makeConfig({
          mode: 'multi-az',
          localZone: 'az-a',
          expectedZones: ['az-a', 'az-b', 'az-c'],
          minZonesForQuorum: 0,
        }),
      ).toThrow(/minZonesForQuorum/);
    });

    it('rejects values > expectedZones.length', () => {
      expect(() =>
        makeConfig({
          mode: 'multi-az',
          localZone: 'az-a',
          expectedZones: ['az-a', 'az-b', 'az-c'],
          minZonesForQuorum: 4,
        }),
      ).toThrow(/minZonesForQuorum/);
    });

    it('honors explicit value within range', () => {
      const cfg = makeConfig({
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
        minZonesForQuorum: 3,
      });
      expect(cfg.topology?.minZonesForQuorum).toBe(3);
    });
  });

  describe('multi-AZ — allowExtraZones', () => {
    it('defaults to false', () => {
      const cfg = makeConfig({
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
      });
      expect(cfg.topology?.allowExtraZones).toBe(false);
    });

    it('accepts explicit true', () => {
      const cfg = makeConfig({
        mode: 'multi-az',
        localZone: 'az-a',
        expectedZones: ['az-a', 'az-b', 'az-c'],
        allowExtraZones: true,
      });
      expect(cfg.topology?.allowExtraZones).toBe(true);
    });
  });
});
