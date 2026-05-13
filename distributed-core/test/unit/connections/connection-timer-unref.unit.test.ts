/**
 * Audit fix verification — H2 from docs/audits/2026-04-27-v0.3.3.md (v0.3.3).
 *
 * `Connection.resetTimeout()` must call `unref()` on the per-message idle
 * timeout timer so it cannot keep the Node event loop alive after the
 * connection is closed. Heartbeat was already unref'd; the per-message
 * timeout was not, causing a 60s shutdown hang in production with active
 * connections.
 */

import { Connection } from '../../../src/connections/Connection';
import { Session } from '../../../src/connections/Session';

describe('Connection — idle-timeout timer unref (audit H2)', () => {
  it('unrefs the per-message idle timer so it does not hold the event loop', () => {
    const session = new Session('s1');
    const conn = new Connection('c1', () => {}, session, {
      heartbeatInterval: 1_000_000, // long; we only care about the idle timer
      timeoutMs: 1_000_000,
      maxMessageSize: 1024,
    });

    // Trigger resetTimeout via the public activity hook.
    conn.markActivity();

    // Reach into the private timer and assert ._destroyed is false (still
    // scheduled) AND ._idleTimeout > 0 (Node-internal active marker), and that
    // it does NOT have the event-loop reference (`._idleNext` chain is fine,
    // but the canonical signal is `hasRef()`).
    const timer = (conn as unknown as { timeoutTimer: NodeJS.Timeout | undefined }).timeoutTimer;

    expect(timer).toBeDefined();
    // Node Timeout objects expose hasRef() in modern node versions.
    if (typeof (timer as any).hasRef === 'function') {
      expect((timer as any).hasRef()).toBe(false);
    } else {
      // Fallback for older runtimes: ensure a `_idleTimeout` field is set
      // (timer is scheduled) — the unref call is a no-op on those platforms
      // and we can't assert further.
      expect((timer as any)._idleTimeout).toBeGreaterThan(0);
    }

    conn.close('test');
  });

  it('does not retain referenced active handles after close()', () => {
    // Snapshot before
    const before = (process as any)._getActiveHandles
      ? ((process as any)._getActiveHandles() as unknown[]).length
      : 0;

    const session = new Session('s2');
    const conn = new Connection('c2', () => {}, session, {
      heartbeatInterval: 1_000_000,
      timeoutMs: 1_000_000,
      maxMessageSize: 1024,
    });
    conn.markActivity(); // schedule idle timer
    conn.close('test'); // should clear all timers

    const after = (process as any)._getActiveHandles
      ? ((process as any)._getActiveHandles() as unknown[]).length
      : 0;

    // After close, handle count should not have grown (timers are cleared).
    expect(after).toBeLessThanOrEqual(before);
  });

  it('survives close() with no scheduled idle timer (heartbeat only)', () => {
    const session = new Session('s3');
    const conn = new Connection('c3', () => {}, session);

    // Without markActivity(), the heartbeat is the only scheduled timer.
    // Closing must not throw.
    expect(() => conn.close('test')).not.toThrow();
  });
});
