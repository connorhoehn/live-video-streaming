// src/applications/pipeline/__tests__/awaitRun.test.ts
//
// DC-5: validates `PipelineModule.awaitRun(runId)`.
//   - Resolves with `PipelineRunResult` when the run reaches `completed`.
//   - Rejects when the run reaches `failed`.
//   - Resolves immediately when the runId is already terminal.
//   - Throws `EntityNotFoundError` for unknown runIds.
//
// We exercise the module directly (rather than just the executor) so the
// `awaitRun` ↔ executor wiring (registerAwaiter / resolveAwaiter) is
// covered end-to-end.

import { describe, test, expect } from '@jest/globals';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { PipelineModule } from '../PipelineModule';
import { FixtureLLMClient } from '../LLMClient';
import { EntityNotFoundError } from '../../../common/errors';
import type { ApplicationModuleContext } from '../../types';
import type { PipelineDefinition, PipelineRunResult } from '../types';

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

async function makeModule(): Promise<{ module: PipelineModule; stop: () => Promise<void> }> {
  const clusterNodeId = `node-${randomUUID()}`;
  const pubsub = makeLocalPubSub();
  const events = new EventEmitter();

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
    logger: { info: () => { /* noop */ }, warn: () => { /* noop */ }, error: () => { /* noop */ }, debug: () => { /* noop */ } },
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
  return { module, stop: async () => { await module.stop(); } };
}

// Trivial trigger-only pipeline that completes successfully.
function makeTrivialPipeline(): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id: 'pipe-dc5',
    name: 'DC-5 awaitRun',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: [
      { id: 'trigger-1', type: 'trigger', position: { x: 0, y: 0 }, data: { type: 'trigger', triggerType: 'manual' } },
    ],
    edges: [],
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
  };
}

// Pipeline with no trigger node — fails immediately.
function makeNoTriggerPipeline(): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id: 'pipe-dc5-fail',
    name: 'DC-5 awaitRun fail',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes: [
      // No trigger node — executor.run() emits pipeline:run:failed.
      { id: 'transform-1', type: 'transform', position: { x: 0, y: 0 }, data: { type: 'transform', transformType: 'jsonpath', expression: '$.foo' } },
    ],
    edges: [],
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DC-5: PipelineModule.awaitRun(runId)', () => {
  test('resolves with PipelineRunResult on completion', async () => {
    const { module, stop } = await makeModule();
    try {
      const resource = await module.createResource({
        applicationData: {
          definition: makeTrivialPipeline(),
          speedMultiplier: 0.02,
        },
      });
      const runId = resource.resourceId;

      const result: PipelineRunResult = await module.awaitRun(runId);
      expect(result.id).toBe(runId);
      expect(result.status).toBe('completed');
      expect(result.completedAt).toBeDefined();
    } finally {
      await stop();
    }
  });

  test('rejects when the run fails', async () => {
    const { module, stop } = await makeModule();
    try {
      const resource = await module.createResource({
        applicationData: {
          definition: makeNoTriggerPipeline(),
          speedMultiplier: 0.02,
        },
      });
      const runId = resource.resourceId;

      await expect(module.awaitRun(runId)).rejects.toThrow();

      // After the rejection, the cached terminal-status entry should still be
      // queryable: a second awaitRun must reject with the same error shape
      // synchronously-ish (next microtask) without re-running anything.
      await expect(module.awaitRun(runId)).rejects.toThrow();
    } finally {
      await stop();
    }
  });

  test('resolves immediately when the runId is already terminal (cached)', async () => {
    const { module, stop } = await makeModule();
    try {
      const resource = await module.createResource({
        applicationData: {
          definition: makeTrivialPipeline(),
          speedMultiplier: 0.02,
        },
      });
      const runId = resource.resourceId;

      // First wait — settles via in-flight awaiter.
      const first = await module.awaitRun(runId);
      expect(first.status).toBe('completed');

      // Second wait — must hit the terminalRunResults cache, not the
      // executor (which has been removed from activeExecutors).
      const second = await module.awaitRun(runId);
      expect(second.id).toBe(runId);
      expect(second.status).toBe('completed');
    } finally {
      await stop();
    }
  });

  test('throws EntityNotFoundError for unknown runId', async () => {
    const { module, stop } = await makeModule();
    try {
      await expect(module.awaitRun('does-not-exist')).rejects.toBeInstanceOf(EntityNotFoundError);
    } finally {
      await stop();
    }
  });

  test('multiple concurrent awaitRun callers all settle on completion', async () => {
    const { module, stop } = await makeModule();
    try {
      const resource = await module.createResource({
        applicationData: {
          definition: makeTrivialPipeline(),
          speedMultiplier: 0.02,
        },
      });
      const runId = resource.resourceId;

      // Two parallel awaiters registered before the run terminates — both
      // must resolve with the same PipelineRunResult.
      const [a, b] = await Promise.all([module.awaitRun(runId), module.awaitRun(runId)]);
      expect(a.status).toBe('completed');
      expect(b.status).toBe('completed');
      expect(a.id).toBe(b.id);
    } finally {
      await stop();
    }
  });
});
