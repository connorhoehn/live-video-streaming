// src/applications/pipeline/__tests__/getHistory-availability.test.ts
//
// DC-12: validates the discriminator method `PipelineModule.isHistoryAvailable()`.
//   - Returns `false` when no `walFilePath` was supplied at construction.
//   - Returns `true` when `walFilePath` was supplied.
// In both cases `getHistory()` continues to return `[]` for an unknown runId
// (no event lookup match) — `isHistoryAvailable()` is the additive
// disambiguator for "WAL not configured" vs "WAL configured, no events
// for this run".

import * as os from 'os';
import * as path from 'path';
import { describe, test, expect } from '@jest/globals';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { PipelineModule } from '../PipelineModule';
import { FixtureLLMClient } from '../LLMClient';
import type { ApplicationModuleContext } from '../../types';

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

function tempWalPath(): string {
  return path.join(os.tmpdir(), `pipeline-dc12-${randomUUID()}.wal`);
}

async function makeModule(walFilePath?: string): Promise<{ module: PipelineModule; stop: () => Promise<void> }> {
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
    walFilePath,
  });

  await module.initialize(context);
  await module.start();
  return { module, stop: async () => { await module.stop(); } };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DC-12: PipelineModule.isHistoryAvailable()', () => {
  test('returns false when no walFilePath was supplied', async () => {
    const { module, stop } = await makeModule(/* no walFilePath */);
    try {
      expect(module.isHistoryAvailable()).toBe(false);
      // Behavior contract: getHistory still returns [].
      const events = await module.getHistory('any-run');
      expect(events).toEqual([]);
    } finally {
      await stop();
    }
  });

  test('returns true when walFilePath was supplied', async () => {
    const wal = tempWalPath();
    const { module, stop } = await makeModule(wal);
    try {
      expect(module.isHistoryAvailable()).toBe(true);
      // Even with WAL configured, an unknown runId yields no matching events.
      const events = await module.getHistory('non-existent-run');
      expect(events).toEqual([]);
    } finally {
      await stop();
    }
  });
});
