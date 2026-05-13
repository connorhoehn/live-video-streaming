// src/applications/pipeline/__tests__/orphan-router-query.test.ts
//
// DC-4: validates that `PipelineModule.handleOrphanedNodeRuns` queries the
// resource registry (instead of the local `completedRuns` map) and that the
// emitted `pipeline:run:reassigned` event carries the actual new owner —
// not the departed-node-as-self placeholder that the prior implementation
// shipped.

import { describe, test, expect, jest, beforeEach, afterEach } from '@jest/globals';
import { randomUUID } from 'crypto';
import { EventEmitter } from 'events';
import { PipelineModule } from '../PipelineModule';
import { FixtureLLMClient } from '../LLMClient';
import type { ApplicationModuleContext } from '../../types';
import type { PipelineEventMap } from '../types';

// ---------------------------------------------------------------------------
// Stubs
// ---------------------------------------------------------------------------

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

// ---------------------------------------------------------------------------
// Module factory with injectable resourceRegistry / clusterManager stubs
// ---------------------------------------------------------------------------

interface FakeResource {
  resourceId: string;
  resourceType: string;
  nodeId: string;
}

interface ModuleHarness {
  module: PipelineModule;
  events: EventEmitter;
  registryCalls: string[];
  stop: () => Promise<void>;
}

async function makeModule(opts: {
  localNodeId: string;
  aliveNodeIds: string[];
  /** Resources reported by `resourceRegistry.getResourcesByNode(nodeId)`. */
  resourcesByNode: Map<string, FakeResource[]>;
}): Promise<ModuleHarness> {
  const pubsub = makeLocalPubSub();
  const events = new EventEmitter();
  const registryCalls: string[] = [];

  const context: ApplicationModuleContext = {
     
    clusterManager: {
      localNodeId: opts.localNodeId,
      on: events.on.bind(events),
      off: events.off.bind(events),
      emit: events.emit.bind(events),
      getAliveMembers: () => opts.aliveNodeIds.map((id) => ({ id, status: 'ALIVE' })),
    } as any,
     
    resourceRegistry: {
      registerResourceType: () => { /* noop */ },
      getResourcesByType: () => [],
      getResourcesByNode: (nodeId: string) => {
        registryCalls.push(nodeId);
        return opts.resourcesByNode.get(nodeId) ?? [];
      },
    } as any,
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
  return {
    module,
    events,
    registryCalls,
    stop: async () => {
      await module.stop();
    },
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('DC-4: PipelineModule orphan-handling rewrite', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('queries resourceRegistry.getResourcesByNode for the departed node', async () => {
    const local = `local-${randomUUID()}`;
    const departed = `departed-${randomUUID()}`;
    const peer = `peer-${randomUUID()}`;

    const orphan: FakeResource = {
      resourceId: 'run-orphan-1',
      resourceType: 'pipeline-run',
      nodeId: departed,
    };

    const harness = await makeModule({
      localNodeId: local,
      aliveNodeIds: [local, peer],
      resourcesByNode: new Map([[departed, [orphan]]]),
    });

    try {
      const reassignedEvents: PipelineEventMap['pipeline:run:reassigned'][] = [];
      const orphanedEvents: PipelineEventMap['pipeline:run:orphaned'][] = [];
      harness.module.getEventBus().subscribe('pipeline:run:reassigned', async (e) => {
        reassignedEvents.push(e.payload);
      });
      harness.module.getEventBus().subscribe('pipeline:run:orphaned', async (e) => {
        orphanedEvents.push(e.payload);
      });

      // Trigger the cluster-manager event the module subscribes to.
      harness.events.emit('member-left', departed);

      // Allow the async handler to flush.
      await jest.advanceTimersByTimeAsync(50);

      // 1. Registry was queried for the departed node.
      expect(harness.registryCalls).toContain(departed);

      // 2. Orphan event fired with the correct previousOwner.
      expect(orphanedEvents.length).toBe(1);
      expect(orphanedEvents[0]?.runId).toBe('run-orphan-1');
      expect(orphanedEvents[0]?.previousOwner).toBe(departed);

      // 3. Reassigned event carries a real new owner — NOT the departed node.
      expect(reassignedEvents.length).toBe(1);
      expect(reassignedEvents[0]?.runId).toBe('run-orphan-1');
      expect(reassignedEvents[0]?.from).toBe(departed);
      expect(reassignedEvents[0]?.to).not.toBe(departed);
      // The new owner must be one of the surviving alive members.
      expect([local, peer]).toContain(reassignedEvents[0]?.to);
    } finally {
      await harness.stop();
    }
  });

  test('only pipeline-run resources are reassigned (other resourceTypes are ignored)', async () => {
    const local = `local-${randomUUID()}`;
    const departed = `departed-${randomUUID()}`;

    const harness = await makeModule({
      localNodeId: local,
      aliveNodeIds: [local],
      resourcesByNode: new Map([
        [
          departed,
          [
            { resourceId: 'pipeline-1', resourceType: 'pipeline-run', nodeId: departed },
            { resourceId: 'connection-1', resourceType: 'connection', nodeId: departed },
            { resourceId: 'pipeline-2', resourceType: 'pipeline-run', nodeId: departed },
          ],
        ],
      ]),
    });

    try {
      const reassignedRunIds: string[] = [];
      harness.module.getEventBus().subscribe('pipeline:run:reassigned', async (e) => {
        reassignedRunIds.push(e.payload.runId);
      });

      harness.events.emit('member-left', departed);
      await jest.advanceTimersByTimeAsync(50);

      expect(reassignedRunIds.sort()).toEqual(['pipeline-1', 'pipeline-2']);
    } finally {
      await harness.stop();
    }
  });

  test('no-op when the departed node owned no pipeline-run resources', async () => {
    const local = `local-${randomUUID()}`;
    const departed = `departed-${randomUUID()}`;

    const harness = await makeModule({
      localNodeId: local,
      aliveNodeIds: [local],
      resourcesByNode: new Map(), // empty — registry returns []
    });

    try {
      const events: string[] = [];
      harness.module.getEventBus().subscribe('pipeline:run:orphaned', async () => {
        events.push('orphaned');
      });
      harness.module.getEventBus().subscribe('pipeline:run:reassigned', async () => {
        events.push('reassigned');
      });

      harness.events.emit('member-left', departed);
      await jest.advanceTimersByTimeAsync(50);

      expect(events).toEqual([]);
      // Registry is still consulted (so the query happens) but no events fire.
      expect(harness.registryCalls).toContain(departed);
    } finally {
      await harness.stop();
    }
  });
});
