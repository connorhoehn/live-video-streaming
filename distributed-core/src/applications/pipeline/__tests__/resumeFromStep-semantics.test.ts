// src/applications/pipeline/__tests__/resumeFromStep-semantics.test.ts
//
// hub#2222: tests for `PipelineExecutor.resumeFromStep` and
// `PipelineModule.resumeFromStep` (restart-from-failure).
//
// Covers:
//   1. Restoring context from a checkpoint when predecessor.output isn't
//      available.
//   2. Typed `InvalidRunStateError` when called on a non-failed run.
//   3. End-to-end: pipeline that fails at step 3 → resumeFromStep('step-3')
//      → completes successfully, with the context restored from the
//      predecessor's recorded output.
//   4. Calling resumeFromStep twice increments `replayAttempts` and
//      produces the same end state.
//   5. The `pipeline:run:resumed-from-step` event fires with the right
//      payload (runId, fromNodeId, originalFailedStepId).

import { describe, test, expect } from '@jest/globals';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { PipelineExecutor } from '../PipelineExecutor';
import { PipelineModule } from '../PipelineModule';
import { FixtureLLMClient } from '../LLMClient';
import { EventBus } from '../../../messaging/EventBus';
import { InvalidRunStateError } from '../../../common/errors';
import type { ApplicationModuleContext } from '../../types';
import type { LLMClient } from '../LLMClient';
import type {
  ActionNodeData,
  PipelineDefinition,
  PipelineEdge,
  PipelineEventMap,
  PipelineNode,
  TriggerNodeData,
} from '../types';

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

const noopLLM: LLMClient = {
  stream() {
    return {
      async *[Symbol.asyncIterator]() {
        yield { done: true, response: '', tokensIn: 0, tokensOut: 0 };
      },
    };
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeLocalPubSub(): any {
  const handlers = new Map<
    string,
    (topic: string, payload: unknown, meta: Record<string, unknown>) => Promise<void>
  >();
  let subCounter = 0;
  return {
    subscribe(
      _topic: string,
      h: (topic: string, payload: unknown, meta: Record<string, unknown>) => Promise<void>,
    ) {
      subCounter++;
      const id = `sub-local-${subCounter}`;
      handlers.set(id, h);
      return id;
    },
    unsubscribe(id: string) {
      handlers.delete(id);
    },
    async publish(topic: string, payload: unknown) {
      const meta = {
        publisherNodeId: 'test-node',
        messageId: String(Date.now()),
        timestamp: Date.now(),
        topic,
      };
      await Promise.all(Array.from(handlers.values()).map((h) => h(topic, payload, meta)));
    },
  };
}

function makeEventBus(): EventBus<PipelineEventMap> {
  const pubsub = makeLocalPubSub();
  return new EventBus<PipelineEventMap>(pubsub, 'test-node', { topic: 'pipeline.test' });
}

// ---------------------------------------------------------------------------
// Pipeline fixtures
// ---------------------------------------------------------------------------

function makeNode(id: string, data: ActionNodeData | TriggerNodeData): PipelineNode {
  return { id, type: data.type, position: { x: 0, y: 0 }, data };
}

function makeEdge(id: string, source: string, target: string): PipelineEdge {
  return { id, source, sourceHandle: 'out', target, targetHandle: 'in' };
}

/**
 * Linear 4-node pipeline: trigger → step-1 → step-2 → step-3.
 * The `triggerFailureStepId` parameter, when set, makes that step fail
 * (via the `failureRateOther: 1.0` knob applied selectively isn't
 * supported, so instead we override the step's action to one we know
 * always fails).
 *
 * We use a lightweight simulation: the executor accepts a per-action-step
 * `failureRateOther` for non-LLM steps, but applies it globally. So we
 * make the failing step the only action with `actionType: 'mcp-tool'`,
 * which always throws ('mcp-tool: not yet implemented'), and the rest are
 * `notify` actions which succeed in the no-actionApiBaseUrl path.
 */
function makeLinearPipeline(failingStepId: string | null = null): PipelineDefinition {
  const trigger: TriggerNodeData = { type: 'trigger', triggerType: 'manual' };
  const okAction: ActionNodeData = { type: 'action', actionType: 'notify', config: {} };
  const failingAction: ActionNodeData = { type: 'action', actionType: 'mcp-tool', config: {} };

  const nodes: PipelineNode[] = [
    makeNode('trigger', trigger),
    makeNode('step-1', failingStepId === 'step-1' ? failingAction : okAction),
    makeNode('step-2', failingStepId === 'step-2' ? failingAction : okAction),
    makeNode('step-3', failingStepId === 'step-3' ? failingAction : okAction),
  ];

  const edges: PipelineEdge[] = [
    makeEdge('e0', 'trigger', 'step-1'),
    makeEdge('e1', 'step-1', 'step-2'),
    makeEdge('e2', 'step-2', 'step-3'),
  ];

  return {
    id: `pipe-${randomUUID()}`,
    name: 'restart-from-failure test',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes,
    edges,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    createdBy: 'test',
  };
}

// ---------------------------------------------------------------------------
// Module helper (mirrors the pattern from checkpoint-event.test.ts)
// ---------------------------------------------------------------------------

async function makeModule(): Promise<{ module: PipelineModule; stop: () => Promise<void>; clusterNodeId: string }> {
  const clusterNodeId = `node-${randomUUID()}`;
  const pubsub = makeLocalPubSub();
  const events = new EventEmitter();

  const context: ApplicationModuleContext = {
    clusterManager: {
      localNodeId: clusterNodeId,
      on: events.on.bind(events),
      off: events.off.bind(events),
      emit: events.emit.bind(events),
      getAliveMembers: () => [{ id: clusterNodeId, status: 'ALIVE' }],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    resourceRegistry: {
      registerResourceType: () => { /* noop */ },
      getResourcesByType: () => [],
      getResourcesByNode: () => [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    topologyManager: {} as any,
    moduleRegistry: {
      registerModule: async () => { /* noop */ },
      unregisterModule: async () => { /* noop */ },
      getModule: () => undefined,
      getAllModules: () => [],
      getModulesByResourceType: () => [],
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    configuration: { pubsub },
    logger: {
      info: () => { /* noop */ },
      warn: () => { /* noop */ },
      error: () => { /* noop */ },
      debug: () => { /* noop */ },
    },
  };

  const module = new PipelineModule({
    moduleId: 'pipeline',
    moduleName: 'Pipeline',
    version: '1.0.0',
    resourceTypes: ['pipeline-run'],
    configuration: {},
    llmClient: new FixtureLLMClient(['ok']),
  });

  await module.initialize(context);
  await module.start();
  return {
    module,
    clusterNodeId,
    stop: async () => {
      await module.stop();
    },
  };
}

// ---------------------------------------------------------------------------
// Executor-level tests
// ---------------------------------------------------------------------------

describe('hub#2222: PipelineExecutor.resumeFromStep', () => {
  test('throws InvalidRunStateError when called on a non-failed run', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const def = makeLinearPipeline(/* no failure */ null);
    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus,
      speedMultiplier: 0.01,
    });

    const result = await executor.run();
    expect(result.status).toBe('completed');

    // Run is completed, not failed. Default opts disallow.
    await expect(executor.resumeFromStep('step-3')).rejects.toBeInstanceOf(InvalidRunStateError);

    await eventBus.stop();
  });

  test('restores context from caller-supplied checkpoint when predecessor.output is missing', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const def = makeLinearPipeline('step-2'); // step-2 will fail
    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus,
      speedMultiplier: 0.01,
    });

    const initial = await executor.run();
    expect(initial.status).toBe('failed');
    expect(initial.error?.nodeId).toBe('step-2');

    // Wipe predecessor outputs so the executor must fall back to the
    // restoredContext we hand in. Cast through unknown to keep tsc happy
    // when re-shaping internal step state.
    const stepsRef = initial.steps as Record<string, { output?: unknown; status?: string }>;
    delete stepsRef['step-1'].output;
    stepsRef['step-1'].status = 'pending';

    // Make step-2 a passing action so the resumed run completes. We mutate
    // the snapshotted definition the executor holds via the closed-over
    // reference — tests only.
    const step2Node = def.nodes.find((n) => n.id === 'step-2')!;
    step2Node.data = { type: 'action', actionType: 'notify', config: {} } as ActionNodeData;

    const restoredCtx = { fromCheckpoint: true, steps: { trigger: { triggered: true } } };
    const resumed = await executor.resumeFromStep('step-2', { restoredContext: restoredCtx });

    expect(resumed.status).toBe('completed');
    // The restoredContext seeds the dispatch context — the marker key
    // should still be present at the end of the run.
    expect((resumed.context as Record<string, unknown>).fromCheckpoint).toBe(true);
    expect(resumed.replayAttempts).toBe(1);

    await eventBus.stop();
  });

  test('downstream steps are reset to pending and re-execute on resume', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const def = makeLinearPipeline('step-2');
    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus,
      speedMultiplier: 0.01,
    });

    await executor.run();

    // Mutate the failing step into a passing one so the resumed run reaches step-3.
    const step2Node = def.nodes.find((n) => n.id === 'step-2')!;
    step2Node.data = { type: 'action', actionType: 'notify', config: {} } as ActionNodeData;

    const resumed = await executor.resumeFromStep('step-2');
    expect(resumed.status).toBe('completed');
    expect(resumed.steps['step-2']!.status).toBe('completed');
    expect(resumed.steps['step-3']!.status).toBe('completed');
    // The trigger / step-1 weren't reset (they're upstream of fromNodeId).
    expect(resumed.steps['trigger']!.status).toBe('completed');
    expect(resumed.steps['step-1']!.status).toBe('completed');

    await eventBus.stop();
  });
});

// ---------------------------------------------------------------------------
// Module-level tests
// ---------------------------------------------------------------------------

describe('hub#2222: PipelineModule.resumeFromStep', () => {
  test('end-to-end: pipeline fails at step-3 → resumeFromStep("step-3") → completes', async () => {
    const { module, stop } = await makeModule();
    try {
      const def = makeLinearPipeline('step-3');
      const resource = await module.createResource({ applicationData: { definition: def, speedMultiplier: 0.01 } });
      const runId = resource.resourceId;

      // Wait for failure to land. awaitRun rejects on failed.
      await expect(module.awaitRun(runId)).rejects.toThrow();

      // Patch step-3 to a passing action and resume.
      const step3Node = def.nodes.find((n) => n.id === 'step-3')!;
      step3Node.data = { type: 'action', actionType: 'notify', config: {} } as ActionNodeData;

      const result = await module.resumeFromStep(runId, 'step-3');
      expect(result.status).toBe('completed');
      expect(result.replayAttempts).toBe(1);
      expect(result.steps['step-3']!.status).toBe('completed');
    } finally {
      await stop();
    }
  });

  test('calling resumeFromStep twice increments replayAttempts and produces the same end state', async () => {
    const { module, stop } = await makeModule();
    try {
      const def = makeLinearPipeline('step-2');
      const resource = await module.createResource({ applicationData: { definition: def, speedMultiplier: 0.01 } });
      const runId = resource.resourceId;

      await expect(module.awaitRun(runId)).rejects.toThrow();

      // First resume: step-2 still failing — re-fails. The resume promise
      // resolves with the terminal snapshot (matching `executor.run()` —
      // failure is encoded on `result.status`, not as a thrown error).
      const firstResume = await module.resumeFromStep(runId, 'step-2');
      expect(firstResume.status).toBe('failed');
      expect(firstResume.replayAttempts).toBe(1);

      // Patch step-2 to passing and resume again.
      const step2Node = def.nodes.find((n) => n.id === 'step-2')!;
      step2Node.data = { type: 'action', actionType: 'notify', config: {} } as ActionNodeData;

      const second = await module.resumeFromStep(runId, 'step-2');
      expect(second.status).toBe('completed');
      expect(second.replayAttempts).toBe(2);
    } finally {
      await stop();
    }
  });

  test('emits pipeline:run:resumed-from-step with originalFailedStepId', async () => {
    const { module, stop } = await makeModule();
    try {
      const def = makeLinearPipeline('step-2');
      const bus = module.getEventBus();

      const resumeEvents: PipelineEventMap['pipeline:run:resumed-from-step'][] = [];
      bus.subscribe('pipeline:run:resumed-from-step', async (e) => {
        resumeEvents.push(e.payload);
      });

      const resource = await module.createResource({ applicationData: { definition: def, speedMultiplier: 0.01 } });
      const runId = resource.resourceId;

      await expect(module.awaitRun(runId)).rejects.toThrow();

      // Patch and resume.
      const step2Node = def.nodes.find((n) => n.id === 'step-2')!;
      step2Node.data = { type: 'action', actionType: 'notify', config: {} } as ActionNodeData;

      await module.resumeFromStep(runId, 'step-2');
      expect(resumeEvents).toHaveLength(1);
      expect(resumeEvents[0]!.runId).toBe(runId);
      expect(resumeEvents[0]!.fromNodeId).toBe('step-2');
      expect(resumeEvents[0]!.originalFailedStepId).toBe('step-2');
    } finally {
      await stop();
    }
  });

  test('throws EntityNotFoundError for unknown runId', async () => {
    const { module, stop } = await makeModule();
    try {
      await expect(module.resumeFromStep('unknown-run-id', 'any-step'))
        .rejects.toThrow(/unknown-run-id/);
    } finally {
      await stop();
    }
  });
});
