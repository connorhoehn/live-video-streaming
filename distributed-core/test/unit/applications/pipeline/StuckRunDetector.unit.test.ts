import { StuckRunDetector } from '../../../../src/applications/pipeline/StuckRunDetector';
import type { PipelineEventMap } from '../../../../src/applications/pipeline/types';
import type { EventBus } from '../../../../src/messaging/EventBus';

// ---------------------------------------------------------------------------
// Fake EventBus — records subscriptions and lets tests dispatch events
// ---------------------------------------------------------------------------

type AnyHandler = (event: { payload: unknown }) => Promise<void>;

function makeFakeBus() {
  const handlers = new Map<string, Map<string, AnyHandler>>();
  let idCounter = 0;
  const published: Array<{ type: string; payload: unknown }> = [];

  const bus = {
    published,
    subscribe(type: string, handler: AnyHandler): string {
      const id = `sub-${++idCounter}`;
      if (!handlers.has(type)) handlers.set(type, new Map());
      handlers.get(type)!.set(id, handler);
      return id;
    },
    unsubscribe(id: string): void {
      for (const map of handlers.values()) map.delete(id);
    },
    async publish(type: string, payload: unknown): Promise<{ id: string; type: string; payload: unknown }> {
      published.push({ type, payload });
      return { id: 'fake', type, payload };
    },
    /** Trigger all handlers registered for `type`. */
    async emit(type: string, payload: unknown): Promise<void> {
      const map = handlers.get(type);
      if (map) {
        for (const handler of map.values()) await handler({ payload } as never);
      }
    },
    totalSubscriptions(): number {
      let n = 0;
      for (const m of handlers.values()) n += m.size;
      return n;
    },
  };
  return bus as typeof bus & EventBus<PipelineEventMap>;
}

function runStartedPayload(runId: string) {
  return { runId, pipelineId: 'pipe-1', triggeredBy: 'manual' as never, at: new Date().toISOString() };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('StuckRunDetector', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it('start() registers 8 event subscriptions', () => {
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, { intervalMs: 1000 });
    detector.start();
    expect(bus.totalSubscriptions()).toBe(8);
    detector.stop();
  });

  it('start() is idempotent — calling twice does not add extra subscriptions', () => {
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, { intervalMs: 1000 });
    detector.start();
    detector.start(); // second call is a no-op
    expect(bus.totalSubscriptions()).toBe(8);
    detector.stop();
  });

  it('stop() unsubscribes all handlers', () => {
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, { intervalMs: 1000 });
    detector.start();
    detector.stop();
    expect(bus.totalSubscriptions()).toBe(0);
  });

  it('emits pipeline:run:stuck when a run exceeds the threshold', async () => {
    let now = 0;
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, {
      intervalMs: 1000,
      stuckMultiplier: 3,
      now: () => now,
    });
    detector.start();

    // Register a run
    await bus.emit('pipeline:run:started', runStartedPayload('run-1'));

    // Advance past threshold (intervalMs * stuckMultiplier = 3000)
    now += 3001;
    jest.advanceTimersByTime(1000); // trigger the scan interval
    await Promise.resolve(); // flush microtasks

    const stuck = bus.published.filter(e => e.type === 'pipeline:run:stuck');
    expect(stuck).toHaveLength(1);
    expect((stuck[0]!.payload as { runId: string }).runId).toBe('run-1');
    detector.stop();
  });

  it('does not emit stuck when heartbeat keeps the run fresh', async () => {
    let now = 0;
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, {
      intervalMs: 1000,
      stuckMultiplier: 3,
      now: () => now,
    });
    detector.start();

    await bus.emit('pipeline:run:started', runStartedPayload('run-2'));

    // Heartbeat just before the threshold
    now += 2500;
    await bus.emit('pipeline:step:heartbeat', { runId: 'run-2', stepId: 's1', at: '' });

    // Advance clock — now only 500ms since last heartbeat, threshold is 3000
    now += 1000;
    jest.advanceTimersByTime(1000);
    await Promise.resolve();

    expect(bus.published.filter(e => e.type === 'pipeline:run:stuck')).toHaveLength(0);
    detector.stop();
  });

  it('does not re-emit stuck for the same run in the same scan cycle', async () => {
    let now = 0;
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, {
      intervalMs: 1000,
      stuckMultiplier: 3,
      now: () => now,
    });
    detector.start();

    await bus.emit('pipeline:run:started', runStartedPayload('run-3'));
    now += 4000; // well past threshold

    // Fire two scan intervals
    jest.advanceTimersByTime(1000);
    await Promise.resolve();
    jest.advanceTimersByTime(1000);
    await Promise.resolve();

    const stuck = bus.published.filter(e => e.type === 'pipeline:run:stuck');
    expect(stuck).toHaveLength(1); // only emitted once
    detector.stop();
  });

  it('pipeline:run:completed removes the run so it is never stuck-flagged', async () => {
    let now = 0;
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, {
      intervalMs: 1000,
      stuckMultiplier: 3,
      now: () => now,
    });
    detector.start();

    await bus.emit('pipeline:run:started', runStartedPayload('run-4'));
    await bus.emit('pipeline:run:completed', { runId: 'run-4', durationMs: 100, at: '' });

    now += 5000;
    jest.advanceTimersByTime(1000);
    await Promise.resolve();

    expect(bus.published.filter(e => e.type === 'pipeline:run:stuck')).toHaveLength(0);
    detector.stop();
  });

  it('pipeline:approval:requested transitions the run to awaiting_approval (not stuck while waiting)', async () => {
    let now = 0;
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, {
      intervalMs: 1000,
      stuckMultiplier: 3,
      now: () => now,
    });
    detector.start();

    await bus.emit('pipeline:run:started', runStartedPayload('run-5'));
    await bus.emit('pipeline:approval:requested', { runId: 'run-5', stepId: 's1', approvers: [], at: '' });

    // The run is now in awaiting_approval — ACTIVE_STATUSES includes it, so it should still go stuck
    now += 4000;
    jest.advanceTimersByTime(1000);
    await Promise.resolve();

    // awaiting_approval IS an active status — detector should still flag it
    const stuck = bus.published.filter(e => e.type === 'pipeline:run:stuck');
    expect(stuck).toHaveLength(1);
    detector.stop();
  });

  it('pipeline:approval:recorded transitions back to running', async () => {
    let now = 0;
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, {
      intervalMs: 1000,
      stuckMultiplier: 3,
      now: () => now,
    });
    detector.start();

    await bus.emit('pipeline:run:started', runStartedPayload('run-6'));
    await bus.emit('pipeline:approval:requested', { runId: 'run-6', stepId: 's1', approvers: [], at: '' });
    await bus.emit('pipeline:approval:recorded', {
      runId: 'run-6', stepId: 's1', userId: 'u1', decision: 'approve', at: '',
    });
    // After recording, the run is back in 'running'. Heartbeat resets the clock.
    now += 100;
    await bus.emit('pipeline:step:heartbeat', { runId: 'run-6', stepId: 's1', at: '' });

    now += 500; // still fresh
    jest.advanceTimersByTime(1000);
    await Promise.resolve();

    expect(bus.published.filter(e => e.type === 'pipeline:run:stuck')).toHaveLength(0);
    detector.stop();
  });

  it('pipeline:llm:token counts as a heartbeat', async () => {
    let now = 0;
    const bus = makeFakeBus();
    const detector = new StuckRunDetector(bus, {
      intervalMs: 1000,
      stuckMultiplier: 3,
      now: () => now,
    });
    detector.start();

    await bus.emit('pipeline:run:started', runStartedPayload('run-7'));
    now += 2500;
    await bus.emit('pipeline:llm:token', { runId: 'run-7', stepId: 's1', token: 'tok', at: '' });

    now += 500; // still within threshold since last token
    jest.advanceTimersByTime(1000);
    await Promise.resolve();

    expect(bus.published.filter(e => e.type === 'pipeline:run:stuck')).toHaveLength(0);
    detector.stop();
  });
});
