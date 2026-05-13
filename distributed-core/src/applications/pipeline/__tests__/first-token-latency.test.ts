// src/applications/pipeline/__tests__/first-token-latency.test.ts
//
// DC-14: validates the first-token-latency observability surface.
//   - `pipeline:llm:stream:opened` fires once per LLM step at `for await` entry.
//   - It precedes the first `pipeline:llm:token` event for the same stepId.
//   - `StepExecution.llm.firstTokenLatencyMs` is populated on the run snapshot
//     when at least one token was received.
//   - The deprecated dot-form `pipeline.llm.stream.opened` is dual-emitted.

import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { PipelineExecutor } from '../PipelineExecutor';
import { EventBus } from '../../../messaging/EventBus';
import type { LLMClient, LLMChunk } from '../LLMClient';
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

function makeBus(): EventBus<PipelineEventMap> {
  return new EventBus<PipelineEventMap>(makeLocalPubSub(), 'test-node', { topic: 'pipeline.test' });
}

/**
 * LLM client that delays before yielding the first token, so the latency
 * window is observable. ~25 ms is plenty above scheduler jitter while
 * keeping the test fast.
 */
function makeDelayedLLMClient(firstTokenDelayMs: number): LLMClient {
  return {
    stream() {
      return {
        async *[Symbol.asyncIterator]() {
          await new Promise<void>((r) => setTimeout(r, firstTokenDelayMs));
          yield { done: false, token: 'hello' } as LLMChunk;
          yield { done: false, token: ' ' } as LLMChunk;
          yield { done: false, token: 'world' } as LLMChunk;
          yield { done: true, response: 'hello world', tokensIn: 3, tokensOut: 3 } as LLMChunk;
        },
      };
    },
  };
}

function makeLLMPipeline(): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id: 'pipe-dc14',
    name: 'DC-14 first-token-latency',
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

describe('DC-14: pipeline:llm:stream:opened + firstTokenLatencyMs', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('stream:opened fires once per LLM step before the first token', async () => {
    const bus = makeBus();
    await bus.start();

    const opened: PipelineEventMap['pipeline:llm:stream:opened'][] = [];
    const tokens: PipelineEventMap['pipeline:llm:token'][] = [];
    let firstOpenedAtMs: number | null = null;
    let firstTokenAtMs: number | null = null;

    bus.subscribe('pipeline:llm:stream:opened', async (event) => {
      opened.push(event.payload);
      if (firstOpenedAtMs === null) firstOpenedAtMs = Date.parse(event.payload.openedAt);
    });
    bus.subscribe('pipeline:llm:token', async (event) => {
      tokens.push(event.payload);
      if (firstTokenAtMs === null) firstTokenAtMs = Date.parse(event.payload.at);
    });

    const exec = new PipelineExecutor({
      definition: makeLLMPipeline(),
      ownerNodeId: 'test',
      llmClient: makeDelayedLLMClient(25),
      eventBus: bus,
      speedMultiplier: 0.02,
    });
    const runPromise = exec.run();
    await jest.advanceTimersByTimeAsync(35);
    await runPromise;
    await bus.stop();

    expect(opened).toHaveLength(1);
    expect(opened[0]?.stepId).toBe('llm-1');
    expect(opened[0]?.model).toBe('test-model');
    expect(typeof opened[0]?.openedAt).toBe('string');

    // stream:opened must precede the first token chronologically.
    expect(tokens.length).toBeGreaterThan(0);
    expect(firstOpenedAtMs).not.toBeNull();
    expect(firstTokenAtMs).not.toBeNull();
    // openedAt is a wall-clock timestamp at for-await entry; the first token
    // arrives strictly after the simulated delay.
    expect(firstTokenAtMs!).toBeGreaterThanOrEqual(firstOpenedAtMs!);
  });

  test('deprecated dot-form pipeline.llm.stream.opened is dual-emitted', async () => {
    const bus = makeBus();
    await bus.start();

    const canonical: unknown[] = [];
    const deprecated: unknown[] = [];
    bus.subscribe('pipeline:llm:stream:opened', async (e) => { canonical.push(e.payload); });
    bus.subscribe('pipeline.llm.stream.opened', async (e) => { deprecated.push(e.payload); });

    const exec = new PipelineExecutor({
      definition: makeLLMPipeline(),
      ownerNodeId: 'test',
      llmClient: makeDelayedLLMClient(5),
      eventBus: bus,
      speedMultiplier: 0.02,
    });
    const runPromise = exec.run();
    await jest.advanceTimersByTimeAsync(15);
    await runPromise;
    await bus.stop();

    expect(canonical).toHaveLength(1);
    expect(deprecated).toHaveLength(1);
    expect(deprecated[0]).toEqual(canonical[0]);
  });

  test('StepExecution.llm.firstTokenLatencyMs is populated on the run snapshot', async () => {
    const bus = makeBus();
    await bus.start();

    const exec = new PipelineExecutor({
      definition: makeLLMPipeline(),
      ownerNodeId: 'test',
      llmClient: makeDelayedLLMClient(20),
      eventBus: bus,
      speedMultiplier: 0.02,
    });
    const runPromise = exec.run();
    await jest.advanceTimersByTimeAsync(30);
    await runPromise;
    await bus.stop();

    const run = exec.getCurrentRun();
    const llmStep = run.steps['llm-1'];
    expect(llmStep).toBeDefined();
    expect(llmStep?.llm).toBeDefined();
    expect(typeof llmStep?.llm?.firstTokenLatencyMs).toBe('number');
    // Latency must be non-negative; we delayed ~20ms so allow generous slack.
    expect(llmStep?.llm?.firstTokenLatencyMs ?? -1).toBeGreaterThanOrEqual(0);
  });
});
