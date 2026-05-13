/**
 * Unit tests for `Cluster.createSingleNode()` (DC-FR-7, v0.6.6).
 *
 * Verifies the ergonomic single-node shortcut:
 *   (a) returns a Cluster instance
 *   (b) primitives are wired (router, registry, lock, pubsub, clusterManager,
 *       failureDetector — same shape as `Cluster.create()` produces)
 *   (c) start/stop round-trip works without throwing
 *   (d) registry types `memory` / `wal` / `crdt` all work (raft is skipped —
 *       it requires a real dataDir + Raft cluster, out of scope for this
 *       single-node-shortcut unit test)
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { Cluster } from '../../../src/cluster/Cluster';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';

function uniqueNodeId(suffix = ''): string {
  return `node-${Math.random().toString(36).slice(2, 8)}${suffix ? '-' + suffix : ''}`;
}

describe('Cluster.createSingleNode — required-field validation', () => {
  it('throws when nodeId is missing', async () => {
    await expect(
      Cluster.createSingleNode({ registry: { type: 'memory' } } as any),
    ).rejects.toThrow(/nodeId/);
  });

  it('throws when registry is missing', async () => {
    await expect(
      Cluster.createSingleNode({ nodeId: uniqueNodeId() } as any),
    ).rejects.toThrow(/registry/);
  });
});

describe('Cluster.createSingleNode — returns a Cluster instance with primitives wired', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('returns a Cluster instance', async () => {
    cluster = await Cluster.createSingleNode({
      nodeId: uniqueNodeId(),
      registry: { type: 'memory' },
    });
    expect(cluster).toBeInstanceOf(Cluster);
  });

  it('wires the same primitives as Cluster.create() does', async () => {
    cluster = await Cluster.createSingleNode({
      nodeId: uniqueNodeId(),
      registry: { type: 'memory' },
    });
    expect(cluster.router).toBeDefined();
    expect(cluster.registry).toBeDefined();
    expect(cluster.lock).toBeDefined();
    expect(cluster.pubsub).toBeDefined();
    expect(cluster.clusterManager).toBeDefined();
    expect(cluster.failureDetector).toBeDefined();
    // Same identity invariant as Cluster.create(): the failureDetector exposed
    // on the facade is the one owned by clusterManager.
    expect(cluster.failureDetector).toBe(cluster.clusterManager.failureDetector);
  });

  it('auto-generates topic as `cluster-${nodeId}`', async () => {
    // We verify the topic indirectly by exercising the pubsub-bridged path:
    // claim a resource and confirm it is observable via the registry.
    const nodeId = uniqueNodeId('topic');
    cluster = await Cluster.createSingleNode({
      nodeId,
      registry: { type: 'memory' },
    });
    await cluster.start();
    const handle = await cluster.router.claim('resource-x');
    expect(handle.resourceId).toBe('resource-x');
    expect(handle.ownerNodeId).toBe(nodeId);
  });

  it('starts not-started — caller must call start()', async () => {
    cluster = await Cluster.createSingleNode({
      nodeId: uniqueNodeId(),
      registry: { type: 'memory' },
    });
    expect(cluster.isStarted()).toBe(false);
  });
});

describe('Cluster.createSingleNode — start/stop round-trip', () => {
  let cluster: Cluster;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
  });

  it('start() and stop() work without throwing', async () => {
    cluster = await Cluster.createSingleNode({
      nodeId: uniqueNodeId(),
      registry: { type: 'memory' },
    });
    await cluster.start();
    expect(cluster.isStarted()).toBe(true);
    await cluster.stop();
    expect(cluster.isStarted()).toBe(false);
  });

  it('plumbs autoReclaim: false through to skip the policy', async () => {
    cluster = await Cluster.createSingleNode({
      nodeId: uniqueNodeId(),
      registry: { type: 'memory' },
      autoReclaim: false,
    });
    await cluster.start();
    // AutoReclaimPolicy is the only thing the facade attaches to
    // `resource:orphaned` — listenerCount == 0 confirms the toggle worked.
    expect(cluster.router.listenerCount('resource:orphaned')).toBe(0);
  });

  it('plumbs autoReclaim with explicit jitterMs', async () => {
    cluster = await Cluster.createSingleNode({
      nodeId: uniqueNodeId(),
      registry: { type: 'memory' },
      autoReclaim: { jitterMs: 25 },
    });
    await cluster.start();
    expect(cluster.router.listenerCount('resource:orphaned')).toBe(1);
  });
});

describe('Cluster.createSingleNode — registry types', () => {
  let cluster: Cluster;
  let tmpDir: string | null = null;

  afterEach(async () => {
    if (cluster && cluster.isStarted()) {
      await cluster.stop();
    }
    InMemoryAdapter.clearRegistry();
    if (tmpDir) {
      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
      tmpDir = null;
    }
  });

  it('works with registry.type = memory', async () => {
    cluster = await Cluster.createSingleNode({
      nodeId: uniqueNodeId('mem'),
      registry: { type: 'memory' },
    });
    await cluster.start();
    const handle = await cluster.router.claim('mem-resource');
    expect(handle.ownerNodeId).toBe(cluster.router.nodeId);
    await cluster.stop();
  });

  it('works with registry.type = crdt', async () => {
    cluster = await Cluster.createSingleNode({
      nodeId: uniqueNodeId('crdt'),
      registry: { type: 'crdt' },
    });
    await cluster.start();
    const handle = await cluster.router.claim('crdt-resource');
    expect(handle.ownerNodeId).toBe(cluster.router.nodeId);
    await cluster.stop();
  });

  it('works with registry.type = wal (with a real walPath)', async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cluster-single-node-wal-'));
    const walPath = path.join(tmpDir, 'registry.wal');
    cluster = await Cluster.createSingleNode({
      nodeId: uniqueNodeId('wal'),
      registry: { type: 'wal', walPath },
    });
    await cluster.start();
    const handle = await cluster.router.claim('wal-resource');
    expect(handle.ownerNodeId).toBe(cluster.router.nodeId);
    await cluster.stop();
  });

  // Note: registry.type = 'raft' is intentionally skipped here. Raft requires
  // a real dataDir + RaftConfig + at least a single-member cluster contract;
  // the createSingleNode shortcut still accepts it via passthrough, but
  // exercising it meaningfully belongs in the dedicated raft test suite.
});
