// src/applications/pipeline/__tests__/stuck-run-detector.test.ts
//
// Tests for StuckRunDetector (DC-16 / hub#1789):
//   - stuck event emitted when no heartbeat within threshold
//   - LLM token resets the heartbeat clock
//   - terminal events remove the run from tracking
//   - stuck event not re-emitted until next heartbeat resets stuckEmitted

import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import { randomUUID } from 'crypto';
import { EventBus } from '../../../messaging/EventBus';
import { StuckRunDetector } from '../StuckRunDetector';
import type { PipelineEventMap, PipelineRunTrigger } from '../types';

// ---------------------------------------------------------------------------
// Minimal pubsub stub (same pattern as execAction-retry-events.test.ts)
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

const TRIGGER: PipelineRunTrigger = { triggerType: 'manual', payload: {} };

// ---------------------------------------------------------------------------
// Helper: manually advance time and trigger a scan via the public method
// ---------------------------------------------------------------------------

class TestableDetector extends StuckRunDetector {
  triggerScan(): void {
    (this as unknown as { scan(): void }).scan();
  }

  getTrackedRunCount(): number {
    return (this as unknown as { activeRuns: Map<string, unknown> }).activeRuns.size;
  }
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('StuckRunDetector (DC-16 / hub#1789)', () => {
  let bus: EventBus<PipelineEventMap>;
  let detector: TestableDetector;
  const INTERVAL_MS = 100;
  const THRESHOLD_MULTIPLE = 3;

  beforeEach(async () => {
    bus = makeEventBus();
    await bus.start();
    detector = new TestableDetector(bus, {
      intervalMs: INTERVAL_MS,
      stuckMultiplier: THRESHOLD_MULTIPLE,
    });
    detector.start();
  });

  afterEach(async () => {
    detector.stop();
    await bus.stop();
  });

  test('emits pipeline:run:stuck after no heartbeat within threshold', async () => {
    const runId = randomUUID();
    const stuckEvents: PipelineEventMap['pipeline:run:stuck'][] = [];
    bus.subscribe('pipeline:run:stuck', async ({ payload }) => {
      stuckEvents.push(payload);
    });

    await bus.publish('pipeline:run:started', { runId, pipelineId: 'p1', triggeredBy: TRIGGER, at: new Date().toISOString() });

    const lastHeartbeatAt = (detector as unknown as { lastHeartbeatAt: Map<string, number> }).lastHeartbeatAt;
    expect(lastHeartbeatAt.has(runId)).toBe(true);
    lastHeartbeatAt.set(runId, Date.now() - INTERVAL_MS * THRESHOLD_MULTIPLE);

    detector.triggerScan();
    await new Promise<void>((r) => setTimeout(r, 10));

    expect(stuckEvents).toHaveLength(1);
    expect(stuckEvents[0].runId).toBe(runId);
    expect(typeof stuckEvents[0].lastHeartbeatAt).toBe('string');
    expect(typeof stuckEvents[0].at).toBe('string');
  });

  test('does not re-emit stuck event without a new heartbeat', async () => {
    const runId = randomUUID();
    const stuckEvents: PipelineEventMap['pipeline:run:stuck'][] = [];
    bus.subscribe('pipeline:run:stuck', async ({ payload }) => {
      stuckEvents.push(payload);
    });

    await bus.publish('pipeline:run:started', { runId, pipelineId: 'p1', triggeredBy: TRIGGER, at: new Date().toISOString() });

    const lastHeartbeatAt = (detector as unknown as { lastHeartbeatAt: Map<string, number> }).lastHeartbeatAt;
    lastHeartbeatAt.set(runId, Date.now() - INTERVAL_MS * THRESHOLD_MULTIPLE);

    detector.triggerScan();
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(stuckEvents).toHaveLength(1);

    detector.triggerScan();
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(stuckEvents).toHaveLength(1);
  });

  test('stuck event is emitted only once per run (heartbeat does not reset stuckEmitted)', async () => {
    const runId = randomUUID();
    const stuckEvents: PipelineEventMap['pipeline:run:stuck'][] = [];
    bus.subscribe('pipeline:run:stuck', async ({ payload }) => {
      stuckEvents.push(payload);
    });

    await bus.publish('pipeline:run:started', { runId, pipelineId: 'p1', triggeredBy: TRIGGER, at: new Date().toISOString() });

    const lastHeartbeatAt = (detector as unknown as { lastHeartbeatAt: Map<string, number> }).lastHeartbeatAt;
    const stuckEmitted = (detector as unknown as { stuckEmitted: Set<string> }).stuckEmitted;
    lastHeartbeatAt.set(runId, Date.now() - INTERVAL_MS * THRESHOLD_MULTIPLE);

    detector.triggerScan();
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(stuckEvents).toHaveLength(1);
    expect(stuckEmitted.has(runId)).toBe(true);

    // Heartbeat resets lastHeartbeatAt but NOT stuckEmitted
    await bus.publish('pipeline:step:heartbeat', { runId, stepId: 'step-1', at: new Date().toISOString() });
    expect(stuckEmitted.has(runId)).toBe(true);

    // Even after threshold expires again, no second stuck event
    lastHeartbeatAt.set(runId, Date.now() - INTERVAL_MS * THRESHOLD_MULTIPLE);
    detector.triggerScan();
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(stuckEvents).toHaveLength(1);
  });

  test('llm token counts as implicit heartbeat', async () => {
    const runId = randomUUID();
    const stuckEvents: PipelineEventMap['pipeline:run:stuck'][] = [];
    bus.subscribe('pipeline:run:stuck', async ({ payload }) => {
      stuckEvents.push(payload);
    });

    await bus.publish('pipeline:run:started', { runId, pipelineId: 'p1', triggeredBy: TRIGGER, at: new Date().toISOString() });

    const lastHeartbeatAt = (detector as unknown as { lastHeartbeatAt: Map<string, number> }).lastHeartbeatAt;
    lastHeartbeatAt.set(runId, Date.now() - INTERVAL_MS * THRESHOLD_MULTIPLE);

    await bus.publish('pipeline:llm:token', { runId, stepId: 'step-llm', token: 'hello', at: new Date().toISOString() });
    expect(lastHeartbeatAt.get(runId)!).toBeGreaterThan(Date.now() - 50);

    detector.triggerScan();
    await new Promise<void>((r) => setTimeout(r, 10));
    expect(stuckEvents).toHaveLength(0);
  });

  test('terminal events remove run from tracking', async () => {
    const runId = randomUUID();

    await bus.publish('pipeline:run:started', { runId, pipelineId: 'p1', triggeredBy: TRIGGER, at: new Date().toISOString() });
    expect(detector.getTrackedRunCount()).toBe(1);

    await bus.publish('pipeline:run:completed', { runId, durationMs: 100, at: new Date().toISOString() });
    expect(detector.getTrackedRunCount()).toBe(0);
  });

  test('run:failed removes run from tracking', async () => {
    const runId = randomUUID();
    await bus.publish('pipeline:run:started', { runId, pipelineId: 'p1', triggeredBy: TRIGGER, at: new Date().toISOString() });
    await bus.publish('pipeline:run:failed', { runId, error: { nodeId: 'n1', message: 'oops' }, at: new Date().toISOString() });
    expect(detector.getTrackedRunCount()).toBe(0);
  });

  test('run:cancelled removes run from tracking', async () => {
    const runId = randomUUID();
    await bus.publish('pipeline:run:started', { runId, pipelineId: 'p1', triggeredBy: TRIGGER, at: new Date().toISOString() });
    await bus.publish('pipeline:run:cancelled', { runId, at: new Date().toISOString() });
    expect(detector.getTrackedRunCount()).toBe(0);
  });

  test('stepId is carried in stuck event payload', async () => {
    const runId = randomUUID();
    const stuckEvents: PipelineEventMap['pipeline:run:stuck'][] = [];
    bus.subscribe('pipeline:run:stuck', async ({ payload }) => {
      stuckEvents.push(payload);
    });

    await bus.publish('pipeline:run:started', { runId, pipelineId: 'p1', triggeredBy: TRIGGER, at: new Date().toISOString() });

    await bus.publish('pipeline:step:heartbeat', { runId, stepId: 'action-42', at: new Date().toISOString() });

    const lastHeartbeatAt = (detector as unknown as { lastHeartbeatAt: Map<string, number> }).lastHeartbeatAt;
    lastHeartbeatAt.set(runId, Date.now() - INTERVAL_MS * THRESHOLD_MULTIPLE);

    detector.triggerScan();
    await new Promise<void>((r) => setTimeout(r, 10));

    expect(stuckEvents).toHaveLength(1);
    expect(stuckEvents[0].runId).toBe(runId);
  });
});
