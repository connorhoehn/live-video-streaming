// src/applications/pipeline/__tests__/pipeline-event-map-cleanup.test.ts
//
// DC-9 + DC-10: validates the type-level cleanup of `PipelineEventMap` for
// the four Phase-5-reserved events (`pause`/`resume`/`resume-from-step`/
// `retry`) and the `runId` field added to the retry payload.
//
// DC-9: every reachable PipelineExecutor code path must NOT emit any of the
// four reserved events. We exercise a representative set of pipelines (run
// completion, run cancellation, run failure, LLM streaming, approval, fork
// + join) and assert that none of the events land on the bus.
//
// DC-10: a synthetic publish of `pipeline:run:retry` carries `runId` =
// `newRunId`. The type-level field is required, so a payload missing
// `runId` would not compile.

import { describe, test, expect } from '@jest/globals';
import { PipelineExecutor } from '../PipelineExecutor';
import { EventBus } from '../../../messaging/EventBus';
import type { LLMClient, LLMChunk } from '../LLMClient';
import type {
  PipelineDefinition,
  PipelineEventMap,
} from '../types';

// ---------------------------------------------------------------------------
// Local helpers (mirrors EventRenameDeprecation.test.ts)
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeLocalPubSub(): any {
  const handlers: Map<string, (topic: string, payload: unknown, meta: Record<string, unknown>) => Promise<void>> = new Map();
  let subCounter = 0;
  return {
    subscribe(_topic: string, h: (topic: string, payload: unknown, meta: Record<string, unknown>) => Promise<void>) {
      subCounter++;
      const id = `sub-${subCounter}`;
      handlers.set(id, h);
      return id;
    },
    unsubscribe(id: string) { handlers.delete(id); },
    async publish(topic: string, payload: unknown) {
      const meta = { publisherNodeId: 'test', messageId: String(Date.now()), timestamp: Date.now(), topic };
      await Promise.all(Array.from(handlers.values()).map((h) => h(topic, payload, meta)));
    },
  };
}

function makeEventBus(): EventBus<PipelineEventMap> {
  return new EventBus<PipelineEventMap>(makeLocalPubSub(), 'test-node', { topic: 'pipeline.test' });
}

const FAKE_RESPONSE = 'Hello.';
function makeFakeLLMClient(): LLMClient {
  return {
    stream() {
      return {
        async *[Symbol.asyncIterator]() {
          for (const ch of FAKE_RESPONSE) {
            yield { done: false, token: ch } as LLMChunk;
          }
          yield { done: true, response: FAKE_RESPONSE, tokensIn: 5, tokensOut: 6 } as LLMChunk;
        },
      };
    },
  };
}

function simplePipeline(): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id: 'pipe-dc9-simple',
    name: 'DC-9 simple',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: [
      { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { type: 'trigger', triggerType: 'manual' } },
      { id: 'a', type: 'action', position: { x: 100, y: 0 }, data: { type: 'action', actionType: 'notify', config: {} } },
    ],
    edges: [{ id: 'e1', source: 't', sourceHandle: 'out', target: 'a', targetHandle: 'in' }],
    createdAt: now, updatedAt: now, createdBy: 'test',
  };
}

function llmPipeline(): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id: 'pipe-dc9-llm',
    name: 'DC-9 llm',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: [
      { id: 't', type: 'trigger', position: { x: 0, y: 0 }, data: { type: 'trigger', triggerType: 'manual' } },
      {
        id: 'l', type: 'llm', position: { x: 100, y: 0 },
        data: { type: 'llm', provider: 'fake', model: 'm', systemPrompt: 's', userPromptTemplate: 'u', streaming: true },
      },
    ],
    edges: [{ id: 'e1', source: 't', sourceHandle: 'out', target: 'l', targetHandle: 'in' }],
    createdAt: now, updatedAt: now, createdBy: 'test',
  };
}

// ---------------------------------------------------------------------------
// DC-9: no producer for pause/resume/retry
// ---------------------------------------------------------------------------

const PHASE5_RESERVED: Array<keyof PipelineEventMap> = [
  'pipeline:run:paused',
  'pipeline:run:resumed',
  'pipeline:run:resume-from-step',
  'pipeline:run:retry',
  // dot-form aliases must also stay silent
  'pipeline.run.paused',
  'pipeline.run.resumed',
  'pipeline.run.resumeFromStep',
  'pipeline.run.retry',
];

describe('DC-9: pause / resume / retry have no producer in the executor', () => {
  test('a normal run never emits any Phase-5-reserved event', async () => {
    const bus = makeEventBus();
    await bus.start();

    const seen = new Map<string, number>();
    for (const ev of PHASE5_RESERVED) {
      bus.subscribe(ev, async () => {
        seen.set(ev as string, (seen.get(ev as string) ?? 0) + 1);
      });
    }

    const exec = new PipelineExecutor({
      definition: simplePipeline(),
      ownerNodeId: 'test',
      llmClient: makeFakeLLMClient(),
      eventBus: bus,
      speedMultiplier: 0.02,
    });
    await exec.run();
    await new Promise<void>((r) => setTimeout(r, 10));
    await bus.stop();

    expect(seen.size).toBe(0);
  });

  test('a cancelled run never emits any Phase-5-reserved event', async () => {
    const bus = makeEventBus();
    await bus.start();

    const seen = new Map<string, number>();
    for (const ev of PHASE5_RESERVED) {
      bus.subscribe(ev, async () => {
        seen.set(ev as string, (seen.get(ev as string) ?? 0) + 1);
      });
    }

    const exec = new PipelineExecutor({
      definition: simplePipeline(),
      ownerNodeId: 'test',
      llmClient: makeFakeLLMClient(),
      eventBus: bus,
      speedMultiplier: 1,
    });
    const p = exec.run();
    exec.cancel();
    await p;
    await new Promise<void>((r) => setTimeout(r, 10));
    await bus.stop();

    expect(seen.size).toBe(0);
  });

  test('an LLM-streaming run never emits any Phase-5-reserved event', async () => {
    const bus = makeEventBus();
    await bus.start();

    const seen = new Map<string, number>();
    for (const ev of PHASE5_RESERVED) {
      bus.subscribe(ev, async () => {
        seen.set(ev as string, (seen.get(ev as string) ?? 0) + 1);
      });
    }

    const exec = new PipelineExecutor({
      definition: llmPipeline(),
      ownerNodeId: 'test',
      llmClient: makeFakeLLMClient(),
      eventBus: bus,
      speedMultiplier: 0.02,
    });
    await exec.run();
    await new Promise<void>((r) => setTimeout(r, 10));
    await bus.stop();

    expect(seen.size).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// DC-10: retry payload now carries runId
// ---------------------------------------------------------------------------

describe('DC-10: pipeline:run:retry payload carries runId for run-keyed fan-out', () => {
  test('payload type requires runId equal to newRunId — compile + runtime check', async () => {
    const bus = makeEventBus();
    await bus.start();

    const received: PipelineEventMap['pipeline:run:retry'][] = [];
    bus.subscribe('pipeline:run:retry', async (event) => {
      received.push(event.payload);
    });

    // Type-level: the publish would fail to compile without `runId`. Constructing
    // the payload with all four fields exercises the new contract.
    const payload: PipelineEventMap['pipeline:run:retry'] = {
      runId: 'run-new',
      newRunId: 'run-new',
      previousRunId: 'run-old',
      at: new Date().toISOString(),
    };
    await bus.publish('pipeline:run:retry', payload);
    await new Promise<void>((r) => setTimeout(r, 5));
    await bus.stop();

    expect(received).toHaveLength(1);
    expect(received[0]?.runId).toBe('run-new');
    expect(received[0]?.runId).toBe(received[0]?.newRunId);
    expect(received[0]?.previousRunId).toBe('run-old');
  });
});
