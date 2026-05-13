/**
 * Integration test: ResourceRouter peer-addressed helpers (v0.4.3).
 *
 * Verifies acceptance criteria #5:
 *   - `router.sendToOwner` dispatches to the right peer
 *   - `LocalResourceError` is thrown when the local node owns the resource
 *   - `router.handleOrForward` runs the local handler when local, forwards otherwise
 */

import { createCluster } from '../../../src/frontdoor/createCluster';
import { ClusterHandle } from '../../../src/frontdoor/ClusterHandle';
import { InMemoryAdapter } from '../../../src/transport/adapters/InMemoryAdapter';
import { ResourceRouter } from '../../../src/routing/ResourceRouter';
import { HashPlacement } from '../../../src/routing/PlacementStrategy';
import { EntityRegistryFactory } from '../../../src/cluster/entity/EntityRegistryFactory';
import { LocalResourceError } from '../../../src/common/errors';
import type { EntityRegistry } from '../../../src/cluster/entity/types';
import type { NodeHandle } from '../../../src/frontdoor/NodeHandle';

interface Wiring {
  handle: NodeHandle;
  registry: EntityRegistry;
  router: ResourceRouter;
}

async function wire(handle: NodeHandle): Promise<Wiring> {
  const registry = EntityRegistryFactory.create({ type: 'memory', nodeId: handle.id });
  const router = new ResourceRouter(handle.id, registry, handle.getCluster(), {
    placement: new HashPlacement(),
  });
  await registry.start();
  await router.start();
  router.setPeerMessaging(handle.peer);
  return { handle, registry, router };
}

describe('ResourceRouter peer-addressed helpers', () => {
  let cluster: ClusterHandle | null = null;

  afterEach(async () => {
    if (cluster) {
      await cluster.stop();
      cluster = null;
    }
    InMemoryAdapter.clearRegistry();
  }, 60000);

  it('sendToOwner dispatches to the resource owner', async () => {
    cluster = await createCluster({ size: 3, transport: 'in-memory', autoStart: true });
    expect(await cluster.waitForConvergence(15000)).toBe(true);

    const wirings = await Promise.all(cluster.getNodes().map((h) => wire(h)));

    // Receive-side handlers on every node
    const received: Record<string, any[]> = {};
    for (const w of wirings) {
      received[w.handle.id] = [];
      w.handle.onPeerMessage('app.entity.update', (ctx) => {
        received[w.handle.id].push({ from: ctx.from, payload: ctx.payload });
      });
    }

    // Pick a resource id and find its owner via node 0's hash ring.
    const resourceId = 'res-42';
    const ownerId = wirings[0].handle.getCluster().hashRing.getNode(resourceId);
    expect(ownerId).toBeTruthy();

    // Find a non-owner node to send from.
    const sender = wirings.find((w) => w.handle.id !== ownerId);
    expect(sender).toBeDefined();

    await sender!.router.sendToOwner(resourceId, 'app.entity.update', { resourceId, op: 'set' });
    await new Promise((r) => setTimeout(r, 50));

    expect(received[ownerId!]?.length).toBe(1);
    expect(received[ownerId!][0].from).toBe(sender!.handle.id);
    expect(received[ownerId!][0].payload).toEqual({ resourceId, op: 'set' });

    for (const w of wirings) {
      await w.router.stop();
    }
  }, 30000);

  it('sendToOwner throws LocalResourceError when this node is the owner', async () => {
    cluster = await createCluster({ size: 3, transport: 'in-memory', autoStart: true });
    expect(await cluster.waitForConvergence(15000)).toBe(true);

    const wirings = await Promise.all(cluster.getNodes().map((h) => wire(h)));

    const resourceId = 'res-99';
    const ownerId = wirings[0].handle.getCluster().hashRing.getNode(resourceId);
    const ownerWiring = wirings.find((w) => w.handle.id === ownerId)!;

    await expect(
      ownerWiring.router.sendToOwner(resourceId, 'app.x', {}),
    ).rejects.toBeInstanceOf(LocalResourceError);

    for (const w of wirings) {
      await w.router.stop();
    }
  }, 30000);

  it('handleOrForward runs the local handler iff the node owns the resource', async () => {
    cluster = await createCluster({ size: 3, transport: 'in-memory', autoStart: true });
    expect(await cluster.waitForConvergence(15000)).toBe(true);

    const wirings = await Promise.all(cluster.getNodes().map((h) => wire(h)));

    const resourceId = 'res-7';
    const ownerId = wirings[0].handle.getCluster().hashRing.getNode(resourceId);
    const ownerWiring = wirings.find((w) => w.handle.id === ownerId)!;
    const remote = wirings.find((w) => w.handle.id !== ownerId)!;

    // Owner runs its local handler.
    let localRan = false;
    const value = await ownerWiring.router.handleOrForward(
      resourceId,
      'app.fetch',
      {},
      async () => {
        localRan = true;
        return 42;
      },
    );
    expect(localRan).toBe(true);
    expect(value).toBe(42);

    // Wire a receive handler on the owner so the remote forward succeeds.
    let received = false;
    ownerWiring.handle.onPeerMessage('app.fetch', () => {
      received = true;
    });

    // Remote forwards instead of running locally.
    let remoteRan = false;
    const result = await remote.router.handleOrForward(
      resourceId,
      'app.fetch',
      { ping: 1 },
      async () => {
        remoteRan = true;
        return 99;
      },
    );
    expect(remoteRan).toBe(false);
    expect(result).toBeUndefined();

    await new Promise((r) => setTimeout(r, 50));
    expect(received).toBe(true);

    for (const w of wirings) {
      await w.router.stop();
    }
  }, 30000);
});
