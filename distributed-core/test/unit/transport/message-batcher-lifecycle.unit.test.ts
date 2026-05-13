/**
 * Audit fix verification — H3 from docs/audits/2026-04-27-v0.3.3.md (v0.3.3).
 *
 * `MessageBatcher` must:
 *   1. unref() its per-destination flush timers,
 *   2. implement {@link LifecycleAware} (`start` / `stop` / `isStarted`),
 *   3. release every timer on stop().
 *
 * v0.4.0 removed the legacy `destroy()` alias (deprecated v0.3.5); the cases
 * that asserted its warn-once-and-forward behavior have been deleted.
 */

import { MessageBatcher } from '../../../src/transport/MessageBatcher';

describe('MessageBatcher — lifecycle + timer unref (audit H3)', () => {
  describe('LifecycleAware contract', () => {
    it('reports isStarted=false on construction', () => {
      const b = new MessageBatcher({ enableLogging: false });
      expect(b.isStarted()).toBe(false);
    });

    it('isStarted=true after start()', async () => {
      const b = new MessageBatcher({ enableLogging: false });
      await b.start();
      expect(b.isStarted()).toBe(true);
      await b.stop();
    });

    it('isStarted=false after stop()', async () => {
      const b = new MessageBatcher({ enableLogging: false });
      await b.start();
      await b.stop();
      expect(b.isStarted()).toBe(false);
    });

    it('start() is idempotent', async () => {
      const b = new MessageBatcher({ enableLogging: false });
      await b.start();
      await b.start();
      expect(b.isStarted()).toBe(true);
      await b.stop();
    });

    it('stop() is idempotent', async () => {
      const b = new MessageBatcher({ enableLogging: false });
      await b.start();
      await b.stop();
      await b.stop();
      expect(b.isStarted()).toBe(false);
    });
  });

  describe('flush timer unref + release on stop()', () => {
    it('unrefs flush timers so they do not hold the event loop', async () => {
      const b = new MessageBatcher({
        enableLogging: false,
        flushInterval: 1_000_000, // very long; we just want it scheduled
        maxBatchSize: 100,
      });
      await b.start();

      b.addMessage('dest-A', Buffer.from('hello'));

      // Pull internal KeyedTimer state (was a raw Map<string, Timeout>;
      // hub#149 consolidated onto KeyedTimer<string>). Timers are still
      // unref()'d internally — verify via the public surface that one is
      // scheduled, then read the underlying Node timer to assert hasRef().
      const keyed = (b as unknown as {
        batchTimers: { isScheduled(k: string): boolean; pendingCount: number; readonly timers: Map<string, NodeJS.Timeout> };
      }).batchTimers;
      expect(keyed.isScheduled('dest-A')).toBe(true);
      expect(keyed.pendingCount).toBe(1);
      const timer = keyed.timers.get('dest-A')!;

      if (typeof (timer as any).hasRef === 'function') {
        expect((timer as any).hasRef()).toBe(false);
      } else {
        // Fallback: ensure timer is at least scheduled.
        expect((timer as any)._idleTimeout).toBeGreaterThan(0);
      }

      await b.stop();
    });

    it('releases all timers after stop()', async () => {
      const b = new MessageBatcher({
        enableLogging: false,
        flushInterval: 1_000_000,
        maxBatchSize: 100,
      });
      await b.start();

      b.addMessage('dest-A', Buffer.from('a'));
      b.addMessage('dest-B', Buffer.from('b'));
      b.addMessage('dest-C', Buffer.from('c'));

      const keyed = (b as unknown as { batchTimers: { pendingCount: number } }).batchTimers;
      expect(keyed.pendingCount).toBe(3);

      await b.stop();

      // After stop(), the KeyedTimer MUST be empty — cancelAll() is invoked
      // and every timer was both cleared and forgotten.
      expect(keyed.pendingCount).toBe(0);
    });

    it('process active-handle snapshot does not grow across start/schedule/stop', async () => {
      const before = (process as any)._getActiveHandles
        ? ((process as any)._getActiveHandles() as unknown[]).length
        : 0;

      const b = new MessageBatcher({
        enableLogging: false,
        flushInterval: 1_000_000,
        maxBatchSize: 100,
      });
      await b.start();
      b.addMessage('dest-X', Buffer.from('x'));
      b.addMessage('dest-Y', Buffer.from('y'));
      await b.stop();

      const after = (process as any)._getActiveHandles
        ? ((process as any)._getActiveHandles() as unknown[]).length
        : 0;

      // Even if other handles are active for unrelated reasons, the count
      // must NOT have grown by the batcher's contribution.
      expect(after).toBeLessThanOrEqual(before);
    });
  });

  describe('destroy() — removed in v0.4.0', () => {
    it('the deprecated `destroy()` method is no longer present on MessageBatcher', () => {
      const b = new MessageBatcher({ enableLogging: false });
      // Compile-time guard: the method must not exist on the public surface.
      expect((b as unknown as { destroy?: unknown }).destroy).toBeUndefined();
    });
  });
});
