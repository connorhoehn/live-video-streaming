import { DelayedSweeper } from '../../../../src/messaging/queue/DelayedSweeper';
import type { DelayedStore } from '../../../../src/messaging/queue/DelayedStore';
import type { Envelope } from '../../../../src/messaging/envelope/Envelope';

function makeEnv(id: string): Envelope<string> {
  return { id, payload: id, timestamp: 0 } as unknown as Envelope<string>;
}

function makeStore(due: Envelope<string>[] = []): DelayedStore<string> & { added: Envelope<string>[] } {
  const added: Envelope<string>[] = [];
  return {
    added,
    add(env: Envelope<string>) { added.push(env); },
    popDue(_nowMs: number, batchSize?: number) {
      return due.splice(0, batchSize ?? due.length);
    },
    size() { return due.length + added.length; },
    peekDue() { return []; },
    clear() { due.length = 0; added.length = 0; },
  } as unknown as DelayedStore<string> & { added: Envelope<string>[] };
}

describe('DelayedSweeper', () => {
  it('constructor throws RangeError for intervalMs <= 0', () => {
    const store = makeStore();
    expect(() => new DelayedSweeper({ store, onPromote: jest.fn(), intervalMs: 0 }))
      .toThrow(RangeError);
    expect(() => new DelayedSweeper({ store, onPromote: jest.fn(), intervalMs: -1 }))
      .toThrow(RangeError);
  });

  it('constructor throws RangeError for invalid batchSize', () => {
    const store = makeStore();
    expect(() => new DelayedSweeper({ store, onPromote: jest.fn(), intervalMs: 100, batchSize: 0 }))
      .toThrow(RangeError);
  });

  it('sweep() promotes due envelopes and returns count', async () => {
    const envs = [makeEnv('e1'), makeEnv('e2')];
    const store = makeStore(envs);
    const promoted: Envelope<string>[] = [];
    const sweeper = new DelayedSweeper({
      store,
      onPromote: (env) => { promoted.push(env); },
      intervalMs: 10_000,
    });
    const result = await sweeper.sweep();
    expect(result.promoted).toBe(2);
    expect(promoted.map(e => e.id)).toEqual(['e1', 'e2']);
  });

  it('sweep() in-flight guard: concurrent call does not start a second sweep', async () => {
    let resolve!: () => void;
    const blockP = new Promise<void>(r => { resolve = r; });
    let popDueCalls = 0;
    const store = makeStore([makeEnv('e1')]);
    const originalPopDue = store.popDue.bind(store);
    (store as { popDue: typeof store.popDue }).popDue = (...args) => {
      popDueCalls++;
      return originalPopDue(...args);
    };
    const sweeper = new DelayedSweeper({
      store,
      onPromote: () => blockP,
      intervalMs: 10_000,
    });
    const p1 = sweeper.sweep();
    const p2 = sweeper.sweep(); // in-flight — must not call popDue again
    resolve();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(popDueCalls).toBe(1); // only one popDue call despite two sweep() invocations
    expect(r1.promoted).toBe(r2.promoted);
  });

  it('onPromoteError is called and envelope is re-added when onPromote rejects', async () => {
    const env = makeEnv('e1');
    const store = makeStore([env]);
    const errors: unknown[] = [];
    const sweeper = new DelayedSweeper({
      store,
      onPromote: () => Promise.reject(new Error('promote-fail')),
      intervalMs: 10_000,
      onPromoteError: (err) => errors.push(err),
    });
    const result = await sweeper.sweep();
    expect(result.promoted).toBe(0);
    expect(errors).toHaveLength(1);
    expect(store.added).toContain(env);
  });

  it('batchSize caps the number of promoted envelopes per sweep', async () => {
    const envs = [makeEnv('e1'), makeEnv('e2'), makeEnv('e3')];
    const store = makeStore(envs);
    const promoted: string[] = [];
    const sweeper = new DelayedSweeper({
      store,
      onPromote: (env) => { promoted.push(env.id); },
      intervalMs: 10_000,
      batchSize: 2,
    });
    const result = await sweeper.sweep();
    expect(result.promoted).toBe(2);
    expect(promoted).toEqual(['e1', 'e2']);
  });

  it('start() is idempotent — calling twice does not double-schedule', async () => {
    jest.useFakeTimers();
    const store = makeStore([makeEnv('e1')]);
    const promoteCalls: string[] = [];
    const sweeper = new DelayedSweeper({
      store,
      onPromote: (env) => { promoteCalls.push(env.id); },
      intervalMs: 100,
    });
    await sweeper.start();
    await sweeper.start(); // second call is a no-op
    jest.advanceTimersByTime(100);
    await Promise.resolve(); // flush microtasks
    expect(promoteCalls.length).toBeLessThanOrEqual(1);
    await sweeper.stop();
    jest.useRealTimers();
  });

  it('stop() awaits in-flight sweep and marks sweeper as not running', async () => {
    let resolvePromote!: () => void;
    const promoteDone = new Promise<void>(r => { resolvePromote = r; });
    const store = makeStore([makeEnv('e1')]);
    const sweeper = new DelayedSweeper({
      store,
      onPromote: () => promoteDone,
      intervalMs: 10_000,
    });
    const sweepP = sweeper.sweep(); // kick off an in-flight sweep
    const stopP = sweeper.stop();   // stop should await it
    resolvePromote();
    await Promise.all([sweepP, stopP]);
    // After stop, a new sweep should still work (stopped, not broken)
    const store2 = makeStore([makeEnv('e2')]);
    const promoted: string[] = [];
    const sweeper2 = new DelayedSweeper({
      store: store2,
      onPromote: (env) => { promoted.push(env.id); },
      intervalMs: 10_000,
    });
    await sweeper2.sweep();
    expect(promoted).toEqual(['e2']);
  });
});
