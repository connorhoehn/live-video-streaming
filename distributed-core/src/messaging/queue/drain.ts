/**
 * Drain semantics (T11 / library-expansion-3).
 *
 * Composition of T10 (Pausable) + InflightTracker. Implements the standard
 * graceful-shutdown sequence:
 *
 *   1. Pause new lease acquisition (so the in-flight count is monotonically
 *      non-increasing for the rest of the call).
 *   2. Wait for the in-flight set to drain, bounded by `timeoutMs`.
 *   3. Return a `DrainResult` describing what happened. The caller decides
 *      whether to force-exit, abort handlers, or escalate on a timed-out
 *      result — the library does NOT cancel handler promises here. If the
 *      consumer wants AbortController-style hard cancellation, they wire
 *      it themselves on top of this primitive.
 *
 * Typical use: in a SIGTERM/preStop hook, call `drain` with a timeout
 * shorter than the platform kill grace period (e.g. ~25s for k8s default
 * 30s terminationGracePeriodSeconds), then exit.
 *
 * Note on resume races: if something else calls `pausable.resume()` while
 * `drain` is awaiting `waitForEmpty`, new leases can re-enter the
 * in-flight set and the count may bounce above 0 again. `waitForEmpty`
 * resolves on the FIRST transition to empty after registration, so a
 * subsequent re-add does not affect that promise — but it does mean
 * `inflightAtEnd` may report > 0. Callers running drain are expected
 * not to issue resume concurrently.
 */

import type { Pausable, PauseOptions } from './PauseControl';
import type { InflightTracker } from './InflightTracker';

/** Outcome of a drain call. */
export type DrainKind = 'drained' | 'timed-out';

/** Result of `drain`. */
export interface DrainResult {
  /**
   * `'drained'` if the in-flight set transitioned to empty within the
   * timeout; `'timed-out'` otherwise.
   */
  kind: DrainKind;

  /** In-flight count at the moment `drain` was called. */
  inflightAtStart: number;

  /**
   * In-flight count at the moment `drain` returned. Always 0 for a
   * `'drained'` result; can be > 0 on `'timed-out'` (work still running).
   */
  inflightAtEnd: number;

  /** Total wall-clock duration of the drain (ms). */
  durationMs: number;
}

/** Options for `drain`. */
export interface DrainOptions {
  /** Pause control for the queue being drained. */
  pausable: Pausable;

  /** In-flight tracker for the queue being drained. */
  inflight: InflightTracker;

  /**
   * Maximum time to wait for the in-flight set to empty. Required —
   * unbounded drains are an antipattern (the platform's kill grace is
   * always finite; surface it explicitly).
   */
  timeoutMs: number;

  /**
   * Reason to record on the pause state (visible to ops). Defaults to
   * `'drain'`.
   */
  reason?: string;

  /**
   * Forwarded to `pausable.pause()`. Use to set `untilMs` for an
   * auto-resume deadline (rare during drain — usually you want the pause
   * to persist until the process exits or an explicit resume).
   */
  pauseOptions?: Omit<PauseOptions, 'reason' | 'now'>;

  /**
   * Clock injection for deterministic `durationMs` reporting and the
   * `pause` `atMs`. Defaults to `Date.now`. The wait timeout itself uses
   * real `setTimeout`.
   */
  now?: () => number;
}

/**
 * Drainable contract. Conforming types expose a single `drain(opts)`
 * method returning a `DrainResult`. Consumers typically don't implement
 * this directly — they call the free `drain(...)` function below.
 */
export interface Drainable {
  drain(opts: { timeoutMs: number }): Promise<DrainResult>;
}

/**
 * Run a drain: pause, wait-for-empty, return the result.
 *
 * Idempotent on `pausable` — if the queue is already paused, the existing
 * pause state is overwritten with the drain reason but the wait still
 * proceeds normally.
 */
export async function drain(opts: DrainOptions): Promise<DrainResult> {
  const now = opts.now ?? Date.now;
  const startMs = now();
  const inflightAtStart = opts.inflight.count();

  opts.pausable.pause({
    ...opts.pauseOptions,
    reason: opts.reason ?? 'drain',
    now,
  });

  const waitResult = await opts.inflight.waitForEmpty({
    timeoutMs: opts.timeoutMs,
  });

  return {
    kind: waitResult.drained ? 'drained' : 'timed-out',
    inflightAtStart,
    inflightAtEnd: opts.inflight.count(),
    durationMs: now() - startMs,
  };
}
