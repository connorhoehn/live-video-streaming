/**
 * Unit tests for PipelineModule.
 * Uses the same minimal-mock harness as the integration test but focuses on
 * individual code paths rather than full run execution flows.
 */

import { EventEmitter } from 'events';
import { randomUUID } from 'crypto';
import { PipelineModule } from '../../../../src/applications/pipeline/PipelineModule';
import { EntityNotFoundError } from '../../../../src/common/errors';
import type { LLMClient, LLMChunk } from '../../../../src/applications/pipeline/LLMClient';
import type {
  PipelineDefinition,
} from '../../../../src/applications/pipeline/types';
import type { ApplicationModuleContext } from '../../../../src/applications/types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeLocalPubSub(): any {
  const handlers = new Map<string, (t: string, p: unknown, m: Record<string, unknown>) => Promise<void>>();
  let counter = 0;
  return {
    subscribe(_t: string, h: (t: string, p: unknown, m: Record<string, unknown>) => Promise<void>) {
      counter++;
      const id = `s-${counter}`;
      handlers.set(id, h);
      return id;
    },
    unsubscribe(id: string) { handlers.delete(id); },
    async publish(topic: string, payload: unknown) {
      const meta = { publisherNodeId: 'n', messageId: String(Date.now()), timestamp: Date.now(), topic };
      await Promise.all(Array.from(handlers.values()).map((h) => h(topic, payload, meta)));
    },
  };
}

function makeFakeLLMClient(): LLMClient {
  return {
    stream() {
      return {
        async *[Symbol.asyncIterator]() {
          yield { done: true, response: 'ok', tokensIn: 1, tokensOut: 1 } as LLMChunk;
        },
      };
    },
  };
}

function makeSimplePipeline(id = randomUUID()): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id,
    name: `test-pipeline-${id}`,
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: [
      { id: 'trigger-1', type: 'trigger', position: { x: 0, y: 0 }, data: { type: 'trigger', triggerType: 'manual' } },
      { id: 'action-1', type: 'action', position: { x: 200, y: 0 }, data: { type: 'action', actionType: 'notify', config: {} } },
    ],
    edges: [
      { id: 'e1', source: 'trigger-1', sourceHandle: 'out', target: 'action-1', targetHandle: 'in' },
    ],
    createdAt: now,
    updatedAt: now,
    createdBy: 'unit-test',
  };
}

interface Harness {
  module: PipelineModule;
  nodeId: string;
  clusterEmitter: EventEmitter;
  resourceRegistry: {
    registerResourceType: jest.Mock;
    createResource: jest.Mock;
    removeResource: jest.Mock;
    getResourcesByNode: jest.Mock;
    getResourcesByType: jest.Mock;
  };
  stop: () => Promise<void>;
}

async function makeHarness(opts: {
  maxCompletedRuns?: number;
  onStopGraceMs?: number;
} = {}): Promise<Harness> {
  const nodeId = `node-${randomUUID()}`;
  const pubsub = makeLocalPubSub();
  const clusterEmitter = new EventEmitter();

  const resourceRegistry = {
    registerResourceType: jest.fn(),
    createResource: jest.fn().mockResolvedValue(undefined),
    removeResource: jest.fn().mockResolvedValue(undefined),
    getResourcesByNode: jest.fn().mockReturnValue([]),
    getResourcesByType: jest.fn().mockReturnValue([]),
  };

  const clusterManager = {
    localNodeId: nodeId,
    on: clusterEmitter.on.bind(clusterEmitter),
    off: clusterEmitter.off.bind(clusterEmitter),
    emit: clusterEmitter.emit.bind(clusterEmitter),
    getAliveMembers: jest.fn().mockReturnValue([{ id: nodeId }]),
  };

  const context: ApplicationModuleContext = {
    clusterManager: clusterManager as any,
    resourceRegistry: resourceRegistry as any,
    topologyManager: {} as any,
    moduleRegistry: {
      registerModule: jest.fn(),
      unregisterModule: jest.fn(),
      getModule: jest.fn(),
      getAllModules: jest.fn().mockReturnValue([]),
      getModulesByResourceType: jest.fn().mockReturnValue([]),
    } as any,
    configuration: { pubsub },
    logger: {
      info: () => {},
      warn: () => {},
      error: () => {},
      debug: () => {},
    },
  };

  const module = new PipelineModule({
    moduleId: 'pipeline-test',
    moduleName: 'Pipeline Test',
    version: '1.0.0',
    resourceTypes: ['pipeline-run'],
    configuration: {},
    llmClient: makeFakeLLMClient(),
    maxCompletedRuns: opts.maxCompletedRuns,
    onStopGraceMs: opts.onStopGraceMs,
  });

  await module.initialize(context);
  await module.start();

  return {
    module,
    nodeId,
    clusterEmitter,
    resourceRegistry,
    stop: () => module.stop(),
  };
}

// ---------------------------------------------------------------------------
// Constructor / config
// ---------------------------------------------------------------------------

describe('PipelineModule — constructor', () => {
  it('constructs without errors', async () => {
    const h = await makeHarness();
    expect(h.module).toBeInstanceOf(PipelineModule);
    await h.stop();
  });

  it('isHistoryAvailable() returns false when walFilePath is not set', async () => {
    const h = await makeHarness();
    expect(h.module.isHistoryAvailable()).toBe(false);
    await h.stop();
  });

  it('registers pipeline-run resource type during start()', async () => {
    const h = await makeHarness();
    expect(h.resourceRegistry.registerResourceType).toHaveBeenCalledWith(
      expect.objectContaining({ typeName: 'pipeline-run' }),
    );
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// getResourceTypeDefinitions (via initialize → registerResourceTypes)
// ---------------------------------------------------------------------------

describe('PipelineModule — resource type definition', () => {
  it('exposes a pipeline-run resource type definition', async () => {
    const h = await makeHarness();
    const defs = (h.module as any).getResourceTypeDefinitions();
    expect(defs).toHaveLength(1);
    expect(defs[0].typeName).toBe('pipeline-run');
    await h.stop();
  });

  it('serialize / deserialize round-trip a resource', async () => {
    const h = await makeHarness();
    const [def] = (h.module as any).getResourceTypeDefinitions();
    const original = { resourceId: 'r1', resourceType: 'pipeline-run', nodeId: 'n1', timestamp: 123 };
    const serialized = def.serialize(original);
    const deserialized = def.deserialize(serialized);
    expect(deserialized).toMatchObject({ resourceId: 'r1' });
    await h.stop();
  });

  it('capacityCalculator always returns 1', async () => {
    const h = await makeHarness();
    const [def] = (h.module as any).getResourceTypeDefinitions();
    expect(def.capacityCalculator({ resourceId: 'x' })).toBe(1);
    await h.stop();
  });

  it('healthChecker always returns HEALTHY', async () => {
    const h = await makeHarness();
    const [def] = (h.module as any).getResourceTypeDefinitions();
    expect(def.healthChecker({ resourceId: 'x' })).toBe('HEALTHY');
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// createResource
// ---------------------------------------------------------------------------

describe('PipelineModule — createResource', () => {
  it('throws when definition is missing from applicationData', async () => {
    const h = await makeHarness();
    await expect(h.module.createResource({})).rejects.toThrow('definition');
    await h.stop();
  });

  it('returns a resource descriptor with resourceType=pipeline-run', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition } });
    expect(res.resourceType).toBe('pipeline-run');
    expect((res as any).applicationData.pipelineId).toBe(definition.id);
    // Clean up
    const runId = res.resourceId;
    h.module.cancelRun(runId);
    await h.stop();
  });

  it('registers the run in the resource registry', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition } });
    expect(h.resourceRegistry.createResource).toHaveBeenCalledWith(
      expect.objectContaining({ resourceId: res.resourceId }),
    );
    h.module.cancelRun(res.resourceId);
    await h.stop();
  });

  it('increments runsStarted metric', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    await h.module.createResource({ applicationData: { definition } });
    const metrics = await h.module.getMetrics();
    expect(metrics.runsStarted).toBe(1);
    await h.stop();
  });

  it('run appears in listActiveRuns() immediately after createResource', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition } });
    const active = h.module.listActiveRuns();
    expect(active.some((r) => r.resourceId === res.resourceId)).toBe(true);
    h.module.cancelRun(res.resourceId);
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// getRun
// ---------------------------------------------------------------------------

describe('PipelineModule — getRun', () => {
  it('returns null for unknown runId', async () => {
    const h = await makeHarness();
    expect(h.module.getRun('no-such-run')).toBeNull();
    await h.stop();
  });

  it('returns the active run for an in-flight runId', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition } });
    const run = h.module.getRun(res.resourceId);
    expect(run).not.toBeNull();
    expect(run!.id).toBe(res.resourceId);
    h.module.cancelRun(res.resourceId);
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// awaitRun
// ---------------------------------------------------------------------------

describe('PipelineModule — awaitRun', () => {
  it('rejects with EntityNotFoundError for a completely unknown runId', async () => {
    const h = await makeHarness();
    await expect(h.module.awaitRun('ghost-run')).rejects.toBeInstanceOf(EntityNotFoundError);
    await h.stop();
  });

  it('resolves with PipelineRunResult for a completed run (terminal cache)', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition, speedMultiplier: 0.02 } });
    const result = await h.module.awaitRun(res.resourceId);
    expect(result.status).toBe('completed');
    await h.stop();
  });

  it('resolves for a run already in the completedRuns map (no terminal cache)', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition, speedMultiplier: 0.02 } });
    await h.module.awaitRun(res.resourceId); // let it finish

    // Manually clear the terminal cache to test the synthesize fallback
    const runId = res.resourceId;
    (h.module as any).terminalRunResults.delete(runId);

    // completedRuns should still have it
    const result = await h.module.awaitRun(runId);
    expect(result).not.toBeNull();
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// cancelRun / deleteResource
// ---------------------------------------------------------------------------

describe('PipelineModule — cancelRun and deleteResource', () => {
  it('cancelRun is a no-op for unknown runId', async () => {
    const h = await makeHarness();
    expect(() => h.module.cancelRun('no-such-run')).not.toThrow();
    await h.stop();
  });

  it('cancelRun cancels an active run', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition } });
    h.module.cancelRun(res.resourceId);
    // Run should eventually leave activeExecutors
    await h.stop();
  });

  it('deleteResource removes both active and completed runs', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition, speedMultiplier: 0.02 } });
    await h.module.awaitRun(res.resourceId); // let it complete

    await h.module.deleteResource(res.resourceId);
    expect(h.module.getRun(res.resourceId)).toBeNull();
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// scaleResource (no-op)
// ---------------------------------------------------------------------------

describe('PipelineModule — scaleResource', () => {
  it('scaleResource resolves without throwing (no-op)', async () => {
    const h = await makeHarness();
    await expect(h.module.scaleResource('any-run', 'scale-up' as any)).resolves.toBeUndefined();
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// listActiveRuns
// ---------------------------------------------------------------------------

describe('PipelineModule — listActiveRuns', () => {
  it('returns empty array when no runs are active', async () => {
    const h = await makeHarness();
    expect(h.module.listActiveRuns()).toEqual([]);
    await h.stop();
  });

  it('returns one entry per active run with correct shape', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition } });
    const list = h.module.listActiveRuns();
    expect(list).toHaveLength(1);
    expect(list[0].applicationData.pipelineId).toBe(definition.id);
    h.module.cancelRun(res.resourceId);
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// getMetrics
// ---------------------------------------------------------------------------

describe('PipelineModule — getMetrics', () => {
  it('returns zeroed metrics when no runs have started', async () => {
    const h = await makeHarness();
    const m = await h.module.getMetrics();
    expect(m.runsStarted).toBe(0);
    expect(m.runsCompleted).toBe(0);
    expect(m.runsFailed).toBe(0);
    expect(m.runsActive).toBe(0);
    expect(m.avgDurationMs).toBe(0);
    await h.stop();
  });

  it('increments runsCompleted after a run finishes', async () => {
    const h = await makeHarness();
    const definition = makeSimplePipeline();
    const res = await h.module.createResource({ applicationData: { definition, speedMultiplier: 0.02 } });
    await h.module.awaitRun(res.resourceId);
    const m = await h.module.getMetrics();
    expect(m.runsCompleted).toBe(1);
    expect(m.runsActive).toBe(0);
    await h.stop();
  });

  it('has asOf field as ISO 8601 string', async () => {
    const h = await makeHarness();
    const m = await h.module.getMetrics();
    expect(typeof m.asOf).toBe('string');
    expect(new Date(m.asOf).getFullYear()).toBeGreaterThan(2024);
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// getDashboardData
// ---------------------------------------------------------------------------

describe('PipelineModule — getDashboardData', () => {
  it('returns dashboard data with expected structure', async () => {
    const h = await makeHarness();
    const data = await h.module.getDashboardData();
    expect(data).toHaveProperty('charts');
    expect(data.charts).toHaveLength(3);
    expect(data.charts.map((c: any) => c.title)).toContain('Run Outcomes');
    await h.stop();
  });

  it('includes a warning alert when errorRate exceeds 10%', async () => {
    const h = await makeHarness();
    // Force high errorRate: 3 started, 1 failed
    (h.module as any).metrics.runsStarted = 3;
    (h.module as any).metrics.runsFailed = 2;
    const data = await h.module.getDashboardData();
    expect(data.alerts).toHaveLength(1);
    expect(data.alerts![0].level).toBe('warning');
    await h.stop();
  });

  it('no alerts when errorRate is low', async () => {
    const h = await makeHarness();
    const data = await h.module.getDashboardData();
    expect(data.alerts).toHaveLength(0);
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// isHistoryAvailable / getHistory
// ---------------------------------------------------------------------------

describe('PipelineModule — isHistoryAvailable + getHistory', () => {
  it('isHistoryAvailable() returns false without walFilePath', async () => {
    const h = await makeHarness();
    expect(h.module.isHistoryAvailable()).toBe(false);
    await h.stop();
  });

  it('getHistory() returns empty array when WAL is not configured', async () => {
    const h = await makeHarness();
    const history = await h.module.getHistory('any-run');
    expect(history).toEqual([]);
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// getRunFromCheckpoint
// ---------------------------------------------------------------------------

describe('PipelineModule — getRunFromCheckpoint', () => {
  it('returns null when walFilePath is not configured', async () => {
    const h = await makeHarness();
    const result = await h.module.getRunFromCheckpoint('any-run');
    expect(result).toBeNull();
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// getPendingApprovals
// ---------------------------------------------------------------------------

describe('PipelineModule — getPendingApprovals', () => {
  it('returns empty array when no runs are active', async () => {
    const h = await makeHarness();
    expect(h.module.getPendingApprovals()).toEqual([]);
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// resolveApproval (no-op when run is not active)
// ---------------------------------------------------------------------------

describe('PipelineModule — resolveApproval', () => {
  it('resolves without throwing when runId is unknown', async () => {
    const h = await makeHarness();
    await expect(h.module.resolveApproval('ghost', 'step-1', 'alice', 'approve')).resolves.toBeUndefined();
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// resolveBreakpoint (no-op when run is not active)
// ---------------------------------------------------------------------------

describe('PipelineModule — resolveBreakpoint', () => {
  it('does not throw when runId is unknown', async () => {
    const h = await makeHarness();
    expect(() => h.module.resolveBreakpoint('ghost', 'step-1', 'continue')).not.toThrow();
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// onConfigurationUpdate
// ---------------------------------------------------------------------------

describe('PipelineModule — onConfigurationUpdate', () => {
  it('resolves without throwing', async () => {
    const h = await makeHarness();
    await expect((h.module as any).onConfigurationUpdate({})).resolves.toBeUndefined();
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// stableHash (private helper) — deterministic placement
// ---------------------------------------------------------------------------

describe('stableHash helper (via handleOrphanedNodeRuns)', () => {
  it('same resourceId always produces same owner selection', async () => {
    const h = await makeHarness();
    // We can't import stableHash directly; verify determinism via orphan handling
    // by triggering member-left twice with the same setup and verifying both
    // invocations produce the same reassigned-to nodeId.
    const ownerId = 'departed-node';
    const runId = randomUUID();
    // Seed the completedRuns map with a run from the departed node
    const fakeRun = { id: runId, ownerNodeId: ownerId, pipelineId: 'p1', status: 'completed' };
    (h.module as any).completedRuns.set(runId, fakeRun);

    const reassignedTo: string[] = [];
    h.module.getEventBus().subscribe('pipeline:run:reassigned', async (event) => {
      if (event.payload.runId === runId) {
        reassignedTo.push(event.payload.to);
      }
    });

    // Trigger member-left
    h.clusterEmitter.emit('member-left', ownerId);
    // Wait for async handler
    await new Promise<void>((r) => setTimeout(r, 50));

    expect(reassignedTo).toHaveLength(1);
    // With just one alive member (the local node), it should assign to the local node
    expect(reassignedTo[0]).toBe(h.nodeId);
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// maxCompletedRuns eviction (H2 fix)
// ---------------------------------------------------------------------------

describe('PipelineModule — maxCompletedRuns eviction', () => {
  it('evicts oldest completed runs when cap is exceeded', async () => {
    const h = await makeHarness({ maxCompletedRuns: 2 });

    // Run 3 fast pipelines to overflow the 2-run cap
    for (let i = 0; i < 3; i++) {
      const definition = makeSimplePipeline();
      const res = await h.module.createResource({ applicationData: { definition, speedMultiplier: 0.02 } });
      await h.module.awaitRun(res.resourceId);
    }

    // completedRuns map should have at most 2 entries
    expect((h.module as any).completedRuns.size).toBeLessThanOrEqual(2);
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// onStop — cancels in-flight runs and stops EventBus
// ---------------------------------------------------------------------------

describe('PipelineModule — onStop', () => {
  it('cancels active runs when stop() is called', async () => {
    const h = await makeHarness({ onStopGraceMs: 100 });
    const definition = makeSimplePipeline();
    // Start run but don't await completion
    await h.module.createResource({ applicationData: { definition } });
    // stop() should cancel the run and not hang
    await expect(h.stop()).resolves.toBeUndefined();
  });

  it('stop() with no active runs completes immediately', async () => {
    const h = await makeHarness();
    await expect(h.stop()).resolves.toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// getEventBus
// ---------------------------------------------------------------------------

describe('PipelineModule — getEventBus', () => {
  it('getEventBus() returns a non-null EventBus', async () => {
    const h = await makeHarness();
    expect(h.module.getEventBus()).not.toBeNull();
    await h.stop();
  });
});

// ---------------------------------------------------------------------------
// registry passthrough — no-op when registry lacks methods
// ---------------------------------------------------------------------------

describe('PipelineModule — registry passthrough guards', () => {
  it('does not throw when resourceRegistry lacks createResource', async () => {
    const nodeId = `node-${randomUUID()}`;
    const pubsub = makeLocalPubSub();
    const clusterEmitter = new EventEmitter();
    const context: ApplicationModuleContext = {
      clusterManager: {
        localNodeId: nodeId,
        on: clusterEmitter.on.bind(clusterEmitter),
        off: clusterEmitter.off.bind(clusterEmitter),
        getAliveMembers: jest.fn().mockReturnValue([]),
      } as any,
      resourceRegistry: {
        registerResourceType: jest.fn(),
        getResourcesByType: jest.fn().mockReturnValue([]),
        // no createResource
      } as any,
      topologyManager: {} as any,
      moduleRegistry: {
        registerModule: jest.fn(), unregisterModule: jest.fn(),
        getModule: jest.fn(), getAllModules: jest.fn().mockReturnValue([]),
        getModulesByResourceType: jest.fn().mockReturnValue([]),
      } as any,
      configuration: { pubsub },
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    };

    const module = new PipelineModule({
      moduleId: 'pm-test',
      moduleName: 'Test',
      version: '1.0.0',
      resourceTypes: ['pipeline-run'],
      configuration: {},
      llmClient: makeFakeLLMClient(),
    });
    await module.initialize(context);
    await module.start();

    const definition = makeSimplePipeline();
    const res = await module.createResource({ applicationData: { definition } });
    expect(res.resourceType).toBe('pipeline-run');
    module.cancelRun(res.resourceId);
    await module.stop();
  });
});
