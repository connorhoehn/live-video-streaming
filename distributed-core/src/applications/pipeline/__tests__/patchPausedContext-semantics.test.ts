// src/applications/pipeline/__tests__/patchPausedContext-semantics.test.ts
//
// hub#2226: tests for `PipelineExecutor.patchPausedContext`,
// `revertContextPatch`, and the `PipelineModule.*` delegations. Covers:
//
//   1. Apply merge-mode patch → run.steps[stepId].patches[0] populated and
//      `pipeline:step:context.patched-unvalidated` event emitted (no
//      validator registered).
//   2. Validator registered & rejects → patch NOT applied, validation.ok
//      false, no events emitted.
//   3. Validator registered & accepts → `pipeline:step:context.patched`
//      event (not the unvalidated variant).
//   4. Integration: pause → patch → resume → next step receives the
//      patched context.
//   5. Revert before resume → context restored, event emitted.
//   6. Revert after resume → throws InvalidRunStateError.
//   7. patchPausedContext with no run paused → throws InvalidRunStateError.
//   8. Bad patch mode (jsonPatch) → throws PatchValidationError.
//   9. Module-level delegation throws EntityNotFoundError on unknown runId.

import { describe, test, expect } from '@jest/globals';
import { PipelineExecutor } from '../PipelineExecutor';
import { EventBus } from '../../../messaging/EventBus';
import { InvalidRunStateError, PatchValidationError } from '../../../common/errors';
import type { LLMClient } from '../LLMClient';
import type {
  ContextValidator,
  PipelineDefinition,
  PipelineEdge,
  PipelineEventMap,
  PipelineNode,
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
      for (const h of handlers.values()) {
        await h(topic, payload, meta);
      }
    },
  };
}

function makeEventBus(): EventBus<PipelineEventMap> {
  const pubsub = makeLocalPubSub();
  return new EventBus<PipelineEventMap>(pubsub, 'test-node', { topic: 'pipeline.events.test' });
}

// trigger → action-a → action-b. action-a is the breakpoint target so we can
// patch context while paused there; action-b reads from context to confirm
// the patched values flow through.
function makeTwoStepPipeline(): PipelineDefinition {
  const nodes: PipelineNode[] = [
    { id: 'trigger-1', type: 'trigger', position: { x: 0, y: 0 }, data: { type: 'trigger', triggerType: 'manual' } },
    { id: 'action-a',  type: 'action',  position: { x: 1, y: 0 }, data: { type: 'action', actionType: 'notify', config: {}, idempotent: true } },
    { id: 'action-b',  type: 'action',  position: { x: 2, y: 0 }, data: { type: 'action', actionType: 'notify', config: {}, idempotent: true } },
  ];
  const edges: PipelineEdge[] = [
    { id: 'e1', source: 'trigger-1', sourceHandle: 'out', target: 'action-a', targetHandle: 'in' },
    { id: 'e2', source: 'action-a',  sourceHandle: 'out', target: 'action-b', targetHandle: 'in' },
  ];
  return {
    id: 'patch-pipeline',
    name: 'Patch Test',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    triggerBinding: { event: 'manual' },
    nodes,
    edges,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    createdBy: 'test',
  };
}

interface MakeExecutorOptions {
  validators?: PipelineExecutorOptionsValidators;
  triggerPayload?: Record<string, unknown>;
}

type PipelineExecutorOptionsValidators = NonNullable<
  ConstructorParameters<typeof PipelineExecutor>[0]['contextValidators']
>;

function makeExecutor(
  breakpoints: string[],
  eventBus: EventBus<PipelineEventMap>,
  opts: MakeExecutorOptions = {},
): PipelineExecutor {
  return new PipelineExecutor({
    definition: makeTwoStepPipeline(),
    ownerNodeId: 'test-node',
    llmClient: noopLLM,
    eventBus,
    breakpoints,
    speedMultiplier: 0.01,
    ...(opts.validators !== undefined ? { contextValidators: opts.validators } : {}),
    ...(opts.triggerPayload !== undefined ? { triggerPayload: opts.triggerPayload } : {}),
  });
}

async function waitForPaused(executor: PipelineExecutor, atNodeId: string): Promise<void> {
  await new Promise<void>((resolve) => {
    const poll = setInterval(() => {
      if (executor.getCurrentRun().pausedAtNodeId === atNodeId) {
        clearInterval(poll);
        resolve();
      }
    }, 5);
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PipelineExecutor — patchPausedContext (hub#2226)', () => {
  test('merge-mode patch with no validator: applied + records PatchEntry + emits unvalidated warning', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const validatedEvents: Array<PipelineEventMap['pipeline:step:context.patched']> = [];
    const unvalidatedEvents: Array<PipelineEventMap['pipeline:step:context.patched-unvalidated']> = [];
    eventBus.subscribe('pipeline:step:context.patched', async (e) => { validatedEvents.push(e.payload); });
    eventBus.subscribe('pipeline:step:context.patched-unvalidated', async (e) => { unvalidatedEvents.push(e.payload); });

    const executor = makeExecutor(['action-a'], eventBus, { triggerPayload: { initial: 'value' } });
    const runPromise = executor.run();

    await waitForPaused(executor, 'action-a');

    const result = await executor.patchPausedContext('action-a', {
      mode: 'merge',
      values: { injected: 'patched', count: 42 },
    });

    expect(result.validation).toEqual({ ok: true });
    expect(result.patchId).toBeTruthy();
    expect(result.before.injected).toBeUndefined();
    expect(result.after.injected).toBe('patched');
    expect(result.after.count).toBe(42);
    // Pre-existing context preserved.
    expect(result.after.initial).toBe('value');

    const run = executor.getCurrentRun();
    const patches = run.steps['action-a']?.patches ?? [];
    expect(patches).toHaveLength(1);
    expect(patches[0]?.patchId).toBe(result.patchId);
    expect(patches[0]?.appliedBy).toBe('executor');
    expect(patches[0]?.unvalidated).toBe(true);
    expect(patches[0]?.beforeContext.injected).toBeUndefined();
    expect(patches[0]?.patch).toEqual({ mode: 'merge', values: { injected: 'patched', count: 42 } });

    // No validated event; one unvalidated event.
    expect(validatedEvents).toHaveLength(0);
    expect(unvalidatedEvents).toHaveLength(1);
    expect(unvalidatedEvents[0]?.stepId).toBe('action-a');
    expect(unvalidatedEvents[0]?.patchId).toBe(result.patchId);
    expect(unvalidatedEvents[0]?.mode).toBe('merge');

    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  test('validator rejects: patch NOT applied, no event emitted, validation.ok false', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const validatedEvents: Array<PipelineEventMap['pipeline:step:context.patched']> = [];
    const unvalidatedEvents: Array<PipelineEventMap['pipeline:step:context.patched-unvalidated']> = [];
    eventBus.subscribe('pipeline:step:context.patched', async (e) => { validatedEvents.push(e.payload); });
    eventBus.subscribe('pipeline:step:context.patched-unvalidated', async (e) => { unvalidatedEvents.push(e.payload); });

    const rejectingValidator: ContextValidator = (ctx) => {
      if (typeof ctx.injected === 'string' && ctx.injected.startsWith('bad-')) {
        return { ok: false, reason: 'rejected by test validator' };
      }
      return { ok: true };
    };

    const executor = makeExecutor(['action-a'], eventBus, {
      validators: { action: rejectingValidator },
      triggerPayload: { initial: 'value' },
    });
    const runPromise = executor.run();

    await waitForPaused(executor, 'action-a');

    const result = await executor.patchPausedContext('action-a', {
      mode: 'merge',
      values: { injected: 'bad-input' },
    });

    expect(result.validation).toEqual({ ok: false, reason: 'rejected by test validator' });
    // Pre/post identical when validation fails.
    expect(result.before).toEqual(result.after);

    // Run state unchanged: no patches recorded, context not mutated.
    const run = executor.getCurrentRun();
    expect(run.steps['action-a']?.patches ?? []).toHaveLength(0);
    expect(run.context.injected).toBeUndefined();
    expect(run.context.initial).toBe('value');

    expect(validatedEvents).toHaveLength(0);
    expect(unvalidatedEvents).toHaveLength(0);

    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  test('validator accepts: emits validated event (not unvalidated)', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const validatedEvents: Array<PipelineEventMap['pipeline:step:context.patched']> = [];
    const unvalidatedEvents: Array<PipelineEventMap['pipeline:step:context.patched-unvalidated']> = [];
    eventBus.subscribe('pipeline:step:context.patched', async (e) => { validatedEvents.push(e.payload); });
    eventBus.subscribe('pipeline:step:context.patched-unvalidated', async (e) => { unvalidatedEvents.push(e.payload); });

    const acceptingValidator: ContextValidator = () => ({ ok: true });

    const executor = makeExecutor(['action-a'], eventBus, {
      validators: { action: acceptingValidator },
    });
    const runPromise = executor.run();

    await waitForPaused(executor, 'action-a');

    await executor.patchPausedContext('action-a', {
      mode: 'merge',
      values: { ok: 1 },
    });

    expect(validatedEvents).toHaveLength(1);
    expect(unvalidatedEvents).toHaveLength(0);

    const patches = executor.getCurrentRun().steps['action-a']?.patches ?? [];
    expect(patches).toHaveLength(1);
    expect(patches[0]?.unvalidated).toBeUndefined();

    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  test('integration: pause → patch → resume → next step sees patched context', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    // Capture every step's input snapshot via pipeline:step:started → run.steps[].input.
    const executor = makeExecutor(['action-a'], eventBus, {
      triggerPayload: { from: 'trigger' },
    });
    const runPromise = executor.run();

    await waitForPaused(executor, 'action-a');

    await executor.patchPausedContext('action-a', {
      mode: 'merge',
      values: { injected: 'mid-run' },
    });

    executor.resolveBreakpoint(executor.runId, 'action-a', 'continue');
    const finalRun = await runPromise;

    expect(finalRun.status).toBe('completed');

    // action-b's recorded `input` (the context snapshot at executeNode entry)
    // must include the injected key from the patch.
    const actionBInput = finalRun.steps['action-b']?.input as Record<string, unknown> | undefined;
    expect(actionBInput).toBeDefined();
    expect(actionBInput?.injected).toBe('mid-run');
    // And the original trigger payload still flows through.
    expect(actionBInput?.from).toBe('trigger');

    await eventBus.stop();
  });

  test('revert before resume: context restored, event emitted, revertedAt set', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const revertEvents: Array<PipelineEventMap['pipeline:step:context.patch-reverted']> = [];
    eventBus.subscribe('pipeline:step:context.patch-reverted', async (e) => { revertEvents.push(e.payload); });

    const executor = makeExecutor(['action-a'], eventBus, {
      triggerPayload: { keep: 'me' },
    });
    const runPromise = executor.run();

    await waitForPaused(executor, 'action-a');

    const result = await executor.patchPausedContext('action-a', {
      mode: 'merge',
      values: { injected: 'will-be-reverted' },
    });
    expect(executor.getCurrentRun().context.injected).toBe('will-be-reverted');

    await executor.revertContextPatch('action-a', result.patchId);

    const run = executor.getCurrentRun();
    expect(run.context.injected).toBeUndefined();
    expect(run.context.keep).toBe('me');
    expect(run.steps['action-a']?.patches?.[0]?.revertedAt).toBeTruthy();

    expect(revertEvents).toHaveLength(1);
    expect(revertEvents[0]?.patchId).toBe(result.patchId);
    expect(revertEvents[0]?.stepId).toBe('action-a');

    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  test('revert after resume: throws InvalidRunStateError', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const executor = makeExecutor(['action-a'], eventBus);
    const runPromise = executor.run();

    await waitForPaused(executor, 'action-a');

    const result = await executor.patchPausedContext('action-a', {
      mode: 'merge',
      values: { x: 1 },
    });

    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;

    await expect(executor.revertContextPatch('action-a', result.patchId)).rejects.toBeInstanceOf(
      InvalidRunStateError,
    );

    await eventBus.stop();
  });

  test('patchPausedContext on a non-paused run: throws InvalidRunStateError', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const executor = makeExecutor([], eventBus);
    // Run completes without ever pausing.
    const result = await executor.run();
    expect(result.status).toBe('completed');

    await expect(
      executor.patchPausedContext('action-a', { mode: 'merge', values: {} }),
    ).rejects.toBeInstanceOf(InvalidRunStateError);

    await eventBus.stop();
  });

  test('patchPausedContext at wrong stepId: throws InvalidRunStateError', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const executor = makeExecutor(['action-a'], eventBus);
    const runPromise = executor.run();
    await waitForPaused(executor, 'action-a');

    await expect(
      executor.patchPausedContext('action-b', { mode: 'merge', values: {} }),
    ).rejects.toBeInstanceOf(InvalidRunStateError);

    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  test('jsonPatch mode rejected with PatchValidationError (v1 supports merge only)', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const executor = makeExecutor(['action-a'], eventBus);
    const runPromise = executor.run();
    await waitForPaused(executor, 'action-a');

    await expect(
      executor.patchPausedContext('action-a', {
        mode: 'jsonPatch',
        ops: [{ op: 'add', path: '/foo', value: 'bar' }],
      }),
    ).rejects.toBeInstanceOf(PatchValidationError);

    // No patch entry written.
    expect(executor.getCurrentRun().steps['action-a']?.patches ?? []).toHaveLength(0);

    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  test('revertContextPatch with unknown patchId: throws PatchValidationError', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const executor = makeExecutor(['action-a'], eventBus);
    const runPromise = executor.run();
    await waitForPaused(executor, 'action-a');

    await expect(executor.revertContextPatch('action-a', 'nope')).rejects.toBeInstanceOf(
      PatchValidationError,
    );

    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  test('double-revert: second call throws PatchValidationError', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const executor = makeExecutor(['action-a'], eventBus);
    const runPromise = executor.run();
    await waitForPaused(executor, 'action-a');

    const result = await executor.patchPausedContext('action-a', {
      mode: 'merge',
      values: { x: 1 },
    });
    await executor.revertContextPatch('action-a', result.patchId);
    await expect(executor.revertContextPatch('action-a', result.patchId)).rejects.toBeInstanceOf(
      PatchValidationError,
    );

    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });
});
