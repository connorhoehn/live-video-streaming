// src/applications/pipeline/__tests__/onStop-grace.test.ts
//
// DC-8: validates the grace window in `PipelineModule.onStop()`.
//   - With at least one in-flight run, onStop() awaits the run's terminal
//     emission before tearing down the EventBus, so the
//     `pipeline:run:cancelled` event is delivered to subscribers.
//   - When the grace window elapses with runs still in-flight, onStop()
//     completes anyway (does not block forever) and logs a warning.
//
// Test infrastructure mirrors the other DC-* tests in this directory.

import { describe, test, expect } from '@jest/globals';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { PipelineModule } from '../PipelineModule';
import type { LLMClient, LLMChunk, LLMStreamOptions } from '../LLMClient';
import type { ApplicationModuleContext } from '../../types';
import type { PipelineDefinition, PipelineEventMap } from '../types';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeLocalPubSub(): any {
  const handlers: Map<string, (t: string, p: unknown, m: Record<string, unknown>) => Promise<void>> = new Map();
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

interface TestModuleHandles {
  module: PipelineModule;
  warnings: Array<{ message: string; meta?: unknown }>;
  /** Direct EventBus handle for subscribing to terminal events under test. */
  eventBus: ReturnType<PipelineModule['getEventBus']>;
}

async function makeModule(opts: {
  llmClient: LLMClient;
  onStopGraceMs?: number;
}): Promise<TestModuleHandles> {
  const clusterNodeId = `node-${randomUUID()}`;
  const pubsub = makeLocalPubSub();
  const events = new EventEmitter();
  const warnings: Array<{ message: string; meta?: unknown }> = [];

  const context: ApplicationModuleContext = {
     
    clusterManager: {
      localNodeId: clusterNodeId,
      on: events.on.bind(events),
      off: events.off.bind(events),
      emit: events.emit.bind(events),
    } as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    resourceRegistry: { registerResourceType: () => { /* noop */ }, getResourcesByType: () => [] } as any,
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
    logger: {
      info: () => { /* noop */ },
      warn: (message: string, meta?: unknown) => { warnings.push({ message, meta }); },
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
    llmClient: opts.llmClient,
    onStopGraceMs: opts.onStopGraceMs,
  });

  await module.initialize(context);
  await module.start();
  return { module, warnings, eventBus: module.getEventBus() };
}

/**
 * LLM client that streams slowly — each token is delayed so the run is
 * mid-stream when we cancel via `onStop()`. Honours `AbortSignal` so
 * cancellation reaches the iterator.
 */
function makeSlowLLMClient(perTokenDelayMs: number): LLMClient {
  return {
    stream(_model: string, _system: string, _user: string, opts: LLMStreamOptions = {}): AsyncIterable<LLMChunk> {
      const { signal } = opts;
      return {
        async *[Symbol.asyncIterator]() {
          const tokens = ['hello', ' ', 'world', '!'];
          for (const t of tokens) {
            if (signal?.aborted) {
              throw new DOMException('Aborted', 'AbortError');
            }
            await new Promise<void>((resolve, reject) => {
              const timer = setTimeout(resolve, perTokenDelayMs);
              if (signal) {
                signal.addEventListener(
                  'abort',
                  () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); },
                  { once: true },
                );
              }
            });
            yield { done: false, token: t };
          }
          yield { done: true, response: 'hello world!', tokensIn: 4, tokensOut: 4 };
        },
      };
    },
  };
}

/**
 * LLM client whose stream ignores the AbortSignal and only terminates after
 * a fixed long delay. Used to verify the grace-window timeout path.
 *
 * The pending timer is `unref`'d so it does not keep the Node event loop
 * alive past the test — without that, jest reports an open handle.
 */
function makeStuckLLMClient(stuckMs: number): LLMClient {
  return {
    stream(): AsyncIterable<LLMChunk> {
      return {
        async *[Symbol.asyncIterator]() {
          // Ignore the abort signal — sleep for the full duration to simulate
          // a provider that doesn't honour cancellation.
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, stuckMs);
            // `unref` prevents this timer from keeping the test runner alive.
            (timer as unknown as { unref?: () => void }).unref?.();
          });
          yield { done: true, response: '', tokensIn: 0, tokensOut: 0 };
        },
      };
    },
  };
}

function makeLLMPipeline(): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id: 'pipe-dc8',
    name: 'DC-8 onStop grace',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: [
      { id: 'trigger-1', type: 'trigger', position: { x: 0, y: 0 }, data: { type: 'trigger', triggerType: 'manual' } },
      {
        id: 'llm-1', type: 'llm', position: { x: 100, y: 0 },
        data: { type: 'llm', provider: 'fake', model: 'test-model', systemPrompt: 's', userPromptTemplate: 'u', streaming: true },
      },
    ],
    edges: [{ id: 'e1', source: 'trigger-1', sourceHandle: 'out', target: 'llm-1', targetHandle: 'in' }],
    createdAt: now, updatedAt: now, createdBy: 'test',
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DC-8: PipelineModule.onStop() grace window', () => {
  test('cancellation events are delivered before the EventBus is torn down', async () => {
    const { module, eventBus } = await makeModule({
      llmClient: makeSlowLLMClient(40),
      onStopGraceMs: 2000,
    });

    const cancelledEvents: PipelineEventMap['pipeline:run:cancelled'][] = [];
    eventBus.subscribe('pipeline:run:cancelled', async (event) => {
      cancelledEvents.push(event.payload);
    });

    // Start two runs and let them get into the streaming phase.
    const r1 = await module.createResource({
      applicationData: { definition: makeLLMPipeline(), speedMultiplier: 0.02 },
    });
    const r2 = await module.createResource({
      applicationData: { definition: makeLLMPipeline(), speedMultiplier: 0.02 },
    });

    // Yield a tick so the executor reaches the LLM step.
    await new Promise<void>((r) => setTimeout(r, 60));

    // Stop the module. With the grace window in place, the cancellation
    // events for both runs must be observed before stop() returns.
    await module.stop();

    const cancelledIds = cancelledEvents.map((e) => e.runId).sort();
    const expected = [r1.resourceId, r2.resourceId].sort();
    expect(cancelledIds).toEqual(expected);
  });

  test('grace window elapses cleanly and warns when a run promise is stuck', async () => {
    // Forces the timeout branch of the Promise.race in onStop().
    // The executor's `cancel()` synchronously resolves the run promise via
    // `runPromiseResolve` — which means in normal operation the grace
    // timeout almost never fires. To exercise the defensive timeout branch
    // (and the "still in-flight, logging warning" code path), we substitute
    // the recorded in-flight promise with one that intentionally never
    // resolves. This simulates a hypothetical executor / future async path
    // that ignores `cancel()` long enough to force the graceMs cap.
    const graceMs = 100;
    const { module, warnings } = await makeModule({
      llmClient: makeStuckLLMClient(60_000),
      onStopGraceMs: graceMs,
    });

    const resource = await module.createResource({
      applicationData: { definition: makeLLMPipeline(), speedMultiplier: 0.02 },
    });
    const runId = resource.resourceId;

    // Yield so the run reaches the stuck stream.
    await new Promise<void>((r) => setTimeout(r, 30));

    // Replace the recorded in-flight promise with a never-resolving promise
    // so the grace-window race definitively elects the timeout branch.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const inFlight: Map<string, Promise<void>> = (module as any).inFlightRunPromises;
    expect(inFlight.has(runId)).toBe(true);
    inFlight.set(runId, new Promise<void>(() => { /* never resolves */ }));

    const startedAt = Date.now();
    await module.stop();
    const elapsed = Date.now() - startedAt;

    // stop() must complete in roughly the grace window — a couple of
    // hundred ms of slack covers scheduler jitter and EventBus teardown.
    expect(elapsed).toBeGreaterThanOrEqual(graceMs - 20);
    expect(elapsed).toBeLessThan(graceMs + 1500);

    // And we must have logged a warning identifying the still-in-flight runId.
    const graceWarning = warnings.find((w) => w.message.includes('grace window'));
    expect(graceWarning).toBeDefined();
    expect(graceWarning?.message).toContain(runId);
  });

  test('onStop() completes promptly when there are no in-flight runs', async () => {
    // Sanity check: with an empty active set, onStop() shouldn't wait at all.
    const { module } = await makeModule({
      llmClient: makeSlowLLMClient(10),
      onStopGraceMs: 60_000,
    });

    const startedAt = Date.now();
    await module.stop();
    const elapsed = Date.now() - startedAt;

    // No active runs → no awaiters → no race against the timeout.
    expect(elapsed).toBeLessThan(1000);
  });
});
