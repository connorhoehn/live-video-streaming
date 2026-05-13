/**
 * Notifier primitive (T5 / library-expansion-3).
 *
 * Per-process change-signal primitive: a `notify()` call wakes every
 * pending `wait()` Promise. Used to compose long-polling / blocking-
 * receive on top of any sync state machine — the consumer calls
 * `notifier.notify()` from their `applyCommand` whenever an enqueue
 * (or other "something changed" event) happens; workers sit in
 * `notifier.wait({ timeoutMs })` instead of busy-looping a state-machine
 * proposal.
 *
 * Shape mirrors `InMemoryInflightTracker.waitForEmpty` (T11) but at the
 * "any change" level instead of "transition to empty". The timeout is
 * enforced client-side via `setTimeout`; clock injection only affects
 * `durationMs` reporting.
 *
 * On `notify`, ALL pending waiters resolve. The library does NOT
 * arbitrate among them — consumers wanting fairness (round-robin /
 * first-wake-wins) decorate the notifier with their own queue. This
 * matches Kafka-shaped "consumer.poll" semantics where every poller
 * wakes and races for work.
 *
 * Notifier state is per-process and does NOT survive snapshot/restore.
 * The state machine's data is what's replicated; the wakeup signal is
 * a local-process concern (followers don't have workers waiting on
 * them).
 */

/** Options for `Notifier.wait`. */
export interface NotifyWaitOptions {
  /**
   * Maximum time to wait for a notify (ms). When omitted, `wait` waits
   * indefinitely. When 0, resolves immediately with `notified: false`.
   */
  timeoutMs?: number;
}

/** Result of `Notifier.wait`. */
export interface NotifyWaitResult {
  /** True iff `notify()` fired before the timeout. */
  notified: boolean;
  /** Wall-clock duration of the wait (ms), per the injected clock. */
  durationMs: number;
}

/** Notifier contract. */
export interface Notifier {
  /**
   * Wake all currently pending `wait` Promises with `notified: true`.
   * No-op when no one is waiting. Sync; safe to call from inside a
   * state-machine `applyCommand`.
   */
  notify(): void;

  /**
   * Resolve when `notify()` fires, or when `timeoutMs` elapses
   * (resolves with `notified: false` in that case). With no
   * `timeoutMs`, waits indefinitely.
   */
  wait(opts?: NotifyWaitOptions): Promise<NotifyWaitResult>;

  /** Number of currently-pending waiters. Diagnostic; stable across notify/wait. */
  pendingWaiters(): number;
}

/** Options for `InMemoryNotifier`. */
export interface InMemoryNotifierOptions {
  /**
   * Clock injection for deterministic `durationMs`. Defaults to `Date.now`.
   * Does NOT control the timeout itself — that uses real `setTimeout`.
   */
  now?: () => number;
}

/**
 * In-memory `Notifier` reference implementation.
 */
export class InMemoryNotifier implements Notifier {
  private readonly waiters = new Set<() => void>();
  private readonly now: () => number;

  constructor(opts: InMemoryNotifierOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  notify(): void {
    if (this.waiters.size === 0) return;
    const toResolve = [...this.waiters];
    this.waiters.clear();
    for (const w of toResolve) w();
  }

  pendingWaiters(): number {
    return this.waiters.size;
  }

  wait(opts: NotifyWaitOptions = {}): Promise<NotifyWaitResult> {
    const startMs = this.now();

    if (opts.timeoutMs !== undefined && opts.timeoutMs <= 0) {
      return Promise.resolve({ notified: false, durationMs: 0 });
    }

    return new Promise<NotifyWaitResult>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;

      const onNotify = () => {
        if (timer !== null) {
          clearTimeout(timer);
          timer = null;
        }
        resolve({ notified: true, durationMs: this.now() - startMs });
      };

      this.waiters.add(onNotify);

      if (opts.timeoutMs !== undefined) {
        timer = setTimeout(() => {
          this.waiters.delete(onNotify);
          resolve({ notified: false, durationMs: this.now() - startMs });
        }, opts.timeoutMs);
      }
    });
  }
}
