/**
 * Unit tests for the Notifier primitive (T5 / library-expansion-3).
 *
 * Coverage:
 *   - notify with no waiters: no-op
 *   - notify wakes a single waiter
 *   - notify wakes ALL pending waiters at once
 *   - wait with no timeout: indefinite until notify
 *   - wait with timeout: resolves false on timeout
 *   - wait with timeoutMs <= 0: resolves immediately false
 *   - notify clears the waiter set so subsequent notify is no-op
 *   - durationMs reflects injected clock
 *   - pendingWaiters() reports the set size accurately across notify/wait
 */

import {
  InMemoryNotifier,
  type Notifier,
} from '../../../../src/messaging/queue';

describe('InMemoryNotifier (T5) — notify', () => {
  it('is a no-op when no waiters', () => {
    const n = new InMemoryNotifier();
    expect(() => n.notify()).not.toThrow();
    expect(n.pendingWaiters()).toBe(0);
  });

  it('wakes a single waiter', async () => {
    const n = new InMemoryNotifier();
    const promise = n.wait();
    expect(n.pendingWaiters()).toBe(1);
    n.notify();
    const result = await promise;
    expect(result.notified).toBe(true);
    expect(n.pendingWaiters()).toBe(0);
  });

  it('wakes ALL pending waiters on a single notify', async () => {
    const n = new InMemoryNotifier();
    const p1 = n.wait();
    const p2 = n.wait();
    const p3 = n.wait();
    expect(n.pendingWaiters()).toBe(3);
    n.notify();
    const results = await Promise.all([p1, p2, p3]);
    for (const r of results) expect(r.notified).toBe(true);
    expect(n.pendingWaiters()).toBe(0);
  });

  it('subsequent notify after waiters cleared is a no-op', async () => {
    const n = new InMemoryNotifier();
    const p = n.wait();
    n.notify();
    await p;
    expect(() => n.notify()).not.toThrow();
  });
});

describe('InMemoryNotifier (T5) — wait timeout', () => {
  it('resolves false on timeout', async () => {
    const n = new InMemoryNotifier();
    const result = await n.wait({ timeoutMs: 20 });
    expect(result.notified).toBe(false);
    expect(n.pendingWaiters()).toBe(0); // cleaned up
  });

  it('returns notified=false immediately when timeoutMs is 0', async () => {
    const n = new InMemoryNotifier();
    const result = await n.wait({ timeoutMs: 0 });
    expect(result.notified).toBe(false);
    expect(result.durationMs).toBe(0);
    expect(n.pendingWaiters()).toBe(0);
  });

  it('returns notified=false immediately when timeoutMs is negative', async () => {
    const n = new InMemoryNotifier();
    const result = await n.wait({ timeoutMs: -5 });
    expect(result.notified).toBe(false);
    expect(result.durationMs).toBe(0);
  });

  it('notify wins when both fire near-simultaneously', async () => {
    const n = new InMemoryNotifier();
    const promise = n.wait({ timeoutMs: 100 });
    setTimeout(() => n.notify(), 5);
    const result = await promise;
    expect(result.notified).toBe(true);
  });

  it('cleans up timer when notify resolves first', async () => {
    const n = new InMemoryNotifier();
    const promise = n.wait({ timeoutMs: 10_000 });
    n.notify();
    await promise;
    // No way to peek the timer table; smoke-check that subsequent waits
    // behave normally.
    const r = await n.wait({ timeoutMs: 10 });
    expect(r.notified).toBe(false);
  });
});

describe('InMemoryNotifier (T5) — durationMs', () => {
  it('reflects injected clock on notify path', async () => {
    let now = 1_000;
    const n = new InMemoryNotifier({ now: () => now });
    const promise = n.wait({ timeoutMs: 50 });
    now = 1_007;
    n.notify();
    const result = await promise;
    expect(result.notified).toBe(true);
    expect(result.durationMs).toBe(7);
  });

  it('reflects injected clock on timeout path', async () => {
    let now = 1_000;
    const n = new InMemoryNotifier({ now: () => now });
    const promise = n.wait({ timeoutMs: 15 });
    setTimeout(() => {
      now = 1_015;
    }, 5);
    const result = await promise;
    expect(result.notified).toBe(false);
    expect(result.durationMs).toBe(15);
  });
});

describe('InMemoryNotifier (T5) — interface conformance', () => {
  it('the reference impl satisfies Notifier', () => {
    const n: Notifier = new InMemoryNotifier();
    n.notify();
    expect(n.pendingWaiters()).toBe(0);
  });
});
