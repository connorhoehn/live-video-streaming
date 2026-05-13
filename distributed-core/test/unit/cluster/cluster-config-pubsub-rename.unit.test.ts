/**
 * Verifies the v0.4.0 removal of `ClusterConfig.transport` (deprecated v0.3.4).
 *
 *   - The new `pubsub` field works without warning.
 *   - The deprecated `transport` field is gone from the type system; passing
 *     it produces a TS error and is a runtime no-op (it is not consulted).
 *   - When `pubsub` is missing, `Cluster.create()` throws — the legacy
 *     `transport` fallback path was removed.
 *
 * Originally exercised the v0.3.4 dual-acceptance bridge; rewritten in v0.4.0
 * after the alias was dropped per `docs/specs/v0.4-api-cleanup.md` §2.
 */

import { Cluster, ClusterConfig, Logger } from '../../../src/cluster/Cluster';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';

interface CapturedWarn {
  obj: unknown;
  msg?: string;
}

function captureLogger(): { logger: Logger; warns: CapturedWarn[]; infos: CapturedWarn[] } {
  const warns: CapturedWarn[] = [];
  const infos: CapturedWarn[] = [];
  const logger: Logger = {
    debug: () => {},
    info: (obj: unknown, msg?: string) => {
      infos.push({ obj, msg });
    },
    warn: (obj: unknown, msg?: string) => {
      warns.push({ obj, msg });
    },
    error: () => {},
  };
  return { logger, warns, infos };
}

function baseConfig(overrides: Partial<ClusterConfig> = {}): ClusterConfig {
  return {
    nodeId: `pubsub-rename-${Math.random().toString(36).slice(2, 8)}`,
    topic: 'pubsub-rename.topic',
    pubsub: { type: 'memory' },
    registry: { type: 'memory' },
    ...overrides,
  };
}

describe('ClusterConfig: pubsub is the only accepted field (v0.4.0 removal)', () => {
  let cluster: Cluster | undefined;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    cluster = undefined;
    InMemoryAdapter.clearRegistry();
  });

  it('accepts the `pubsub` field and emits NO deprecation warning', async () => {
    const { logger, warns } = captureLogger();
    cluster = await Cluster.create(
      baseConfig({ pubsub: { type: 'memory' }, logger }),
    );
    expect(cluster).toBeDefined();
    expect(cluster.pubsub).toBeDefined();
    expect(cluster.clusterManager).toBeDefined();
    expect(cluster.failureDetector).toBeDefined();
    // No deprecation warning for any v0.3.4-era message.
    const deprecation = warns.find(
      (w) => typeof w.msg === 'string' && w.msg.includes('[DEPRECATED v0.3.4]'),
    );
    expect(deprecation).toBeUndefined();
  });

  it('a config with a stray `transport` field is NOT consulted (alias removed in v0.4.0)', async () => {
    const { logger, warns } = captureLogger();
    // Simulating a consumer who hasn't yet migrated their call site. The stray
    // field MUST be ignored at runtime: with no `pubsub`, Cluster.create rejects.
    // Build the object as a record first so the strict `ClusterConfig` cast at
    // the call site doesn't trip on the unknown property.
    const stray: Record<string, unknown> = {
      ...baseConfig(),
      logger,
      transport: { type: 'memory' },
    };
    delete stray.pubsub;
    await expect(Cluster.create(stray as unknown as ClusterConfig)).rejects.toThrow(/pubsub/);
    // The legacy [DEPRECATED v0.3.4] log line is also gone — there is no
    // fallback path to log from any more.
    const deprecation = warns.find(
      (w) => typeof w.msg === 'string' && w.msg.includes('[DEPRECATED v0.3.4]'),
    );
    expect(deprecation).toBeUndefined();
  });

  it('throws when `pubsub` is missing', async () => {
    const cfg = baseConfig() as ClusterConfig;
    delete (cfg as Partial<ClusterConfig>).pubsub;
    await expect(Cluster.create(cfg)).rejects.toThrow(/pubsub/);
  });

  // ── v0.4.1: additive `transport` field ──────────────────────────────────
  // The `transport` field added in v0.4.1 (RFC docs/specs/v0.4-cluster-network-
  // transport.md, Option a) configures the *cluster gossip* transport — a
  // separate fabric from `pubsub`. These tests only assert the typing /
  // wiring contract; multi-node convergence is exercised by the integration
  // suite at test/integration/cluster/cluster-{tcp,websocket}-membership.
  describe('v0.4.1: additive `transport` field', () => {
    it('omitting `transport` keeps the in-memory default (no behavior change)', async () => {
      cluster = await Cluster.create(baseConfig());
      expect(cluster).toBeDefined();
      // The facade exposes `clusterManager.transport`; default path uses
      // InMemoryAdapter so the constructor name is stable.
      expect(cluster.clusterManager.transport.constructor.name).toBe('InMemoryAdapter');
    });

    it('accepts an explicit `transport: { type: "in-memory" }` (additive, no warning)', async () => {
      const { logger, warns } = captureLogger();
      cluster = await Cluster.create(
        baseConfig({
          transport: { type: 'in-memory' },
          logger,
        }),
      );
      expect(cluster).toBeDefined();
      expect(cluster.clusterManager.transport.constructor.name).toBe('InMemoryAdapter');
      // No deprecation warning — `transport` is a brand-new field, not a
      // rename-cycle continuation.
      const deprecation = warns.find(
        (w) => typeof w.msg === 'string' && /\[DEPRECATED/.test(w.msg),
      );
      expect(deprecation).toBeUndefined();
    });

    it('forwards `transport.seedNodes` to BootstrapConfig', async () => {
      cluster = await Cluster.create(
        baseConfig({
          transport: {
            type: 'in-memory',
            seedNodes: ['some-other-node-id'],
          },
        }),
      );
      // `BootstrapConfig.getSeedNodes()` returns the list it was constructed
      // with (after string→struct normalization). The exact value here just
      // proves the seed list is no longer hard-coded to `[]`.
      const seeds = cluster.clusterManager.config.getSeedNodes();
      expect(seeds.length).toBeGreaterThan(0);
    });

    it('resolves `transport: { type: "tcp" }` to a TCPAdapter without starting it', async () => {
      // Cluster.create() does NOT call transport.start() — that happens in
      // cluster.start(). So we can safely instantiate a TCP transport on an
      // ephemeral port and immediately tear down without binding sockets.
      const built = await Cluster.create(
        baseConfig({
          transport: { type: 'tcp', address: '127.0.0.1', port: 0 },
        }),
      );
      try {
        expect(built.clusterManager.transport.constructor.name).toBe('TCPAdapter');
      } finally {
        // Never started, so there is nothing to stop. Drop the reference.
      }
    });
  });
});
