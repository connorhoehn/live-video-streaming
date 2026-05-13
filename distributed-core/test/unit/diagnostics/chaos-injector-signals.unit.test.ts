import { ChaosInjector } from '../../../src/diagnostics/ChaosInjector';

/**
 * DC-5.2: Signal cleanup tests.
 *
 * We never actually send a signal to the jest process — that would crash the
 * runner. Instead we verify that:
 *   1. start() registers SIGINT/SIGTERM listeners on process.
 *   2. Emitting the signal synchronously (process.emit) clears all faults.
 *   3. stop() removes the listeners.
 *   4. installSignalHandlers: false is honored.
 */
describe('ChaosInjector — DC-5.2 signal cleanup', () => {
  // Snapshot original listeners so we don't pollute the test runner.
  const originalSigint = process.listeners('SIGINT').slice();
  const originalSigterm = process.listeners('SIGTERM').slice();

  afterEach(() => {
    // Defensive cleanup in case a test leaves listeners behind.
    for (const l of process.listeners('SIGINT')) {
      if (!originalSigint.includes(l as any)) process.removeListener('SIGINT', l as any);
    }
    for (const l of process.listeners('SIGTERM')) {
      if (!originalSigterm.includes(l as any)) process.removeListener('SIGTERM', l as any);
    }
  });

  it('start() registers SIGINT and SIGTERM handlers', () => {
    const injector = new ChaosInjector();
    const beforeSigint = process.listenerCount('SIGINT');
    const beforeSigterm = process.listenerCount('SIGTERM');

    injector.start();

    expect(process.listenerCount('SIGINT')).toBe(beforeSigint + 1);
    expect(process.listenerCount('SIGTERM')).toBe(beforeSigterm + 1);

    injector.stop();
  });

  it('stop() removes the signal handlers it installed', () => {
    const injector = new ChaosInjector();
    const before = process.listenerCount('SIGINT');

    injector.start();
    injector.stop();

    expect(process.listenerCount('SIGINT')).toBe(before);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('start() is idempotent (no listener accumulation)', () => {
    const injector = new ChaosInjector();
    const before = process.listenerCount('SIGINT');

    injector.start();
    injector.start();
    injector.start();

    expect(process.listenerCount('SIGINT')).toBe(before + 1);
    injector.stop();
  });

  it('SIGTERM clears all active faults before exit', async () => {
    const injector = new ChaosInjector();
    injector.start();

    await injector.injectNetworkLatency(50);
    await injector.injectPacketLoss(0.1);
    await injector.injectNodeCrash('node-a');
    expect(injector.getActiveScenarios()).toHaveLength(3);

    const cleanupPromise = new Promise<void>((resolve) => {
      injector.once('shutdown-cleanup', () => resolve());
    });

    // Fire the signal synchronously — this invokes our installed handler
    // without actually killing the jest worker.
    process.emit('SIGTERM' as any);

    await cleanupPromise;
    // clearAllFaults is awaited inside the handler via void — give the
    // microtask queue a tick to drain.
    await new Promise((r) => setImmediate(r));

    expect(injector.getActiveScenarios()).toEqual([]);
    expect(injector.isActive()).toBe(false);
  });

  it('SIGINT clears all active faults before exit', async () => {
    const injector = new ChaosInjector();
    injector.start();

    await injector.injectMessageDrop(0.5);
    expect(injector.isActive()).toBe(true);

    const cleanupPromise = new Promise<void>((resolve) => {
      injector.once('shutdown-cleanup', () => resolve());
    });

    process.emit('SIGINT' as any);

    await cleanupPromise;
    await new Promise((r) => setImmediate(r));

    expect(injector.isActive()).toBe(false);
  });

  it('installSignalHandlers: false skips registration', () => {
    const before = process.listenerCount('SIGINT');
    const injector = new ChaosInjector({ installSignalHandlers: false });

    injector.start();

    expect(process.listenerCount('SIGINT')).toBe(before);
    expect(process.listenerCount('SIGTERM')).toBe(before);

    injector.stop();
  });

  it('emits shutdown-cleanup with the originating signal name', async () => {
    const injector = new ChaosInjector();
    injector.start();
    await injector.injectNetworkLatency(10);

    const got = await new Promise<{ signal: string }>((resolve) => {
      injector.once('shutdown-cleanup', resolve);
      process.emit('SIGTERM' as any);
    });

    expect(got.signal).toBe('SIGTERM');
  });
});
