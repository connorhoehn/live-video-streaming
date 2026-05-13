/**
 * Per-key timer with dynamic delay. Mirrors the `Map<K, NodeJS.Timeout>` +
 * `setTimeout(cb, ttlMs)` + `clearTimeout(...)` pattern that recurs at nine
 * sites in the codebase (per `docs/audits/code-quality.md` pattern #1) under
 * one tested abstraction. Distinct from {@link EvictionTimer}, which uses a
 * single fixed delay across all keys — `KeyedTimer.schedule(key, delayMs, cb)`
 * lets each scheduled key carry its own delay.
 *
 * Timers are unref()'d so they don't keep the process alive. Calling
 * `schedule` again for a key cancels the prior timer first, so the most
 * recent schedule wins (matches the previous ad-hoc behaviour at every
 * call site).
 *
 * @typeParam K - the key type (typically `string` or a branded id).
 */
export type KeyedTimerCallback<K> = (key: K) => void | Promise<void>;

export class KeyedTimer<K = string> {
  private readonly timers = new Map<K, NodeJS.Timeout>();

  /**
   * Schedule `callback(key)` after `delayMs`. If a timer is already
   * scheduled for `key`, the prior timer is cancelled first.
   */
  schedule(key: K, delayMs: number, callback: KeyedTimerCallback<K>): void {
    this.cancel(key);
    const timer = setTimeout(async () => {
      this.timers.delete(key);
      await callback(key);
    }, delayMs);
    timer.unref();
    this.timers.set(key, timer);
  }

  /** Cancel any pending timer for `key`. No-op if none is scheduled. */
  cancel(key: K): void {
    const timer = this.timers.get(key);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timers.delete(key);
    }
  }

  /** Cancel every pending timer. */
  cancelAll(): void {
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
  }

  /** True iff a timer is currently scheduled for `key`. */
  isScheduled(key: K): boolean {
    return this.timers.has(key);
  }

  /** Number of timers currently pending. */
  get pendingCount(): number {
    return this.timers.size;
  }
}
