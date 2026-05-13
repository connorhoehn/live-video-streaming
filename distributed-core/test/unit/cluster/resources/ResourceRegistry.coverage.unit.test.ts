/**
 * Coverage-gap tests for ResourceRegistry (src/cluster/resources/ResourceRegistry.ts).
 * The existing test covers createResource, getResource success, registerResourceType,
 * start/stop, and basic errors. This file covers:
 *
 *   - Constructor: pre-built entityRegistry path (line 65)
 *   - Constructor: throw when neither entityRegistry nor entityRegistryType (line 75)
 *   - updateResource: not-running guard (line 142)
 *   - updateResource: resource not found (line 147)
 *   - updateResource: success path (line 160)
 *   - removeResource: not-running guard (line 168)
 *   - removeResource: onResourceDestroyed lifecycle hook (line 181)
 *   - getResourcesByType (lines 190-195)
 *   - getResourcesByNode (lines 200-204)
 *   - getLocalResources (lines 210-215)
 *   - getAllResources (lines 219-228)
 *   - getResource: returns null for non-existent (line 132)
 */

import {
  ResourceRegistry,
  ResourceRegistryConfig,
} from '../../../../src/cluster/resources/ResourceRegistry';
import {
  ResourceMetadata,
  ResourceTypeDefinition,
  ResourceState,
  ResourceHealth,
  DistributionStrategy,
} from '../../../../src/cluster/resources/types';
import type { EntityRegistry } from '../../../../src/cluster/entity/types';
import { EventEmitter } from 'events';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeTypeDefinition(typeName = 'compute', overrides: Partial<ResourceTypeDefinition> = {}): ResourceTypeDefinition {
  return {
    typeName,
    version: '1.0.0',
    defaultCapacity: { totalCapacity: 100, maxThroughput: 50, avgLatency: 10 },
    capacityCalculator: () => 50,
    healthChecker: () => ResourceHealth.HEALTHY,
    performanceMetrics: ['latency'],
    defaultDistributionStrategy: DistributionStrategy.ROUND_ROBIN,
    distributionConstraints: [],
    serialize: (r) => r,
    deserialize: (d) => d as ResourceMetadata,
    ...overrides,
  };
}

function makeResourceMetadata(id: string, type = 'compute', nodeId = 'node-1'): ResourceMetadata {
  return {
    resourceId: id,
    resourceType: type,
    nodeId,
    timestamp: Date.now(),
    capacity: { current: 10, maximum: 100, unit: 'units' },
    performance: { latency: 5, throughput: 100, errorRate: 0 },
    distribution: { shardCount: 1, replicationFactor: 1 },
    applicationData: { name: id },
    state: ResourceState.ACTIVE,
    health: ResourceHealth.HEALTHY,
  };
}

function makeRunningRegistry(nodeId = 'node-1'): { registry: ResourceRegistry; cleanup: () => Promise<void> } {
  const cfg: ResourceRegistryConfig = {
    nodeId,
    entityRegistryType: 'memory',
    entityRegistryConfig: { enableTestMode: true },
  };
  const registry = new ResourceRegistry(cfg);
  return {
    registry,
    cleanup: async () => { await registry.stop(); },
  };
}

// ---------------------------------------------------------------------------
// Constructor: pre-built entityRegistry path (line 65)
// ---------------------------------------------------------------------------

describe('ResourceRegistry constructor — pre-built entityRegistry', () => {
  it('accepts a pre-built EntityRegistry without throwing', () => {
    const mockRegistry = new EventEmitter() as unknown as EntityRegistry;
    // Stub required methods
    (mockRegistry as any).start = jest.fn().mockResolvedValue(undefined);
    (mockRegistry as any).stop = jest.fn().mockResolvedValue(undefined);
    (mockRegistry as any).proposeEntity = jest.fn();
    (mockRegistry as any).getEntity = jest.fn().mockReturnValue(null);
    (mockRegistry as any).getEntityHost = jest.fn().mockReturnValue(null);
    (mockRegistry as any).releaseEntity = jest.fn();
    (mockRegistry as any).updateEntity = jest.fn();
    (mockRegistry as any).transferEntity = jest.fn();
    (mockRegistry as any).getLocalEntities = jest.fn().mockReturnValue([]);
    (mockRegistry as any).getAllKnownEntities = jest.fn().mockReturnValue([]);
    (mockRegistry as any).getEntitiesByNode = jest.fn().mockReturnValue([]);
    (mockRegistry as any).getEntitiesByPrefix = jest.fn().mockReturnValue([]);
    (mockRegistry as any).on = jest.fn();
    (mockRegistry as any).off = jest.fn();
    (mockRegistry as any).emit = jest.fn();

    const cfg: ResourceRegistryConfig = { nodeId: 'n1', entityRegistry: mockRegistry };
    const registry = new ResourceRegistry(cfg);
    expect(registry).toBeDefined();
  });
});

// ---------------------------------------------------------------------------
// Constructor: throw when neither entityRegistry nor entityRegistryType (line 75)
// ---------------------------------------------------------------------------

describe('ResourceRegistry constructor — missing entity registry config', () => {
  it('throws when neither entityRegistry nor entityRegistryType is provided', () => {
    expect(() => new ResourceRegistry({ nodeId: 'n1' } as any)).toThrow(
      'must provide either',
    );
  });
});

// ---------------------------------------------------------------------------
// updateResource: not-running guard (line 142)
// ---------------------------------------------------------------------------

describe('ResourceRegistry.updateResource — not-running guard', () => {
  it('throws when called before start()', async () => {
    const { registry } = makeRunningRegistry();
    // Do NOT call start()
    await expect(
      registry.updateResource('r1', { applicationData: {} }),
    ).rejects.toThrow('is not started');
  });
});

// ---------------------------------------------------------------------------
// updateResource: resource not found (line 147) + success path (line 160)
// ---------------------------------------------------------------------------

describe('ResourceRegistry.updateResource — with running registry', () => {
  it('throws when resource does not exist', async () => {
    const { registry, cleanup } = makeRunningRegistry();
    await registry.start();
    try {
      await expect(
        registry.updateResource('nonexistent', {}),
      ).rejects.toThrow("not found");
    } finally {
      await cleanup();
    }
  });

  it('updates and returns the modified resource', async () => {
    const { registry, cleanup } = makeRunningRegistry();
    await registry.start();
    try {
      registry.registerResourceType(makeTypeDefinition());
      const resource = await registry.createResource(makeResourceMetadata('r-update'));
      const updated = await registry.updateResource(resource.resourceId, {
        applicationData: { name: 'updated-name' },
      });
      expect(updated.applicationData.name).toBe('updated-name');
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// removeResource: not-running guard (line 168)
// ---------------------------------------------------------------------------

describe('ResourceRegistry.removeResource — not-running guard', () => {
  it('throws when called before start()', async () => {
    const { registry } = makeRunningRegistry();
    await expect(registry.removeResource('r1')).rejects.toThrow('is not started');
  });
});

// ---------------------------------------------------------------------------
// removeResource: onResourceDestroyed lifecycle hook (line 181)
// ---------------------------------------------------------------------------

describe('ResourceRegistry.removeResource — onResourceDestroyed hook', () => {
  it('calls onResourceDestroyed when registered', async () => {
    const { registry, cleanup } = makeRunningRegistry();
    await registry.start();
    try {
      const destroyed = jest.fn().mockResolvedValue(undefined);
      registry.registerResourceType(makeTypeDefinition('hookable', { onResourceDestroyed: destroyed }));
      const r = await registry.createResource(makeResourceMetadata('r-hook', 'hookable'));
      await registry.removeResource(r.resourceId);
      expect(destroyed).toHaveBeenCalledTimes(1);
      expect(destroyed.mock.calls[0][0].resourceId).toBe(r.resourceId);
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// getResource: returns null for non-existent resource (line 132)
// ---------------------------------------------------------------------------

describe('ResourceRegistry.getResource — not found', () => {
  it('returns null when resource does not exist', async () => {
    const { registry, cleanup } = makeRunningRegistry();
    await registry.start();
    try {
      expect(registry.getResource('missing')).toBeNull();
    } finally {
      await cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// getResourcesByType, getResourcesByNode, getLocalResources, getAllResources
// ---------------------------------------------------------------------------

describe('ResourceRegistry — query methods', () => {
  let registry: ResourceRegistry;
  let cleanup: () => Promise<void>;

  beforeEach(async () => {
    ({ registry, cleanup } = makeRunningRegistry('node-query'));
    await registry.start();
    registry.registerResourceType(makeTypeDefinition('widget'));
    registry.registerResourceType(makeTypeDefinition('gadget'));
  });

  afterEach(async () => { await cleanup(); });

  it('getResourcesByType returns only resources of the requested type', async () => {
    await registry.createResource(makeResourceMetadata('w1', 'widget', 'node-query'));
    await registry.createResource(makeResourceMetadata('w2', 'widget', 'node-query'));
    await registry.createResource(makeResourceMetadata('g1', 'gadget', 'node-query'));

    const widgets = registry.getResourcesByType('widget');
    expect(widgets).toHaveLength(2);
    expect(widgets.every((r) => r.resourceType === 'widget')).toBe(true);
  });

  it('getResourcesByNode returns resources owned by the given node', async () => {
    await registry.createResource(makeResourceMetadata('r1', 'widget', 'node-query'));
    const results = registry.getResourcesByNode('node-query');
    expect(results.length).toBeGreaterThan(0);
    expect(results.every((r) => r.nodeId === 'node-query')).toBe(true);
  });

  it('getLocalResources returns resources owned by this node', async () => {
    await registry.createResource(makeResourceMetadata('local-r1', 'widget', 'node-query'));
    const local = registry.getLocalResources();
    expect(local.length).toBeGreaterThan(0);
  });

  it('getAllResources returns all registered resources', async () => {
    await registry.createResource(makeResourceMetadata('all-r1', 'widget', 'node-query'));
    await registry.createResource(makeResourceMetadata('all-r2', 'gadget', 'node-query'));
    const all = registry.getAllResources();
    expect(all.length).toBeGreaterThanOrEqual(2);
  });
});
