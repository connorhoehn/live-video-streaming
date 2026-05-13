// src/applications/pipeline/__tests__/checkpoint-event.test.ts
//
// DC-3: validates the new `pipeline:run:checkpoint` event and the
// `PipelineModule.getRunFromCheckpoint(runId)` lookup helper.
//
//   - The event flows through `EventBus.publish` so it lands in the WAL.
//   - The deprecated dot-form `pipeline.run.checkpoint` is dual-emitted.
//   - The payload carries `{ runId, context, currentStepIds, sequenceNumber, at }`.
//   - `getRunFromCheckpoint` returns the most recent checkpoint (highest
//      `sequenceNumber`) or `null` when WAL is unconfigured.

import * as os from 'os';
import * as path from 'path';
import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { PipelineExecutor } from '../PipelineExecutor';
import { PipelineModule } from '../PipelineModule';
import { FixtureLLMClient } from '../LLMClient';
import { EventBus } from '../../../messaging/EventBus';
import type { ApplicationModuleContext } from '../../types';
import type { LLMClient } from '../LLMClient';
import type {
  ActionNodeData,
  NodeData,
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

function makeEventBus(walFilePath?: string): EventBus<PipelineEventMap> {
  const pubsub = makeLocalPubSub();
  return new EventBus<PipelineEventMap>(pubsub, 'test-node', {
    topic: 'pipeline.test',
    walFilePath,
  });
}

function tempWalPath(): string {
  return path.join(os.tmpdir(), `pipeline-dc3-${randomUUID()}.wal`);
}

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

let nodeIdSeq = 0;
let edgeIdSeq = 0;
function nextNodeId(prefix = 'n'): string {
  nodeIdSeq += 1;
  return `${prefix}-${nodeIdSeq}`;
}
function nextEdgeId(): string {
  edgeIdSeq += 1;
  return `e-${edgeIdSeq}`;
}

function makeNode<D extends NodeData>(id: string, data: D): PipelineNode {
  return { id, type: data.type, position: { x: 0, y: 0 }, data };
}

function makeEdge(source: string, target: string): PipelineEdge {
  return { id: nextEdgeId(), source, sourceHandle: 'out', target, targetHandle: 'in' };
}

function triggerNode(): PipelineNode {
  const data: TriggerNodeData = { type: 'trigger', triggerType: 'manual' };
  return makeNode(nextNodeId('trigger'), data);
}

function actionNode(): PipelineNode {
  const data: ActionNodeData = { type: 'action', actionType: 'notify', config: {} };
  return makeNode(nextNodeId('action'), data);
}

function buildPipeline(partial: { nodes: PipelineNode[]; edges: PipelineEdge[] }): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id: `pipe-${randomUUID()}`,
    name: 'checkpoint-event test',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: partial.nodes,
    edges: partial.edges,
    createdAt: now,
    updatedAt: now,
    createdBy: 'checkpoint-test',
  };
}

type CheckpointPayload = PipelineEventMap['pipeline:run:checkpoint'];

// ---------------------------------------------------------------------------
// Tests — executor-level emission
// ---------------------------------------------------------------------------

describe('DC-3: pipeline:run:checkpoint emission', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('emits a checkpoint event for every step completion (default cadence)', async () => {
    const t = triggerNode();
    const a1 = actionNode();
    const a2 = actionNode();
    const def = buildPipeline({
      nodes: [t, a1, a2],
      edges: [makeEdge(t.id, a1.id), makeEdge(a1.id, a2.id)],
    });

    const colon: CheckpointPayload[] = [];
    const dot: CheckpointPayload[] = [];

    const bus = makeEventBus();
    await bus.start();
    bus.subscribe('pipeline:run:checkpoint', async (e) => {
      colon.push(e.payload as CheckpointPayload);
    });
    bus.subscribe('pipeline.run.checkpoint' as never, async (e) => {
      dot.push(e.payload as CheckpointPayload);
    });

    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus: bus,
      speedMultiplier: 0.02,
    });

    const runPromise = executor.run();
    // Drain the dual-emit microtask queue.
    await jest.runAllTimersAsync();
    await runPromise;

    // Three step completions (trigger + 2 actions). Cadence = 1.
    expect(colon.length).toBe(3);

    // Every payload carries the canonical shape, with monotonic sequenceNumber.
    expect(colon.map((p) => p.sequenceNumber)).toEqual([1, 2, 3]);
    for (const p of colon) {
      expect(p.runId).toBe(executor.runId);
      expect(typeof p.at).toBe('string');
      expect(Array.isArray(p.currentStepIds)).toBe(true);
      expect(p.context).toBeDefined();
    }

    // Dual-emit: deprecated dot-form fires for each canonical event.
    expect(dot.length).toBe(3);

    await bus.stop();
  });

  test('honours checkpointEveryN > 1 (one event per N steps)', async () => {
    const t = triggerNode();
    const a1 = actionNode();
    const a2 = actionNode();
    const a3 = actionNode();
    const def = buildPipeline({
      nodes: [t, a1, a2, a3],
      edges: [makeEdge(t.id, a1.id), makeEdge(a1.id, a2.id), makeEdge(a2.id, a3.id)],
    });

    const captured: CheckpointPayload[] = [];
    const bus = makeEventBus();
    await bus.start();
    bus.subscribe('pipeline:run:checkpoint', async (e) => {
      captured.push(e.payload as CheckpointPayload);
    });

    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus: bus,
      speedMultiplier: 0.02,
      checkpointEveryN: 2,
    });

    const runPromise = executor.run();
    await jest.runAllTimersAsync();
    await runPromise;

    // 4 step completions, cadence=2 -> events at the 2nd and 4th completion.
    expect(captured.length).toBe(2);
    expect(captured.map((p) => p.sequenceNumber)).toEqual([1, 2]);

    await bus.stop();
  });

  test('checkpointEveryN <= 0 disables emission entirely', async () => {
    const t = triggerNode();
    const a = actionNode();
    const def = buildPipeline({ nodes: [t, a], edges: [makeEdge(t.id, a.id)] });

    const captured: CheckpointPayload[] = [];
    const bus = makeEventBus();
    await bus.start();
    bus.subscribe('pipeline:run:checkpoint', async (e) => {
      captured.push(e.payload as CheckpointPayload);
    });

    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus: bus,
      speedMultiplier: 0.02,
      checkpointEveryN: 0,
    });

    const runPromise = executor.run();
    await jest.runAllTimersAsync();
    await runPromise;
    expect(captured.length).toBe(0);

    await bus.stop();
  });
});

// ---------------------------------------------------------------------------
// Tests — module-level lookup
// ---------------------------------------------------------------------------

async function makeModule(walFilePath?: string): Promise<{ module: PipelineModule; stop: () => Promise<void>; clusterNodeId: string }> {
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
    } as any,
     
    resourceRegistry: {
      registerResourceType: () => { /* noop */ },
      getResourcesByType: () => [],
      getResourcesByNode: () => [],
    } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    topologyManager: {} as any,
     
    moduleRegistry: {
      registerModule: async () => { /* noop */ },
      unregisterModule: async () => { /* noop */ },
      getModule: () => undefined,
      getAllModules: () => [],
      getModulesByResourceType: () => [],
    } as any,
    configuration: { pubsub },
    logger: { info: () => { /* noop */ }, warn: () => { /* noop */ }, error: () => { /* noop */ }, debug: () => { /* noop */ } },
  };

  const module = new PipelineModule({
    moduleId: 'pipeline',
    moduleName: 'Pipeline',
    version: '1.0.0',
    resourceTypes: ['pipeline-run'],
    configuration: {},
    llmClient: new FixtureLLMClient(['ok']),
    walFilePath,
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

describe('DC-3: PipelineModule.getRunFromCheckpoint', () => {
  test('returns null when WAL is not configured', async () => {
    const { module, stop } = await makeModule(/* no walFilePath */);
    try {
      const result = await module.getRunFromCheckpoint('any-run-id');
      expect(result).toBeNull();
    } finally {
      await stop();
    }
  });

  test('returns null when WAL is configured but no checkpoint matches', async () => {
    const wal = tempWalPath();
    const { module, stop } = await makeModule(wal);
    try {
      const result = await module.getRunFromCheckpoint('non-existent-run');
      expect(result).toBeNull();
    } finally {
      await stop();
    }
  });

  test('returns the highest-sequence checkpoint payload from the WAL', async () => {
    const wal = tempWalPath();
    const { module, stop } = await makeModule(wal);
    try {
      const bus = module.getEventBus();
      const runId = 'rid-' + randomUUID();

      // Manually publish three checkpoints; the highest sequence wins.
      await bus.publish('pipeline:run:checkpoint', {
        runId,
        context: { step: 1 },
        currentStepIds: ['n-1'],
        sequenceNumber: 1,
        at: new Date().toISOString(),
      });
      await bus.publish('pipeline:run:checkpoint', {
        runId,
        context: { step: 2 },
        currentStepIds: ['n-2'],
        sequenceNumber: 2,
        at: new Date().toISOString(),
      });
      await bus.publish('pipeline:run:checkpoint', {
        runId,
        context: { step: 3 },
        currentStepIds: ['n-3'],
        sequenceNumber: 3,
        at: new Date().toISOString(),
      });

      const result = await module.getRunFromCheckpoint(runId);
      expect(result).not.toBeNull();
      expect(result?.context).toEqual({ step: 3 });
      expect(result?.currentStepIds).toEqual(['n-3']);
    } finally {
      await stop();
    }
  });
});
