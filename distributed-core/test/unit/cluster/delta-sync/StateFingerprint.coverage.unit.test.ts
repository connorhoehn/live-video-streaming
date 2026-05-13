/**
 * Coverage-gap tests for StateFingerprint.ts.
 * Existing tests cover generateServiceFingerprint and compareFingerprints.
 * This file covers:
 *   - generateFingerprint() (ClusterState variant, lines 63-75)
 *   - verifyFingerprint() (lines 156-157)
 *   - includeTimestamps config in hashService() (line 182)
 *   - updateConfig() / getConfig() (lines 290-297)
 *   - FingerprintUtils.calculateSize / serialize / deserialize / createSummary
 *     (lines 320-369)
 */

import {
  StateFingerprintGenerator,
  FingerprintUtils,
  StateFingerprint,
  FingerprintConfig,
} from '../../../../src/cluster/delta-sync/StateFingerprint';
import type { LogicalService, ClusterState } from '../../../../src/cluster/introspection/ClusterIntrospection';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeService(id: string, nodeId = 'node-1'): LogicalService {
  return {
    id,
    type: 'api',
    nodeId,
    metadata: { name: `Service ${id}` },
    stats: { requests: 10 },
    lastUpdated: 1000,
    vectorClock: { [nodeId]: 1 },
    version: 1,
    checksum: `ck-${id}`,
  };
}

function makeClusterState(serviceIds: string[]): ClusterState {
  return {
    logicalServices: serviceIds.map((id) => makeService(id)),
    lastUpdated: Date.now(),
    health: {} as any,
    topology: {} as any,
    metadata: {} as any,
    performance: {} as any,
  };
}

function makeFingerprint(gen: StateFingerprintGenerator, services: LogicalService[]): StateFingerprint {
  return gen.generateServiceFingerprint(services, 'node-1');
}

// ---------------------------------------------------------------------------
// generateFingerprint (ClusterState variant)
// ---------------------------------------------------------------------------

describe('StateFingerprintGenerator — generateFingerprint(ClusterState)', () => {
  it('returns a fingerprint with rootHash and serviceHashes', () => {
    const gen = new StateFingerprintGenerator();
    const state = makeClusterState(['svc-a', 'svc-b']);
    const fp = gen.generateFingerprint(state, 'node-1');

    expect(fp.rootHash).toBeDefined();
    expect(typeof fp.rootHash).toBe('string');
    expect(fp.rootHash.length).toBeGreaterThan(0);
    expect(fp.serviceHashes.size).toBe(2);
    expect(fp.nodeId).toBe('node-1');
  });

  it('returns version=1 and correct serviceCount', () => {
    const gen = new StateFingerprintGenerator();
    const state = makeClusterState(['a', 'b', 'c']);
    const fp = gen.generateFingerprint(state, 'node-x');
    expect(fp.version).toBe(1);
    expect(fp.serviceCount).toBe(3);
  });

  it('is deterministic for the same input', () => {
    const gen = new StateFingerprintGenerator();
    const state = makeClusterState(['x', 'y']);
    const fp1 = gen.generateFingerprint(state, 'n1');
    const fp2 = gen.generateFingerprint(state, 'n1');
    expect(fp1.rootHash).toBe(fp2.rootHash);
  });

  it('produces a different hash when services differ', () => {
    const gen = new StateFingerprintGenerator();
    const fp1 = gen.generateFingerprint(makeClusterState(['a']), 'n1');
    const fp2 = gen.generateFingerprint(makeClusterState(['b']), 'n1');
    expect(fp1.rootHash).not.toBe(fp2.rootHash);
  });

  it('returns an empty-service fingerprint without error', () => {
    const gen = new StateFingerprintGenerator();
    const state = makeClusterState([]);
    const fp = gen.generateFingerprint(state, 'node-1');
    expect(fp.serviceCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// verifyFingerprint
// ---------------------------------------------------------------------------

describe('StateFingerprintGenerator — verifyFingerprint()', () => {
  it('returns true when fingerprint matches the services', () => {
    const gen = new StateFingerprintGenerator();
    const services = [makeService('svc-1'), makeService('svc-2')];
    const fp = gen.generateServiceFingerprint(services, 'node-1');
    expect(gen.verifyFingerprint(fp, services)).toBe(true);
  });

  it('returns false when services have changed since the fingerprint was taken', () => {
    const gen = new StateFingerprintGenerator();
    const services = [makeService('svc-1'), makeService('svc-2')];
    const fp = gen.generateServiceFingerprint(services, 'node-1');

    // Change one service
    const changedServices = [makeService('svc-1'), makeService('svc-3')];
    expect(gen.verifyFingerprint(fp, changedServices)).toBe(false);
  });

  it('returns false for empty services when fingerprint covers non-empty', () => {
    const gen = new StateFingerprintGenerator();
    const services = [makeService('svc-1')];
    const fp = gen.generateServiceFingerprint(services, 'node-1');
    expect(gen.verifyFingerprint(fp, [])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// includeTimestamps config path in hashService
// ---------------------------------------------------------------------------

describe('StateFingerprintGenerator — includeTimestamps config', () => {
  it('produces timestamp-sensitive hash when includeTimestamps=true', () => {
    const gen = new StateFingerprintGenerator({ includeTimestamps: true });
    const s1 = { ...makeService('t'), lastUpdated: 1000 };
    const s2 = { ...makeService('t'), lastUpdated: 2000 }; // different timestamp

    const fp1 = gen.generateServiceFingerprint([s1], 'node-1');
    const fp2 = gen.generateServiceFingerprint([s2], 'node-1');

    // With timestamps included, hashes must differ
    expect(fp1.rootHash).not.toBe(fp2.rootHash);
  });

  it('ignores timestamps when includeTimestamps=false (default)', () => {
    const gen = new StateFingerprintGenerator({ includeTimestamps: false });
    const s1 = { ...makeService('t'), lastUpdated: 1000 };
    const s2 = { ...makeService('t'), lastUpdated: 2000 };

    const fp1 = gen.generateServiceFingerprint([s1], 'node-1');
    const fp2 = gen.generateServiceFingerprint([s2], 'node-1');

    expect(fp1.rootHash).toBe(fp2.rootHash);
  });
});

// ---------------------------------------------------------------------------
// updateConfig / getConfig
// ---------------------------------------------------------------------------

describe('StateFingerprintGenerator — updateConfig / getConfig', () => {
  it('getConfig returns a copy of current config', () => {
    const gen = new StateFingerprintGenerator({ chunkSize: 50 });
    const cfg = gen.getConfig();
    expect(cfg.chunkSize).toBe(50);
    // Returned copy — mutations should not affect the internal state
    cfg.chunkSize = 999;
    expect(gen.getConfig().chunkSize).toBe(50);
  });

  it('updateConfig merges partial config', () => {
    const gen = new StateFingerprintGenerator({ chunkSize: 100, includeStats: true });
    gen.updateConfig({ chunkSize: 25 });
    const cfg = gen.getConfig();
    expect(cfg.chunkSize).toBe(25);
    expect(cfg.includeStats).toBe(true); // unchanged
  });

  it('updated config affects subsequent fingerprints', () => {
    const gen = new StateFingerprintGenerator({ includeMetadata: true });
    const services = [makeService('m')];

    const fp1 = gen.generateServiceFingerprint(services, 'n');
    gen.updateConfig({ includeMetadata: false });
    const fp2 = gen.generateServiceFingerprint(services, 'n');

    // Without metadata the hash changes
    expect(fp1.rootHash).not.toBe(fp2.rootHash);
  });
});

// ---------------------------------------------------------------------------
// FingerprintUtils
// ---------------------------------------------------------------------------

describe('FingerprintUtils', () => {
  function sampleFingerprint(): StateFingerprint {
    const gen = new StateFingerprintGenerator();
    return gen.generateServiceFingerprint([makeService('s1'), makeService('s2')], 'node-1');
  }

  it('calculateSize returns a positive integer', () => {
    const fp = sampleFingerprint();
    const size = FingerprintUtils.calculateSize(fp);
    expect(typeof size).toBe('number');
    expect(size).toBeGreaterThan(0);
  });

  it('calculateSize accounts for service hashes', () => {
    const gen = new StateFingerprintGenerator();
    const fp0 = gen.generateServiceFingerprint([], 'n');
    const fp2 = gen.generateServiceFingerprint([makeService('a'), makeService('b')], 'n');
    expect(FingerprintUtils.calculateSize(fp2)).toBeGreaterThan(
      FingerprintUtils.calculateSize(fp0),
    );
  });

  it('serialize produces a Buffer', () => {
    const fp = sampleFingerprint();
    const buf = FingerprintUtils.serialize(fp);
    expect(buf).toBeInstanceOf(Buffer);
    expect(buf.length).toBeGreaterThan(0);
  });

  it('deserialize round-trips with serialize', () => {
    const fp = sampleFingerprint();
    const buf = FingerprintUtils.serialize(fp);
    const restored = FingerprintUtils.deserialize(buf);

    expect(restored.rootHash).toBe(fp.rootHash);
    expect(restored.nodeId).toBe(fp.nodeId);
    expect(restored.serviceCount).toBe(fp.serviceCount);
    expect(restored.version).toBe(fp.version);
    // serviceHashes restored as Map
    expect(restored.serviceHashes).toBeInstanceOf(Map);
    expect(restored.serviceHashes.size).toBe(fp.serviceHashes.size);
  });

  it('createSummary returns a non-empty string', () => {
    const fp = sampleFingerprint();
    const summary = FingerprintUtils.createSummary(fp);
    expect(typeof summary).toBe('string');
    expect(summary.length).toBeGreaterThan(0);
    expect(summary).toContain('services');
    expect(summary).toContain('bytes');
  });
});
