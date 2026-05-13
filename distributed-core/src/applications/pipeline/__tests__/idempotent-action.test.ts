// src/applications/pipeline/__tests__/idempotent-action.test.ts
//
// Tests for IdempotentProducer-gated action dispatch (hub#1286).

import { describe, test, expect, jest } from '@jest/globals';
import { PipelineExecutor } from '../PipelineExecutor';
import { EventBus } from '../../../messaging/EventBus';
import type { LLMClient, LLMChunk } from '../LLMClient';
import type {
  ActionNodeData,
  PipelineDefinition,
  PipelineEventMap,
  TriggerNodeData,
} from '../types';

// ---------------------------------------------------------------------------
// Helpers — minimal in-process pubsub stub (same as contract test pattern)
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeLocalPubSub(): any {
  const handlers: Map<string, (topic: string, payload: unknown, meta: Record<string, unknown>) => Promise<void>> = new Map();
  let subCounter = 0;
  return {
    subscribe(_topic: string, h: (topic: string, payload: unknown, meta: Record<string, unknown>) => Promise<void>) {
      subCounter++;
      const id = `sub-local-${subCounter}`;
      handlers.set(id, h);
      return id;
    },
    unsubscribe(id: string) { handlers.delete(id); },
    async publish(topic: string, payload: unknown) {
      const meta = { publisherNodeId: 'test-node', messageId: String(Date.now()), timestamp: Date.now(), topic };
      await Promise.all(Array.from(handlers.values()).map((h) => h(topic, payload, meta)));
    },
  };
}

function makeEventBus(): EventBus<PipelineEventMap> {
  return new EventBus<PipelineEventMap>(makeLocalPubSub(), 'test-node', { topic: 'pipeline.test' });
}

function makeFakeLLMClient(): LLMClient {
  return {
    stream(_model, _system, _user, _opts) {
      return {
        async *[Symbol.asyncIterator](): AsyncIterator<LLMChunk> {
          yield { done: true, response: 'ok', tokensIn: 1, tokensOut: 1 };
        },
      };
    },
  };
}

function makeDefinition(actionData: ActionNodeData): PipelineDefinition {
  const trigger: TriggerNodeData = { type: 'trigger', triggerType: 'manual' };
  return {
    id: 'test-idempotent',
    name: 'Idempotency test',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: [
      { id: 'n-trigger', type: 'trigger', position: { x: 0, y: 0 }, data: trigger },
      { id: 'n-action',  type: 'action',  position: { x: 100, y: 0 }, data: actionData },
    ],
    edges: [
      { id: 'e1', source: 'n-trigger', sourceHandle: 'out', target: 'n-action', targetHandle: 'in' },
    ],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    createdBy: 'test',
  };
}

function makeExecutor(definition: PipelineDefinition): PipelineExecutor {
  return new PipelineExecutor({
    definition,
    ownerNodeId: 'test-node',
    llmClient: makeFakeLLMClient(),
    eventBus: makeEventBus(),
    speedMultiplier: 0.001,
  });
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('IdempotentProducer wiring — action dedup (hub#1286)', () => {
  test('action without idempotencyMode runs normally (no dedup marker)', async () => {
    const actionData: ActionNodeData = {
      type: 'action',
      actionType: 'notify',
      config: { userId: 'u1', message: 'hello' },
    };
    const run = await makeExecutor(makeDefinition(actionData)).run();
    expect(run.status).toBe('completed');
    const output = run.steps['n-action']?.output as Record<string, unknown>;
    expect(output?.deduped).toBeUndefined();
  });

  test('per-step: first run dispatches normally (not deduped)', async () => {
    const actionData: ActionNodeData = {
      type: 'action',
      actionType: 'notify',
      config: { userId: 'u1', message: 'hello' },
      idempotencyMode: 'per-step',
    };
    const run = await makeExecutor(makeDefinition(actionData)).run();
    expect(run.status).toBe('completed');
    const output = run.steps['n-action']?.output as Record<string, unknown>;
    // First pass — not deduped
    expect(output?.deduped).toBeUndefined();
    expect(output?.ok).toBe(true);
  });

  test('per-step: separate executors have separate dedup scopes (different runIds)', async () => {
    const actionData: ActionNodeData = {
      type: 'action',
      actionType: 'notify',
      config: { userId: 'u1', message: 'hello' },
      idempotencyMode: 'per-step',
    };
    const def = makeDefinition(actionData);
    const run1 = await makeExecutor(def).run();
    const run2 = await makeExecutor(def).run();
    // Different runIds → different dedup keys → neither is deduped
    expect(run1.status).toBe('completed');
    expect(run2.status).toBe('completed');
    const o1 = run1.steps['n-action']?.output as Record<string, unknown>;
    const o2 = run2.steps['n-action']?.output as Record<string, unknown>;
    expect(o1?.deduped).toBeUndefined();
    expect(o2?.deduped).toBeUndefined();
  });

  test('per-attempt: succeeds on first attempt; subsequent attempts use different keys', async () => {
    const actionData: ActionNodeData = {
      type: 'action',
      actionType: 'notify',
      config: { userId: 'u1', message: 'hello' },
      idempotencyMode: 'per-attempt',
      retryPolicy: { maxAttempts: 2, backoffMs: 1, backoffMultiplier: 1 },
    };
    const run = await makeExecutor(makeDefinition(actionData)).run();
    expect(run.status).toBe('completed');
    // First attempt succeeds; no retry needed
    const output = run.steps['n-action']?.output as Record<string, unknown>;
    expect(output?.deduped).toBeUndefined();
  });

  test('webhook with per-step idempotencyMode passes Idempotency-Key header', async () => {
    const fetchCalls: RequestInit[] = [];
    const origFetch = global.fetch;
    global.fetch = jest.fn((_url: unknown, init?: RequestInit) => {
      fetchCalls.push(init ?? {});
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve('{"ok":true}'),
        headers: { get: (_name: string) => 'application/json' },
      } as unknown as Response);
    }) as typeof fetch;

    try {
      const actionData: ActionNodeData = {
        type: 'action',
        actionType: 'webhook',
        config: { url: 'https://example.com/hook', method: 'POST', body: { x: 1 } },
        idempotencyMode: 'per-step',
      };
      const run = await makeExecutor(makeDefinition(actionData)).run();
      expect(run.status).toBe('completed');

      expect(fetchCalls.length).toBeGreaterThan(0);
      const headers = fetchCalls[0]?.headers as Record<string, string> | undefined;
      expect(headers?.['Idempotency-Key']).toBeDefined();
      // Key format: {runId}:{nodeId} — should contain the node id
      expect(headers!['Idempotency-Key']).toContain('n-action');
    } finally {
      global.fetch = origFetch;
    }
  });

  test('webhook without idempotencyMode does not set Idempotency-Key header', async () => {
    const fetchCalls: RequestInit[] = [];
    const origFetch = global.fetch;
    global.fetch = jest.fn((_url: unknown, init?: RequestInit) => {
      fetchCalls.push(init ?? {});
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: 'OK',
        text: () => Promise.resolve('{}'),
        headers: { get: (_name: string) => 'application/json' },
      } as unknown as Response);
    }) as typeof fetch;

    try {
      const actionData: ActionNodeData = {
        type: 'action',
        actionType: 'webhook',
        config: { url: 'https://example.com/hook', method: 'POST' },
      };
      await makeExecutor(makeDefinition(actionData)).run();
      const headers = fetchCalls[0]?.headers as Record<string, string> | undefined;
      expect(headers?.['Idempotency-Key']).toBeUndefined();
    } finally {
      global.fetch = origFetch;
    }
  });
});
