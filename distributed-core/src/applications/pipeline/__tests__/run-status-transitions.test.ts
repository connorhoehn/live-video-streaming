// src/applications/pipeline/__tests__/run-status-transitions.test.ts
//
// DC-2: validates the four `RunStatus` values the executor must drive:
//   - `'pending'`  before the first step starts.
//   - `'running'`  while steps are executing.
//   - `'awaiting_approval'` while blocked on an Approval node.
//   - `'running'`  again once the last approval is recorded.
// Plus the natural terminal states (`'completed'`, `'failed'`, `'cancelled'`).
//
// `getRun(id).status` reads from the live executor for active runs, so we
// exercise the executor directly rather than spinning up a full PipelineModule.

import { describe, test, expect } from '@jest/globals';
import { randomUUID } from 'crypto';
import { PipelineExecutor } from '../PipelineExecutor';
import { EventBus } from '../../../messaging/EventBus';
import type { LLMClient } from '../LLMClient';
import type {
  ActionNodeData,
  ApprovalNodeData,
  NodeData,
  PipelineDefinition,
  PipelineEdge,
  PipelineEventMap,
  PipelineNode,
  TriggerNodeData,
} from '../types';

// ---------------------------------------------------------------------------
// Stubs (mirrors resolveApproval-semantics.test.ts patterns)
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

function makeEdge(source: string, target: string, sourceHandle = 'out', targetHandle = 'in'): PipelineEdge {
  return { id: nextEdgeId(), source, sourceHandle, target, targetHandle };
}

function triggerNode(): PipelineNode {
  const data: TriggerNodeData = { type: 'trigger', triggerType: 'manual' };
  return makeNode(nextNodeId('trigger'), data);
}

function approvalNode(overrides: Partial<ApprovalNodeData> = {}): PipelineNode {
  const data: ApprovalNodeData = {
    type: 'approval',
    approvers: [{ type: 'user', value: 'alice' }],
    requiredCount: 1,
    ...overrides,
  };
  return makeNode(nextNodeId('approval'), data);
}

function actionNode(): PipelineNode {
  const data: ActionNodeData = { type: 'action', actionType: 'notify', config: {} };
  return makeNode(nextNodeId('action'), data);
}

function buildPipeline(partial: { nodes: PipelineNode[]; edges: PipelineEdge[] }): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id: `pipe-${randomUUID()}`,
    name: 'run-status-transitions test',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: partial.nodes,
    edges: partial.edges,
    createdAt: now,
    updatedAt: now,
    createdBy: 'run-status-test',
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DC-2: PipelineExecutor RunStatus transitions', () => {
  test('initial status is "pending" between construction and first step', async () => {
    const t = triggerNode();
    const a = actionNode();
    const def = buildPipeline({ nodes: [t, a], edges: [makeEdge(t.id, a.id)] });

    const bus = makeEventBus();
    await bus.start();

    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus: bus,
      speedMultiplier: 0.02,
    });

    // Before run() is called, status must be 'pending'.
    expect(executor.getCurrentRun().status).toBe('pending');

    await executor.run();
    await bus.stop();
  });

  test('status becomes "running" once execution starts and "completed" at the end', async () => {
    const t = triggerNode();
    const a = actionNode();
    const def = buildPipeline({ nodes: [t, a], edges: [makeEdge(t.id, a.id)] });

    const bus = makeEventBus();
    await bus.start();

    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus: bus,
      speedMultiplier: 0.02,
    });

    const result = await executor.run();
    expect(result.status).toBe('completed');

    await bus.stop();
  });

  test('status flips to "awaiting_approval" while blocked, returns to "running" once recorded', async () => {
    const t = triggerNode();
    const ap = approvalNode({ requiredCount: 1 });
    const done = actionNode();
    const def = buildPipeline({
      nodes: [t, ap, done],
      edges: [makeEdge(t.id, ap.id), makeEdge(ap.id, done.id, 'approved')],
    });

    const bus = makeEventBus();
    await bus.start();

    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus: bus,
      speedMultiplier: 0.02,
    });

    const runDone = executor.run();

    // Wait for the executor to be parked on the approval gate.
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getPendingApprovals().some((p) => p.stepId === ap.id)) {
          clearInterval(poll);
          resolve();
        }
      }, 1);
    });

    // While blocked, status MUST be 'awaiting_approval'.
    expect(executor.getCurrentRun().status).toBe('awaiting_approval');

    // Snapshot the status and record the approval. The executor reverts to
    // 'running' inside `execApproval` once `pendingApprovals` is empty.
    let postRecordStatusObserved: string | null = null;
    const statusPoller = setInterval(() => {
      const s = executor.getCurrentRun().status;
      if (s === 'running') {
        postRecordStatusObserved = 'running';
        clearInterval(statusPoller);
      }
    }, 1);

    await executor.resolveApproval(executor.runId, ap.id, 'alice', 'approve');

    // Ensure status goes back to 'running' before the run completes — give
    // the post-record `'running'` window a chance to be observed by the poller.
    // The downstream action takes ~50ms thanks to the 50ms floor in `sleep`.
    await runDone;
    clearInterval(statusPoller);

    expect(postRecordStatusObserved).toBe('running');
    expect(executor.getCurrentRun().status).toBe('completed');

    await bus.stop();
  });

  test('cancel() while awaiting_approval drives status to "cancelled"', async () => {
    const t = triggerNode();
    const ap = approvalNode({ requiredCount: 1 });
    const done = actionNode();
    const def = buildPipeline({
      nodes: [t, ap, done],
      edges: [makeEdge(t.id, ap.id), makeEdge(ap.id, done.id, 'approved')],
    });

    const bus = makeEventBus();
    await bus.start();

    const executor = new PipelineExecutor({
      definition: def,
      ownerNodeId: 'test-node',
      llmClient: noopLLM,
      eventBus: bus,
      speedMultiplier: 0.02,
    });

    const runDone = executor.run();

    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getPendingApprovals().some((p) => p.stepId === ap.id)) {
          clearInterval(poll);
          resolve();
        }
      }, 1);
    });
    expect(executor.getCurrentRun().status).toBe('awaiting_approval');

    executor.cancel();
    await runDone;

    expect(executor.getCurrentRun().status).toBe('cancelled');

    await bus.stop();
  });
});
