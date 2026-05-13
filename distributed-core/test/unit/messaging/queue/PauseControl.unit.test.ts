/**
 * Unit tests for the pause/resume primitive (T10 / library-expansion-3).
 *
 * Coverage:
 *   - pause: state set; reason, untilMs, atMs honored; idempotent overwrite
 *   - resume: clears state; no-op when not paused
 *   - isPaused: reflects state; honors untilMs deadline; nowMs override
 *   - getPauseState: returns active state; null after deadline; null when cleared
 *   - getRawState: returns underlying field even when expired
 *   - snapshot / restore: round-trip; null clears
 *   - state-machine integration shape: deterministic with injected clock
 */

import {
  Pausable,
  PauseState,
  InMemoryPauseControl,
} from '../../../../src/messaging/queue';

describe('InMemoryPauseControl (T10) — pause', () => {
  it('starts unpaused', () => {
    const ctrl = new InMemoryPauseControl();
    expect(ctrl.isPaused()).toBe(false);
    expect(ctrl.getPauseState()).toBeNull();
    expect(ctrl.getRawState()).toBeNull();
  });

  it('records reason + atMs from injected clock', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ reason: 'tenant-7 emitting bad payloads' });
    expect(ctrl.isPaused()).toBe(true);
    const state = ctrl.getPauseState();
    expect(state).not.toBeNull();
    expect(state?.reason).toBe('tenant-7 emitting bad payloads');
    expect(state?.atMs).toBe(1_000);
    expect(state?.untilMs).toBeUndefined();
  });

  it('reason defaults to null when omitted', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 5_000 });
    ctrl.pause();
    expect(ctrl.getPauseState()?.reason).toBeNull();
  });

  it('honors per-call clock override', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ now: () => 9_000 });
    expect(ctrl.getPauseState()?.atMs).toBe(9_000);
  });

  it('is idempotent — re-pausing overwrites existing state', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ reason: 'first' });
    ctrl.pause({ reason: 'second', now: () => 2_000 });
    const state = ctrl.getPauseState();
    expect(state?.reason).toBe('second');
    expect(state?.atMs).toBe(2_000);
  });
});

describe('InMemoryPauseControl (T10) — resume', () => {
  it('clears state', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ reason: 'r' });
    ctrl.resume();
    expect(ctrl.isPaused()).toBe(false);
    expect(ctrl.getPauseState()).toBeNull();
    expect(ctrl.getRawState()).toBeNull();
  });

  it('is a no-op when not paused', () => {
    const ctrl = new InMemoryPauseControl();
    expect(() => ctrl.resume()).not.toThrow();
    expect(ctrl.isPaused()).toBe(false);
  });

  it('after resume, pause sets a fresh state', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ reason: 'a' });
    ctrl.resume();
    ctrl.pause({ reason: 'b', now: () => 5_000 });
    expect(ctrl.getPauseState()?.reason).toBe('b');
    expect(ctrl.getPauseState()?.atMs).toBe(5_000);
  });
});

describe('InMemoryPauseControl (T10) — pause-with-TTL (untilMs)', () => {
  it('isPaused honors deadline', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ untilMs: 5_000 });
    expect(ctrl.isPaused({ nowMs: 1_000 })).toBe(true);
    expect(ctrl.isPaused({ nowMs: 4_999 })).toBe(true);
    expect(ctrl.isPaused({ nowMs: 5_000 })).toBe(false);
    expect(ctrl.isPaused({ nowMs: 9_999 })).toBe(false);
  });

  it('getPauseState returns null past the deadline', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ reason: 'incident-42', untilMs: 5_000 });
    expect(ctrl.getPauseState({ nowMs: 4_500 })?.reason).toBe('incident-42');
    expect(ctrl.getPauseState({ nowMs: 5_000 })).toBeNull();
  });

  it('getRawState still returns the field after deadline', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ reason: 'incident-42', untilMs: 5_000 });
    const raw = ctrl.getRawState();
    expect(raw).not.toBeNull();
    expect(raw?.reason).toBe('incident-42');
    expect(raw?.untilMs).toBe(5_000);
    expect(raw?.atMs).toBe(1_000);
  });

  it('falls back to constructor clock when nowMs not provided', () => {
    let t = 1_000;
    const ctrl = new InMemoryPauseControl({ now: () => t });
    ctrl.pause({ untilMs: 5_000 });
    expect(ctrl.isPaused()).toBe(true);
    t = 9_000;
    expect(ctrl.isPaused()).toBe(false);
  });

  it('explicit resume after deadline still drops the field', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ untilMs: 5_000 });
    ctrl.resume();
    expect(ctrl.getRawState()).toBeNull();
  });
});

describe('InMemoryPauseControl (T10) — snapshot / restore', () => {
  it('snapshot returns null when unpaused', () => {
    const ctrl = new InMemoryPauseControl();
    expect(ctrl.snapshot()).toBeNull();
  });

  it('snapshot returns the current state when paused', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 7_000 });
    ctrl.pause({ reason: 'r', untilMs: 9_000 });
    const snap = ctrl.snapshot();
    expect(snap).not.toBeNull();
    expect(snap?.reason).toBe('r');
    expect(snap?.atMs).toBe(7_000);
    expect(snap?.untilMs).toBe(9_000);
  });

  it('round-trips through restore', () => {
    const a = new InMemoryPauseControl({ now: () => 1_000 });
    a.pause({ reason: 'survives', untilMs: 5_000 });
    const snap = a.snapshot();

    const b = new InMemoryPauseControl({ now: () => 0 });
    b.restore(snap);
    expect(b.isPaused({ nowMs: 4_999 })).toBe(true);
    expect(b.getPauseState({ nowMs: 4_999 })?.reason).toBe('survives');
    expect(b.getPauseState({ nowMs: 4_999 })?.atMs).toBe(1_000);
  });

  it('restore(null) clears state', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ reason: 'r' });
    ctrl.restore(null);
    expect(ctrl.isPaused()).toBe(false);
    expect(ctrl.getRawState()).toBeNull();
  });

  it('snapshot is JSON-encodable', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ reason: 'json', untilMs: 5_000 });
    const wire = JSON.parse(JSON.stringify(ctrl.snapshot())) as PauseState;
    expect(wire.reason).toBe('json');
    expect(wire.atMs).toBe(1_000);
    expect(wire.untilMs).toBe(5_000);
  });
});

describe('InMemoryPauseControl (T10) — Pausable interface narrowing', () => {
  it('the reference impl satisfies Pausable', () => {
    const ctrl: Pausable = new InMemoryPauseControl();
    ctrl.pause({ reason: 'iface' });
    expect(ctrl.isPaused()).toBe(true);
    ctrl.resume();
    expect(ctrl.isPaused()).toBe(false);
  });
});

describe('InMemoryPauseControl (T10) — state-machine integration shape', () => {
  // Mimics how a queue state machine would use it: synchronous reads
  // inside applyCommand, deterministic with an injected clock.
  it('lease-side guard: isPaused returns same boolean for the same nowMs', () => {
    const ctrl = new InMemoryPauseControl();
    ctrl.pause({ untilMs: 1_000 });
    const a = ctrl.isPaused({ nowMs: 500 });
    const b = ctrl.isPaused({ nowMs: 500 });
    expect(a).toBe(b);
    expect(a).toBe(true);
  });

  it('pause does not mutate prior snapshots', () => {
    const ctrl = new InMemoryPauseControl({ now: () => 1_000 });
    ctrl.pause({ reason: 'first' });
    const snap1 = ctrl.snapshot();
    ctrl.pause({ reason: 'second', now: () => 2_000 });
    expect(snap1?.reason).toBe('first');
    expect(snap1?.atMs).toBe(1_000);
    expect(ctrl.snapshot()?.reason).toBe('second');
  });
});
