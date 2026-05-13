import {
  CompactionScheduler,
  type CompactionMetricsSink,
} from '../../../../../src/persistence/kv/lsm/CompactionScheduler';
import type {
  CompactionPolicy,
  CompactionState,
  CompactionTask,
} from '../../../../../src/persistence/kv/lsm/CompactionPolicy';

const EMPTY_STATE: CompactionState = { segments: [], levels: [] };

function policyReturning(
  tasks: readonly CompactionTask[],
): CompactionPolicy & { plan: jest.Mock } {
  const plan = jest.fn().mockReturnValue(tasks);
  return { plan } as unknown as CompactionPolicy & { plan: jest.Mock };
}

function makeMetrics(): CompactionMetricsSink & {
  inc: jest.Mock;
  observe: jest.Mock;
} {
  return {
    inc: jest.fn(),
    observe: jest.fn(),
  } as unknown as CompactionMetricsSink & {
    inc: jest.Mock;
    observe: jest.Mock;
  };
}

/**
 * Yield until queued microtasks settle. We use real timers throughout
 * this suite because the scheduler internals chain `.then()` /
 * `.finally()` callbacks that don't reliably drain under jest's modern
 * fake timers (faking `setImmediate` causes deadlocks here, while the
 * legacy fakers don't fake microtasks). With real timers and short
 * intervals (1-2 ms) tests stay well under the 30 s budget.
 */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

describe('CompactionScheduler', () => {
  test('rejects non-positive intervalMs', () => {
    expect(
      () =>
        new CompactionScheduler({
          policy: policyReturning([]),
          readState: () => EMPTY_STATE,
          execute: jest.fn().mockResolvedValue(undefined),
          intervalMs: 0,
        }),
    ).toThrow(RangeError);
    expect(
      () =>
        new CompactionScheduler({
          policy: policyReturning([]),
          readState: () => EMPTY_STATE,
          execute: jest.fn().mockResolvedValue(undefined),
          intervalMs: -1,
        }),
    ).toThrow(RangeError);
  });

  test('on tick: readState called, plan called with result, tasks executed in order', async () => {
    const tasks: readonly CompactionTask[] = [
      { inputSegmentIds: ['a'], outputLevel: 1, priority: 0 },
      { inputSegmentIds: ['b'], outputLevel: 2, priority: 1 },
    ];
    const policy = policyReturning(tasks);
    const readState = jest.fn().mockReturnValue(EMPTY_STATE);
    const execute = jest.fn().mockResolvedValue(undefined);

    const sched = new CompactionScheduler({
      policy,
      readState,
      execute,
      intervalMs: 5,
    });
    await sched.start();
    await delay(20);
    await sched.stop();

    expect(readState).toHaveBeenCalled();
    expect(policy.plan).toHaveBeenCalledWith(EMPTY_STATE);
    expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2);
    // The first two execute calls (from the first tick) must be the
    // tasks in policy order.
    expect(execute.mock.calls[0][0]).toBe(tasks[0]);
    expect(execute.mock.calls[1][0]).toBe(tasks[1]);
  });

  test('empty plan: no execute calls', async () => {
    const policy = policyReturning([]);
    const readState = jest.fn().mockReturnValue(EMPTY_STATE);
    const execute = jest.fn().mockResolvedValue(undefined);

    const sched = new CompactionScheduler({
      policy,
      readState,
      execute,
      intervalMs: 5,
    });
    await sched.start();
    await delay(20);
    await sched.stop();

    expect(readState).toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  test('execute throws: error metric incremented, subsequent tasks still executed', async () => {
    const tasks: readonly CompactionTask[] = [
      { inputSegmentIds: ['fail'], outputLevel: 1, priority: 0 },
      { inputSegmentIds: ['ok'], outputLevel: 2, priority: 1 },
    ];
    const policy = policyReturning(tasks);
    const readState = jest.fn().mockReturnValue(EMPTY_STATE);
    const failure = new Error('boom');
    // Fail every odd call (so subsequent ticks also see one failure +
    // one success), keep behaviour deterministic.
    let call = 0;
    const execute = jest.fn().mockImplementation(() => {
      call++;
      return call % 2 === 1 ? Promise.reject(failure) : Promise.resolve();
    });
    const metrics = makeMetrics();
    const onExecuteError = jest.fn();

    const sched = new CompactionScheduler({
      policy,
      readState,
      execute,
      intervalMs: 5,
      metrics,
      onExecuteError,
    });
    await sched.start();
    await delay(20);
    await sched.stop();

    expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(metrics.inc).toHaveBeenCalledWith(
      'lsm.compactions.errors',
      expect.objectContaining({ outputLevel: 1 }),
    );
    expect(metrics.inc).toHaveBeenCalledWith(
      'lsm.compactions.total',
      expect.objectContaining({ outputLevel: 2 }),
    );
    expect(metrics.observe).toHaveBeenCalledWith(
      'lsm.compaction.duration',
      expect.any(Number),
      expect.objectContaining({ outputLevel: 1 }),
    );
    expect(onExecuteError).toHaveBeenCalledWith(failure, tasks[0]);
  });

  test('stop() awaits in-flight execute', async () => {
    let resolveExecute!: () => void;
    const executePromise = new Promise<void>((r) => {
      resolveExecute = r;
    });
    const execute = jest.fn().mockReturnValue(executePromise);

    const tasks: readonly CompactionTask[] = [
      { inputSegmentIds: ['x'], outputLevel: 1, priority: 0 },
    ];
    const sched = new CompactionScheduler({
      policy: policyReturning(tasks),
      readState: () => EMPTY_STATE,
      execute,
      intervalMs: 5,
    });

    await sched.start();
    // Wait long enough for the first tick to fire and call execute.
    await delay(20);
    expect(execute).toHaveBeenCalledTimes(1);

    let stopResolved = false;
    const stopPromise = sched.stop().then(() => {
      stopResolved = true;
    });

    // stop() must not resolve while execute is still in flight.
    await delay(20);
    await settle();
    expect(stopResolved).toBe(false);

    // Release the in-flight execute; stop() should resolve afterwards.
    resolveExecute();
    await stopPromise;
    expect(stopResolved).toBe(true);
  });

  test('idempotent start: second start is a no-op', async () => {
    const policy = policyReturning([]);
    const readState = jest.fn().mockReturnValue(EMPTY_STATE);
    const execute = jest.fn().mockResolvedValue(undefined);
    const sched = new CompactionScheduler({
      policy,
      readState,
      execute,
      intervalMs: 50,
    });
    await sched.start();
    await sched.start();
    // Brief wait — well under interval, so no tick has fired yet.
    await delay(5);
    await sched.stop();
    // The single timer was disarmed by stop() before any tick fired.
    expect(readState).not.toHaveBeenCalled();
  });

  test('idempotent stop: second stop is a no-op', async () => {
    const sched = new CompactionScheduler({
      policy: policyReturning([]),
      readState: () => EMPTY_STATE,
      execute: jest.fn().mockResolvedValue(undefined),
      intervalMs: 50,
    });
    await sched.start();
    await sched.stop();
    await expect(sched.stop()).resolves.toBeUndefined();
  });

  test('stop before start: resolves immediately', async () => {
    const sched = new CompactionScheduler({
      policy: policyReturning([]),
      readState: () => EMPTY_STATE,
      execute: jest.fn().mockResolvedValue(undefined),
      intervalMs: 50,
    });
    await expect(sched.stop()).resolves.toBeUndefined();
  });

  test('continues ticking on the cadence', async () => {
    const policy = policyReturning([]);
    const readState = jest.fn().mockReturnValue(EMPTY_STATE);
    const execute = jest.fn().mockResolvedValue(undefined);
    const sched = new CompactionScheduler({
      policy,
      readState,
      execute,
      intervalMs: 5,
    });
    await sched.start();
    await delay(50);
    await sched.stop();
    // At ~50ms / 5ms cadence, expect at least 3 ticks.
    expect(readState.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  test('onExecuteError that throws does not destabilize scheduler', async () => {
    const tasks: readonly CompactionTask[] = [
      { inputSegmentIds: ['a'], outputLevel: 1, priority: 0 },
      { inputSegmentIds: ['b'], outputLevel: 2, priority: 1 },
    ];
    let n = 0;
    const execute = jest.fn().mockImplementation(() => {
      n++;
      // First task in each tick throws; second succeeds.
      return n % 2 === 1 ? Promise.reject(new Error('first')) : Promise.resolve();
    });
    const onExecuteError = jest.fn().mockImplementation(() => {
      throw new Error('logger blew up');
    });
    const sched = new CompactionScheduler({
      policy: policyReturning(tasks),
      readState: () => EMPTY_STATE,
      execute,
      intervalMs: 5,
      onExecuteError,
    });
    await sched.start();
    await delay(20);
    await sched.stop();
    // At minimum, one full tick (2 tasks) ran despite the logger fault.
    expect(execute.mock.calls.length).toBeGreaterThanOrEqual(2);
  });
});
