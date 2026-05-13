// src/applications/pipeline/__tests__/resolveBreakpoint-semantics.test.ts
//
// Tests for PipelineExecutor.resolveBreakpoint and PipelineModule.resolveBreakpoint.
//
// Covers the four cases from the design doc:
//   1. Pause-at-breakpoint: emits `pipeline:step:breakpoint`, sets
//      status = `paused_at_breakpoint`, sets `pausedAtNodeId`.
//   2. `continue` action: run resumes and hits the next breakpoint (if any).
//   3. `step_over` action: adds immediate successor nodes as transient
//      breakpoints, so the next node also pauses.
//   4. `resume_all` action: clears all remaining breakpoints so the run
//      completes without pausing again.
//   5. Cancel while paused: run cancels cleanly without hanging.
//   6. PipelineModule.resolveBreakpoint delegates to the active executor.

import { describe, test, expect } from '@jest/globals';
import { PipelineExecutor } from '../PipelineExecutor';
import { EventBus } from '../../../messaging/EventBus';
import type { LLMClient } from '../LLMClient';
import type {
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

// ---------------------------------------------------------------------------
// Pipeline fixtures
// ---------------------------------------------------------------------------

// trigger → action-a → action-b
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
    id: 'bp-pipeline',
    name: 'Breakpoint Test',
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

function makeExecutor(breakpoints: string[], eventBus: EventBus<PipelineEventMap>): PipelineExecutor {
  return new PipelineExecutor({
    definition: makeTwoStepPipeline(),
    ownerNodeId: 'test-node',
    llmClient: noopLLM,
    eventBus,
    breakpoints,
    speedMultiplier: 0.01,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('PipelineExecutor — breakpoint gate', () => {
  test('pauses at a breakpoint node, emits pipeline:step:breakpoint, sets status + pausedAtNodeId', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const breakpointEvents: Array<PipelineEventMap['pipeline:step:breakpoint']> = [];
    eventBus.subscribe('pipeline:step:breakpoint', async (e) => {
      breakpointEvents.push(e.payload);
    });

    const executor = makeExecutor(['action-a'], eventBus);
    let runFinished = false;

    const runPromise = executor.run().then(() => { runFinished = true; });

    // Wait for the breakpoint to fire.
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getCurrentRun().status === 'paused_at_breakpoint') {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });

    const run = executor.getCurrentRun();
    expect(run.status).toBe('paused_at_breakpoint');
    expect(run.pausedAtNodeId).toBe('action-a');
    expect(runFinished).toBe(false);
    expect(breakpointEvents).toHaveLength(1);
    expect(breakpointEvents[0]!.stepId).toBe('action-a');

    // Resolve to let the test clean up.
    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  // Regression: the v2 run-detail and pending-approvals endpoints depend on
  // getCurrentRun() returning the LIVE pipelineRun.steps map mid-execution
  // (with each completed step's input/output visible). If executeNode wrote
  // step.output onto a detached local instead of the run-owned step record,
  // operator-facing surfaces would render "Steps (0)" while the run was
  // still in flight — even though the executor was producing step events.
  test('getCurrentRun() exposes earlier-completed steps with their outputs while paused at a later breakpoint', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    // Pause AFTER action-a has completed, so action-a's output must already
    // be visible on the live run snapshot.
    const executor = makeExecutor(['action-b'], eventBus);
    const runPromise = executor.run();

    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getCurrentRun().pausedAtNodeId === 'action-b') {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });

    const run = executor.getCurrentRun();
    expect(run.status).toBe('paused_at_breakpoint');

    // action-a finished before we paused — its step record must be on the
    // live run with status=completed and output captured. The breakpoint
    // pause for action-b happens BEFORE its executeNode entry, so action-b
    // does NOT yet appear in steps; we only assert the earlier step here.
    const stepA = run.steps['action-a'];
    expect(stepA).toBeDefined();
    expect(stepA?.status).toBe('completed');
    expect(stepA?.input).toBeDefined();
    expect(stepA?.output).toBeDefined();

    executor.resolveBreakpoint(executor.runId, 'action-b', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  test('continue action resumes run; a second breakpoint on the next node still pauses', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const breakpointSteps: string[] = [];
    eventBus.subscribe('pipeline:step:breakpoint', async (e) => {
      breakpointSteps.push(e.payload.stepId);
    });

    const executor = makeExecutor(['action-a', 'action-b'], eventBus);

    const runPromise = executor.run();

    // Wait for first breakpoint.
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getCurrentRun().pausedAtNodeId === 'action-a') {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });

    // Continue — run will hit the second breakpoint on action-b.
    executor.resolveBreakpoint(executor.runId, 'action-a', 'continue');

    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getCurrentRun().pausedAtNodeId === 'action-b') {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });

    expect(breakpointSteps).toEqual(['action-a', 'action-b']);
    expect(executor.getCurrentRun().status).toBe('paused_at_breakpoint');

    // Resolve and finish.
    executor.resolveBreakpoint(executor.runId, 'action-b', 'resume_all');
    const result = await runPromise;
    expect(result.status).toBe('completed');
    await eventBus.stop();
  });

  test('step_over action adds immediate successors as transient breakpoints', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const breakpointSteps: string[] = [];
    eventBus.subscribe('pipeline:step:breakpoint', async (e) => {
      breakpointSteps.push(e.payload.stepId);
    });

    // Only action-a is a declared breakpoint. step_over should add action-b.
    const executor = makeExecutor(['action-a'], eventBus);

    const runPromise = executor.run();

    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getCurrentRun().pausedAtNodeId === 'action-a') {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });

    executor.resolveBreakpoint(executor.runId, 'action-a', 'step_over');

    // action-b should now be a transient breakpoint.
    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getCurrentRun().pausedAtNodeId === 'action-b') {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });

    expect(breakpointSteps).toEqual(['action-a', 'action-b']);

    executor.resolveBreakpoint(executor.runId, 'action-b', 'continue');
    const result = await runPromise;
    expect(result.status).toBe('completed');
    await eventBus.stop();
  });

  test('resume_all clears remaining breakpoints so run completes without pausing again', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const breakpointSteps: string[] = [];
    eventBus.subscribe('pipeline:step:breakpoint', async (e) => {
      breakpointSteps.push(e.payload.stepId);
    });

    const executor = makeExecutor(['action-a', 'action-b'], eventBus);

    const runPromise = executor.run();

    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getCurrentRun().pausedAtNodeId === 'action-a') {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });

    // resume_all clears action-b from the breakpoint set.
    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');

    const result = await runPromise;
    expect(result.status).toBe('completed');
    // Only action-a paused; action-b was cleared.
    expect(breakpointSteps).toEqual(['action-a']);
    await eventBus.stop();
  });

  test('cancel() while paused unblocks the promise and run status becomes cancelled', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const executor = makeExecutor(['action-a'], eventBus);

    const runPromise = executor.run();

    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getCurrentRun().status === 'paused_at_breakpoint') {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });

    executor.cancel();
    const result = await runPromise;
    expect(result.status).toBe('cancelled');
    await eventBus.stop();
  });

  test('resolveBreakpoint is a no-op for wrong runId', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const executor = makeExecutor(['action-a'], eventBus);
    const runPromise = executor.run();

    await new Promise<void>((resolve) => {
      const poll = setInterval(() => {
        if (executor.getCurrentRun().status === 'paused_at_breakpoint') {
          clearInterval(poll);
          resolve();
        }
      }, 5);
    });

    // Wrong runId — should be a no-op.
    executor.resolveBreakpoint('not-the-right-run-id', 'action-a', 'continue');

    // Run should still be paused.
    expect(executor.getCurrentRun().status).toBe('paused_at_breakpoint');

    // Clean up.
    executor.resolveBreakpoint(executor.runId, 'action-a', 'resume_all');
    await runPromise;
    await eventBus.stop();
  });

  test('run with no breakpoints proceeds normally', async () => {
    const eventBus = makeEventBus();
    await eventBus.start();

    const executor = makeExecutor([], eventBus);
    const result = await executor.run();
    expect(result.status).toBe('completed');
    await eventBus.stop();
  });
});
