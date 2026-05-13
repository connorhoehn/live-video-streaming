/**
 * Unit tests for the in-flight tracker (T11 / library-expansion-3).
 *
 * Coverage:
 *   - add / remove / has / count: core set semantics, idempotency
 *   - waitForEmpty: resolves on transition to empty, immediately when
 *     already empty, on timeout when set never drains
 *   - waitForEmpty: multiple concurrent waiters all resolve
 *   - waitForEmpty: durationMs reflects injected clock
 *   - waitForEmpty: timeout cleans up after resolution to avoid leaks
 *   - snapshot / restore: round-trip; sorted; replaces existing state
 *   - snapshot is JSON-encodable
 *   - state-machine integration shape: deterministic add/remove with
 *     consistent count
 */

import {
  InMemoryInflightTracker,
  InflightTracker,
} from '../../../../src/messaging/queue';

describe('InMemoryInflightTracker (T11) — add / remove / has / count', () => {
  it('starts empty', () => {
    const t = new InMemoryInflightTracker();
    expect(t.count()).toBe(0);
    expect(t.has('a')).toBe(false);
  });

  it('add tracks an id', () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    expect(t.count()).toBe(1);
    expect(t.has('a')).toBe(true);
  });

  it('add is idempotent', () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    t.add('a');
    t.add('a');
    expect(t.count()).toBe(1);
  });

  it('remove returns true on present id', () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    expect(t.remove('a')).toBe(true);
    expect(t.count()).toBe(0);
    expect(t.has('a')).toBe(false);
  });

  it('remove returns false on missing id (idempotent)', () => {
    const t = new InMemoryInflightTracker();
    expect(t.remove('a')).toBe(false);
    t.add('b');
    expect(t.remove('a')).toBe(false);
    expect(t.has('b')).toBe(true);
  });

  it('handles multiple distinct ids', () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    t.add('b');
    t.add('c');
    expect(t.count()).toBe(3);
    t.remove('b');
    expect(t.count()).toBe(2);
    expect(t.has('a')).toBe(true);
    expect(t.has('b')).toBe(false);
    expect(t.has('c')).toBe(true);
  });
});

describe('InMemoryInflightTracker (T11) — waitForEmpty', () => {
  it('resolves immediately with drained=true when already empty', async () => {
    const t = new InMemoryInflightTracker();
    const result = await t.waitForEmpty();
    expect(result.drained).toBe(true);
    expect(result.durationMs).toBe(0);
  });

  it('resolves when the last id is removed', async () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    const promise = t.waitForEmpty();
    t.remove('a');
    const result = await promise;
    expect(result.drained).toBe(true);
  });

  it('does not resolve while in-flight set is non-empty', async () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    t.add('b');
    let resolved = false;
    const promise = t.waitForEmpty().then((r) => {
      resolved = true;
      return r;
    });
    t.remove('a');
    // Still has 'b' — should not have resolved.
    await new Promise((r) => setImmediate(r));
    expect(resolved).toBe(false);
    t.remove('b');
    const result = await promise;
    expect(result.drained).toBe(true);
  });

  it('resolves all concurrent waiters when count hits zero', async () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    const p1 = t.waitForEmpty();
    const p2 = t.waitForEmpty();
    const p3 = t.waitForEmpty();
    t.remove('a');
    const results = await Promise.all([p1, p2, p3]);
    for (const r of results) expect(r.drained).toBe(true);
  });

  it('resolves with drained=false on timeout', async () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    const result = await t.waitForEmpty({ timeoutMs: 20 });
    expect(result.drained).toBe(false);
    // Tracker should not still hold the timed-out waiter.
    // Removing now should not throw or resolve a phantom waiter.
    t.remove('a');
    // A fresh wait should resolve immediately (set is empty now).
    const r2 = await t.waitForEmpty({ timeoutMs: 5 });
    expect(r2.drained).toBe(true);
  });

  it('drained-first wins over timeout when both fire near-simultaneously', async () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    const promise = t.waitForEmpty({ timeoutMs: 100 });
    setTimeout(() => t.remove('a'), 5);
    const result = await promise;
    expect(result.drained).toBe(true);
  });

  it('durationMs reflects the injected clock', async () => {
    let t = 1_000;
    const tracker = new InMemoryInflightTracker({ now: () => t });
    tracker.add('a');
    const promise = tracker.waitForEmpty({ timeoutMs: 50 });
    // Advance the injected clock before resolution.
    t = 1_007;
    tracker.remove('a');
    const result = await promise;
    expect(result.drained).toBe(true);
    expect(result.durationMs).toBe(7);
  });

  it('durationMs on timeout reflects the injected clock', async () => {
    let t = 1_000;
    const tracker = new InMemoryInflightTracker({ now: () => t });
    tracker.add('a');
    const promise = tracker.waitForEmpty({ timeoutMs: 15 });
    // Real timer fires; we advance our injected clock to mimic ~15ms passing.
    setTimeout(() => {
      t = 1_015;
    }, 5);
    const result = await promise;
    expect(result.drained).toBe(false);
    expect(result.durationMs).toBe(15);
  });

  it('does not leak waiters after a drained resolution', async () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    const p = t.waitForEmpty({ timeoutMs: 10_000 });
    t.remove('a');
    await p;
    // Internal state: no waiters. We can't peek directly without exposing
    // a hatch, but a subsequent add+remove cycle should not double-resolve
    // anything. Smoke-test by adding/removing and ensuring fresh wait
    // resolves on its own merit.
    t.add('b');
    const p2 = t.waitForEmpty({ timeoutMs: 50 });
    t.remove('b');
    const r = await p2;
    expect(r.drained).toBe(true);
  });
});

describe('InMemoryInflightTracker (T11) — snapshot / restore', () => {
  it('snapshot returns sorted array', () => {
    const t = new InMemoryInflightTracker();
    t.add('c');
    t.add('a');
    t.add('b');
    expect(t.snapshot()).toEqual(['a', 'b', 'c']);
  });

  it('snapshot is empty for empty tracker', () => {
    const t = new InMemoryInflightTracker();
    expect(t.snapshot()).toEqual([]);
  });

  it('restore replaces state', () => {
    const t = new InMemoryInflightTracker();
    t.add('x');
    t.restore(['a', 'b']);
    expect(t.has('x')).toBe(false);
    expect(t.has('a')).toBe(true);
    expect(t.has('b')).toBe(true);
    expect(t.count()).toBe(2);
  });

  it('round-trips through snapshot/restore', () => {
    const a = new InMemoryInflightTracker();
    a.add('one');
    a.add('two');
    const snap = a.snapshot();

    const b = new InMemoryInflightTracker();
    b.restore(snap);
    expect(b.snapshot()).toEqual(['one', 'two']);
  });

  it('snapshot is JSON-encodable', () => {
    const t = new InMemoryInflightTracker();
    t.add('a');
    t.add('b');
    const wire = JSON.parse(JSON.stringify(t.snapshot())) as string[];
    expect(wire).toEqual(['a', 'b']);
  });

  it('restore does NOT auto-resolve pending waiters', async () => {
    // Per design notes: restore is a fresh-process / catch-up shape;
    // pending waiters are owned by the calling process and should NOT
    // be resolved by a state import.
    const t = new InMemoryInflightTracker();
    t.add('a');
    let resolved = false;
    const p = t.waitForEmpty({ timeoutMs: 30 }).then((r) => {
      resolved = true;
      return r;
    });

    t.restore([]);
    await new Promise((r) => setImmediate(r));
    expect(resolved).toBe(false);

    // Waiter should still timeout normally.
    const result = await p;
    expect(result.drained).toBe(false);
  });
});

describe('InMemoryInflightTracker (T11) — interface narrowing', () => {
  it('the reference impl satisfies InflightTracker', () => {
    const t: InflightTracker = new InMemoryInflightTracker();
    t.add('a');
    expect(t.count()).toBe(1);
    expect(t.remove('a')).toBe(true);
  });
});

describe('InMemoryInflightTracker (T11) — state-machine integration shape', () => {
  it('add/remove cycles produce consistent count', () => {
    const t = new InMemoryInflightTracker();
    for (let i = 0; i < 100; i++) t.add(`m-${i}`);
    expect(t.count()).toBe(100);
    for (let i = 0; i < 50; i++) t.remove(`m-${i}`);
    expect(t.count()).toBe(50);
    expect(t.has('m-0')).toBe(false);
    expect(t.has('m-99')).toBe(true);
  });

  it('snapshot is deterministic for the same set regardless of insertion order', () => {
    const a = new InMemoryInflightTracker();
    a.add('z');
    a.add('m');
    a.add('a');

    const b = new InMemoryInflightTracker();
    b.add('a');
    b.add('m');
    b.add('z');

    expect(a.snapshot()).toEqual(b.snapshot());
  });
});
