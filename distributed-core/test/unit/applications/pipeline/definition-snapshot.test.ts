/**
 * Unit test for pipeline definition snapshot feature (task #2012).
 *
 * Verifies that when a pipeline run is created, the full PipelineDefinition
 * is captured in `pipelineDefinitionSnapshot`, enabling retry/replay using
 * the exact graph even if the pipeline has been edited since execution.
 */

import { describe, test, expect } from '@jest/globals';
import { randomUUID } from 'crypto';
import { PipelineExecutor } from '../../../../src/applications/pipeline/PipelineExecutor';
import { EventBus } from '../../../../src/messaging/EventBus';
import type {
  PipelineDefinition,
  PipelineEventMap,
  PipelineNode,
  PipelineEdge,
  TriggerNodeData,
  TransformNodeData,
} from '../../../../src/applications/pipeline/types';

// ---------------------------------------------------------------------------
// Test helpers
// ---------------------------------------------------------------------------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function makeLocalPubSub(): any {
  const handlers: Map<string, (topic: string, payload: unknown, meta: Record<string, unknown>) => Promise<void>> = new Map();
  let seq = 0;
  return {
    subscribe(_t: string, h: (topic: string, payload: unknown, meta: Record<string, unknown>) => Promise<void>) {
      const id = `sub-${++seq}`;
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

function buildPipeline(nodes: PipelineNode[], edges: PipelineEdge[]): PipelineDefinition {
  const now = new Date().toISOString();
  return {
    id: `pipe-${randomUUID()}`,
    name: 'snapshot-test',
    description: 'Test pipeline for definition snapshot',
    version: 1,
    status: 'published',
    publishedVersion: 1,
    nodes,
    edges,
    createdAt: now,
    updatedAt: now,
    createdBy: 'test',
  };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('Pipeline definition snapshot (task #2012)', () => {
  test('PipelineRun includes pipelineDefinitionSnapshot field', async () => {
    const bus = makeEventBus();

    const triggerData: TriggerNodeData = { type: 'trigger', triggerType: 'manual' };
    const transformData: TransformNodeData = {
      type: 'transform',
      transformType: 'javascript',
      expression: 'return { result: 42 };',
    };

    const nodes: PipelineNode[] = [
      { id: 'trigger-1', type: 'trigger', position: { x: 0, y: 0 }, data: triggerData },
      { id: 'transform-1', type: 'transform', position: { x: 200, y: 0 }, data: transformData },
    ];

    const edges: PipelineEdge[] = [
      { id: 'e1', source: 'trigger-1', sourceHandle: 'out', target: 'transform-1', targetHandle: 'in' },
    ];

    const definition = buildPipeline(nodes, edges);

    const executor = new PipelineExecutor({
      definition,
      triggerPayload: {},
      eventBus: bus,
      ownerNodeId: 'test-node',
      llmClient: null as any,
    });

    const run = executor.getCurrentRun();

    // Verify snapshot is populated
    expect(run.pipelineDefinitionSnapshot).toBeDefined();
    expect(run.pipelineDefinitionSnapshot).not.toBeNull();

    // Verify snapshot is a deep copy, not a reference
    expect(run.pipelineDefinitionSnapshot).not.toBe(definition);

    // Verify snapshot contains all key fields
    expect(run.pipelineDefinitionSnapshot!.id).toBe(definition.id);
    expect(run.pipelineDefinitionSnapshot!.name).toBe(definition.name);
    expect(run.pipelineDefinitionSnapshot!.description).toBe(definition.description);
    expect(run.pipelineDefinitionSnapshot!.version).toBe(definition.version);

    // Verify nodes and edges are captured
    expect(run.pipelineDefinitionSnapshot!.nodes).toHaveLength(2);
    expect(run.pipelineDefinitionSnapshot!.edges).toHaveLength(1);

    // Verify deep equality with original definition
    expect(run.pipelineDefinitionSnapshot).toEqual(definition);
  });

  test('snapshot is immutable — modifying definition does not affect snapshot', async () => {
    const bus = makeEventBus();

    const triggerData: TriggerNodeData = { type: 'trigger', triggerType: 'manual' };
    const nodes: PipelineNode[] = [
      { id: 'trigger-1', type: 'trigger', position: { x: 0, y: 0 }, data: triggerData },
    ];

    const definition = buildPipeline(nodes, []);

    const executor = new PipelineExecutor({
      definition,
      triggerPayload: {},
      eventBus: bus,
      ownerNodeId: 'test-node',
      llmClient: null as any,
    });

    const run = executor.getCurrentRun();

    const originalNodeCount = run.pipelineDefinitionSnapshot!.nodes.length;

    // Modify the original definition
    definition.name = 'Modified Name';
    definition.nodes.push({
      id: 'new-node',
      type: 'transform',
      position: { x: 300, y: 0 },
      data: { type: 'transform', transformType: 'javascript', expression: 'return {};' },
    });

    // Snapshot should remain unchanged
    expect(run.pipelineDefinitionSnapshot!.name).toBe('snapshot-test');
    expect(run.pipelineDefinitionSnapshot!.nodes).toHaveLength(originalNodeCount);
  });
});
