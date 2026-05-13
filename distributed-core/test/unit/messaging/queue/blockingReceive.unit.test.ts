/**
 * Unit tests for the blockingReceive helper (T5 / library-expansion-3).
 *
 * Coverage:
 *   - tryAcquire returns immediately on first call: short-circuit
 *   - tryAcquire returns null then notifier fires then tryAcquire wins
 *   - timeout exhausted with notifier never firing: returns null
 *   - notifier fires but tryAcquire still null (spurious wake): loops
 *     and eventually times out
 *   - timeoutMs=0: tries once, no waiting
 *   - multi-waiter: only one tryAcquire wins; others get null
 *   - tryAcquire is invoked at least once even on timeoutMs=0
 */

import {
  InMemoryNotifier,
  blockingReceive,
} from '../../../../src/messaging/queue';

describe('blockingReceive (T5)', () => {
  it('short-circuits when tryAcquire returns immediately', async () => {
    const n = new InMemoryNotifier();
    let calls = 0;
    const result = await blockingReceive<string>(
      n,
      async () => {
        calls++;
        return 'work';
      },
      { timeoutMs: 100 },
    );
    expect(result).toBe('work');
    expect(calls).toBe(1);
  });

  it('waits for notifier and retries tryAcquire on wake', async () => {
    const n = new InMemoryNotifier();
    let available = false;
    const promise = blockingReceive<string>(
      n,
      async () => (available ? 'work' : null),
      { timeoutMs: 200 },
    );
    setTimeout(() => {
      available = true;
      n.notify();
    }, 10);
    const result = await promise;
    expect(result).toBe('work');
  });

  it('returns null when budget expires without notify', async () => {
    const n = new InMemoryNotifier();
    const result = await blockingReceive<string>(
      n,
      async () => null,
      { timeoutMs: 20 },
    );
    expect(result).toBeNull();
  });

  it('handles spurious wake (notifier fires, work still gone)', async () => {
    const n = new InMemoryNotifier();
    let acquireCalls = 0;
    const promise = blockingReceive<string>(
      n,
      async () => {
        acquireCalls++;
        return null;
      },
      { timeoutMs: 50 },
    );
    setTimeout(() => n.notify(), 5);
    setTimeout(() => n.notify(), 15);
    const result = await promise;
    expect(result).toBeNull();
    // tryAcquire called: initial + once per wake. 1 + 2 = 3 (or possibly
    // more if the budget allowed another wake before timeout). Bound the
    // assertion to be lenient.
    expect(acquireCalls).toBeGreaterThanOrEqual(3);
  });

  it('timeoutMs=0: tries once, no waiting, then null', async () => {
    const n = new InMemoryNotifier();
    let calls = 0;
    const result = await blockingReceive<string>(
      n,
      async () => {
        calls++;
        return null;
      },
      { timeoutMs: 0 },
    );
    expect(result).toBeNull();
    expect(calls).toBe(1);
  });

  it('timeoutMs=0 with available work: still returns it', async () => {
    const n = new InMemoryNotifier();
    const result = await blockingReceive<string>(
      n,
      async () => 'now',
      { timeoutMs: 0 },
    );
    expect(result).toBe('now');
  });

  it('multi-waiter: each races tryAcquire independently', async () => {
    const n = new InMemoryNotifier();
    let workItems = ['a', 'b'];
    const tryAcquire = async () => {
      if (workItems.length === 0) return null;
      return workItems.shift() ?? null;
    };

    const p1 = blockingReceive<string>(n, tryAcquire, { timeoutMs: 100 });
    const p2 = blockingReceive<string>(n, tryAcquire, { timeoutMs: 100 });
    const p3 = blockingReceive<string>(n, tryAcquire, { timeoutMs: 50 });

    // p1 and p2 acquire immediately on entry. p3 waits.
    setTimeout(() => n.notify(), 10);

    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    expect([r1, r2, r3].filter((x) => x !== null).sort()).toEqual(['a', 'b']);
    // p3 sees no work; resolves null.
    const nulls = [r1, r2, r3].filter((x) => x === null);
    expect(nulls).toHaveLength(1);
  });

  it('clock injection drives the budget calculation', async () => {
    const n = new InMemoryNotifier();
    let now = 1_000;
    let calls = 0;
    const promise = blockingReceive<string>(
      n,
      async () => {
        calls++;
        return null;
      },
      { timeoutMs: 100, now: () => now },
    );
    // Advance the injected clock past the budget BEFORE notify fires.
    setTimeout(() => {
      now = 1_200;
      n.notify();
    }, 5);
    const result = await promise;
    expect(result).toBeNull();
    // Initial call + at most one retry after wake (which finds budget gone).
    expect(calls).toBeGreaterThanOrEqual(1);
    expect(calls).toBeLessThanOrEqual(2);
  });
});
