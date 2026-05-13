// src/applications/pipeline/__tests__/resolveApproval-semantics.test.ts
//
// Tests for the four DC-* closures that touch `resolveApproval`:
//   - DC-1  per-(userId, decision) dedup so a single user can't satisfy
//           `requiredCount=N` by clicking Approve N times.
//   - DC-6  `comment` field round-trips into the `pipeline:approval:recorded`
//           event payload (was previously dropped).
//   - DC-7  Race-safe — concurrent `Promise.all([approve, approve])` from
//           two different users with `requiredCount=2` produces exactly two
//           distinct records and exactly two non-duplicate emissions.
//   - DC-11 Optional `authorizeApproval` hook on `PipelineModuleConfig` /
//           `PipelineExecutorOptions`. When the hook returns false (or a
//           Promise<false>), `resolveApproval` throws
//           `UnauthorizedApprovalError`. When unset, behaviour is preserved.
//
// Test infrastructure mirrors `pipelineExecutor.contract.test.ts` — fake
// LLMClient is unused here (no LLM nodes in the test pipelines) but the
// in-memory pubsub stub and EventBus factory match.
//
// See also: PIPELINE-AUDIT-03-APPROVAL-SEMANTICS.md in websocket-gateway
// /.planning/handoff for the full audit and acceptance criteria.

import { describe, test, expect } from '@jest/globals';
import { randomUUID } from 'crypto';
import { PipelineExecutor, ApprovalAuthorizer } from '../PipelineExecutor';
import { EventBus } from '../../../messaging/EventBus';
import { UnauthorizedApprovalError } from '../../../common/errors';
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

type EventRecord = {
  [K in keyof PipelineEventMap]: { type: K; payload: PipelineEventMap[K] };
}[keyof PipelineEventMap];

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
    approvers: [
      { type: 'user', value: 'alice' },
      { type: 'user', value: 'bob' },
    ],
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
    name: 'resolveApproval semantics test',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: partial.nodes,
    edges: partial.edges,
    createdAt: now,
    updatedAt: now,
    createdBy: 'resolveApproval-test',
  };
}

// ---------------------------------------------------------------------------
// Helper: build a basic trigger → approval → done pipeline and start the
// executor. Returns the running executor, an `events` array kept in sync via
// subscribeAll, and a Promise that resolves when the run reaches a terminal
// state. Callers drive `executor.resolveApproval(...)` to advance the run.
// ---------------------------------------------------------------------------

interface Harness {
  executor: PipelineExecutor;
  approvalStepId: string;
  events: EventRecord[];
  bus: EventBus<PipelineEventMap>;
  runDone: Promise<void>;
  /** Resolves when the executor's pendingApprovals contains the approval step. */
  waitForPending: () => Promise<void>;
}

async function startApprovalHarness(opts: {
  approval?: Partial<ApprovalNodeData>;
  authorizeApproval?: ApprovalAuthorizer;
} = {}): Promise<Harness> {
  const t = triggerNode();
  const ap = approvalNode(opts.approval);
  const done = actionNode();
  const def = buildPipeline({
    nodes: [t, ap, done],
    edges: [makeEdge(t.id, ap.id), makeEdge(ap.id, done.id, 'approved')],
  });

  const events: EventRecord[] = [];
  const bus = makeEventBus();
  await bus.start();
  bus.subscribeAll(async (event) => {
    if (typeof event.type === 'string' && (event.type as string).includes('.')) return; // skip dot-form
    events.push({ type: event.type, payload: event.payload } as EventRecord);
  });

  const executor = new PipelineExecutor({
    definition: def,
    ownerNodeId: 'test-node',
    llmClient: noopLLM,
    eventBus: bus,
    speedMultiplier: 0.02,
    authorizeApproval: opts.authorizeApproval,
  });

  // Kick off the run but don't await — caller drives resolveApproval.
  const runDone = executor
    .run()
    .then(async () => {
      // brief tick for fire-and-forget publishes
      await new Promise<void>((r) => setTimeout(r, 10));
      await bus.stop();
    })
    .catch(() => {/* tests don't require run-level success */});

  const waitForPending = () =>
    new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getPendingApprovals().some((p) => p.stepId === ap.id)) {
          clearInterval(poll);
          resolve();
        }
      }, 1);
    });

  return { executor, approvalStepId: ap.id, events, bus, runDone, waitForPending };
}

function recordedFor(events: EventRecord[], stepId: string) {
  return events
    .filter((e) => e.type === 'pipeline:approval:recorded')
    .filter((e) => (e.payload as { stepId: string }).stepId === stepId)
    .map((e) => e.payload as PipelineEventMap['pipeline:approval:recorded']);
}

// ---------------------------------------------------------------------------
// DC-1: per-approver dedup
// ---------------------------------------------------------------------------

describe('resolveApproval — DC-1 per-approver dedup', () => {
  test('two approve calls from the same userId with requiredCount=2 do NOT satisfy the requirement', async () => {
    const h = await startApprovalHarness({ approval: { requiredCount: 2 } });
    await h.waitForPending();

    // Alice approves twice — should count as one.
    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve');
    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve');

    // Run should still be awaiting Alice's gate (we didn't clear it).
    expect(h.executor.getPendingApprovals().some((p) => p.stepId === h.approvalStepId)).toBe(true);

    // Now Bob approves — should clear the gate.
    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'bob', 'approve');

    await h.runDone;

    // Step.approvals should have exactly 2 records (alice, bob), NOT 3.
    const run = h.executor.getCurrentRun();
    const records = run.steps[h.approvalStepId]?.approvals ?? [];
    const aliceCount = records.filter((r) => r.userId === 'alice' && r.decision === 'approve').length;
    expect(aliceCount).toBe(1);
    expect(records.length).toBe(2);

    // Two non-duplicate `approval:recorded` events plus one duplicate.
    const recorded = recordedFor(h.events, h.approvalStepId);
    const fresh = recorded.filter((p) => p.reason !== 'duplicate');
    const dup = recorded.filter((p) => p.reason === 'duplicate');
    expect(fresh.length).toBe(2);
    expect(dup.length).toBe(1);
    expect(dup[0]?.userId).toBe('alice');
  });

  test('reject dedup works the same way', async () => {
    const h = await startApprovalHarness({ approval: { requiredCount: 2 } });
    await h.waitForPending();

    // Alice rejects twice — second should be duplicate-flagged, first should drop the pending.
    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'reject');
    // After the first reject, pending is deleted; second call finds no pending and is a no-op
    // (no event emitted because we never reach the dedup branch for an absent pending).
    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'reject');

    await h.runDone;

    const recorded = recordedFor(h.events, h.approvalStepId);
    // Only one event: the original reject. The second resolve hits the
    // `if (!pending) return;` guard since reject deletes pending immediately.
    expect(recorded.length).toBe(1);
    expect(recorded[0]?.decision).toBe('reject');
    expect(recorded[0]?.reason).toBeUndefined();
  });

  test('different decisions from same user are NOT deduped — approve then reject still routes to reject', async () => {
    const h = await startApprovalHarness({ approval: { requiredCount: 2 } });
    await h.waitForPending();

    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve');
    // Alice changes her mind — different decision, NOT deduped.
    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'reject');

    await h.runDone;

    const records = h.executor.getCurrentRun().steps[h.approvalStepId]?.approvals ?? [];
    expect(records.length).toBe(2);
    expect(records[0]?.decision).toBe('approve');
    expect(records[1]?.decision).toBe('reject');
  });
});

// ---------------------------------------------------------------------------
// DC-6: comment in event payload
// ---------------------------------------------------------------------------

describe('resolveApproval — DC-6 comment propagation', () => {
  test('comment appears on the pipeline:approval:recorded event payload', async () => {
    const h = await startApprovalHarness({ approval: { requiredCount: 1 } });
    await h.waitForPending();

    await h.executor.resolveApproval(
      h.executor.runId,
      h.approvalStepId,
      'alice',
      'approve',
      'looks good to me',
    );

    await h.runDone;

    const recorded = recordedFor(h.events, h.approvalStepId);
    expect(recorded.length).toBe(1);
    expect(recorded[0]?.comment).toBe('looks good to me');
  });

  test('omitting comment yields an event without a comment field (or undefined)', async () => {
    const h = await startApprovalHarness({ approval: { requiredCount: 1 } });
    await h.waitForPending();

    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve');
    await h.runDone;

    const recorded = recordedFor(h.events, h.approvalStepId);
    expect(recorded.length).toBe(1);
    // Either absent or explicitly undefined — both acceptable.
    expect(recorded[0]?.comment).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// DC-7: race-safe concurrent resolves
// ---------------------------------------------------------------------------

describe('resolveApproval — DC-7 race safety', () => {
  test('concurrent Promise.all([approve(alice), approve(bob)]) with requiredCount=2 yields exactly 2 records and 2 fresh emissions', async () => {
    const h = await startApprovalHarness({ approval: { requiredCount: 2 } });
    await h.waitForPending();

    await Promise.all([
      h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve'),
      h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'bob', 'approve'),
    ]);

    await h.runDone;

    const records = h.executor.getCurrentRun().steps[h.approvalStepId]?.approvals ?? [];
    expect(records.length).toBe(2);
    const userIds = records.map((r) => r.userId).sort();
    expect(userIds).toEqual(['alice', 'bob']);

    const recorded = recordedFor(h.events, h.approvalStepId);
    const fresh = recorded.filter((p) => p.reason !== 'duplicate');
    expect(fresh.length).toBe(2);
  });

  test('concurrent duplicate approves from the same user do NOT both push records', async () => {
    const h = await startApprovalHarness({ approval: { requiredCount: 2 } });
    await h.waitForPending();

    // Two concurrent approves from alice — only one should land.
    await Promise.all([
      h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve'),
      h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve'),
    ]);

    // Run is still awaiting because requiredCount=2 and only one fresh record landed.
    expect(h.executor.getPendingApprovals().some((p) => p.stepId === h.approvalStepId)).toBe(true);

    // Bob clears it.
    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'bob', 'approve');
    await h.runDone;

    const records = h.executor.getCurrentRun().steps[h.approvalStepId]?.approvals ?? [];
    expect(records.length).toBe(2);
    const aliceCount = records.filter((r) => r.userId === 'alice').length;
    expect(aliceCount).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// DC-11: authorizeApproval hook
// ---------------------------------------------------------------------------

describe('resolveApproval — DC-11 authorizeApproval hook', () => {
  test('hook returning false throws UnauthorizedApprovalError and records no decision', async () => {
    const h = await startApprovalHarness({
      approval: { requiredCount: 1 },
      authorizeApproval: () => false,
    });
    await h.waitForPending();

    await expect(
      h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve'),
    ).rejects.toBeInstanceOf(UnauthorizedApprovalError);

    // No record persisted, no event emitted.
    const records = h.executor.getCurrentRun().steps[h.approvalStepId]?.approvals ?? [];
    expect(records.length).toBe(0);
    expect(recordedFor(h.events, h.approvalStepId).length).toBe(0);

    // Run still awaiting — the authorize failure didn't collapse it.
    expect(h.executor.getPendingApprovals().some((p) => p.stepId === h.approvalStepId)).toBe(true);

    // Clean up: a real approval clears the gate.
    h.executor.cancel();
    await h.runDone;
  });

  test('hook returning Promise<false> also throws', async () => {
    const h = await startApprovalHarness({
      approval: { requiredCount: 1 },
      authorizeApproval: async () => false,
    });
    await h.waitForPending();

    await expect(
      h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve'),
    ).rejects.toBeInstanceOf(UnauthorizedApprovalError);

    h.executor.cancel();
    await h.runDone;
  });

  test('hook receives (runId, stepId, userId) and a true return permits the call', async () => {
    const calls: Array<[string, string, string]> = [];
    const hook: ApprovalAuthorizer = (runId, stepId, userId) => {
      calls.push([runId, stepId, userId]);
      return true;
    };

    const h = await startApprovalHarness({
      approval: { requiredCount: 1 },
      authorizeApproval: hook,
    });
    await h.waitForPending();

    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve');
    await h.runDone;

    expect(calls.length).toBe(1);
    expect(calls[0]?.[0]).toBe(h.executor.runId);
    expect(calls[0]?.[1]).toBe(h.approvalStepId);
    expect(calls[0]?.[2]).toBe('alice');

    const records = h.executor.getCurrentRun().steps[h.approvalStepId]?.approvals ?? [];
    expect(records.length).toBe(1);
  });

  test('when no hook is configured, behaviour is unchanged (no throw, decision recorded)', async () => {
    const h = await startApprovalHarness({ approval: { requiredCount: 1 } });
    await h.waitForPending();

    // Should not throw and should record normally.
    await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'alice', 'approve');
    await h.runDone;

    const records = h.executor.getCurrentRun().steps[h.approvalStepId]?.approvals ?? [];
    expect(records.length).toBe(1);
  });

  test('UnauthorizedApprovalError carries runId, stepId, userId for diagnostics', async () => {
    const h = await startApprovalHarness({
      approval: { requiredCount: 1 },
      authorizeApproval: () => false,
    });
    await h.waitForPending();

    let caught: unknown = null;
    try {
      await h.executor.resolveApproval(h.executor.runId, h.approvalStepId, 'eve', 'approve');
    } catch (err: unknown) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(UnauthorizedApprovalError);
    const e = caught as UnauthorizedApprovalError;
    expect(e.runId).toBe(h.executor.runId);
    expect(e.stepId).toBe(h.approvalStepId);
    expect(e.userId).toBe('eve');
    expect(e.code).toBe('unauthorized-approval');

    h.executor.cancel();
    await h.runDone;
  });
});
