/**
 * Blocking-receive helper (T5 / library-expansion-3).
 *
 * Composes a `Notifier` (per-process change signal) with a consumer-
 * supplied `tryAcquire` callback to build the SQS / Kafka long-polling
 * shape:
 *
 *   - Try to acquire work immediately.
 *   - If nothing available, wait for the notifier (bounded by `timeoutMs`).
 *   - On wakeup, retry the acquire.
 *   - Loop until acquired or budget exhausted.
 *
 * This eliminates the busy-loop pattern from `docs/patterns/job-queue.md`
 * where workers under low traffic propose a `lease` command on every
 * iteration — wasting consensus rounds. With `blockingReceive`, idle
 * workers sleep until `notify()` fires from the consumer's `applyCommand`
 * on enqueue.
 *
 * The library deliberately does NOT define what "work" is — `tryAcquire`
 * returns the consumer's own `R` type (typically `Lease<T>` per the
 * job-queue pattern, but could be anything). The helper just retries
 * the callback until it returns non-null or the budget is exhausted.
 *
 * Spurious wake-ups (notifier fires but the work was claimed by another
 * worker before tryAcquire runs) are handled transparently — the loop
 * continues with the remaining budget.
 *
 * Multiple concurrent callers race the same notifier: every waiter
 * wakes on `notify()` and competes via their own `tryAcquire`. The
 * library does NOT arbitrate fairness — consumers wanting round-robin
 * decorate the notifier or the tryAcquire layer themselves.
 */

import type { Notifier } from './Notifier';

/** Options for `blockingReceive`. */
export interface BlockingReceiveOptions {
  /**
   * Maximum total time to wait across all retries (ms). 0 means "try
   * once, never wait."
   */
  timeoutMs: number;

  /**
   * Clock injection for budget tracking. Defaults to `Date.now`. The
   * notifier's wait still uses real `setTimeout`.
   */
  now?: () => number;
}

/**
 * Try to acquire work immediately; if none available, wait on the
 * notifier and retry. Returns the acquired result, or `null` on
 * timeout.
 *
 * `tryAcquire` is invoked at least once. A `null` return means "nothing
 * available right now"; a non-null return short-circuits the loop and
 * is propagated to the caller.
 */
export async function blockingReceive<R>(
  notifier: Notifier,
  tryAcquire: () => Promise<R | null>,
  opts: BlockingReceiveOptions,
): Promise<R | null> {
  const now = opts.now ?? Date.now;
  const deadlineMs = now() + Math.max(0, opts.timeoutMs);

  // First attempt: always try once before any waiting.
  const first = await tryAcquire();
  if (first !== null) return first;

  // eslint-disable-next-line no-constant-condition -- blocking receive loop with deadline check
  while (true) {
    const remaining = deadlineMs - now();
    if (remaining <= 0) return null;

    const waitResult = await notifier.wait({ timeoutMs: remaining });
    if (!waitResult.notified) return null;

    const acquired = await tryAcquire();
    if (acquired !== null) return acquired;

    // Notifier fired but work was already gone (another waiter won, or
    // a spurious wake). Loop with remaining budget.
  }
}
