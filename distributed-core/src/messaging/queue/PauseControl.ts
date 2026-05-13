/**
 * Pause / resume primitive (T10 / library-expansion-3).
 *
 * Operational kill-switch for queue-shaped state machines. When something
 * downstream goes wrong (bad data emitted to a consumer, schema mismatch,
 * a runaway tenant), ops needs to halt new work without scaling workers
 * to zero. Setting a queue's pause flag makes the lease command fail-fast
 * for new requests while leaving in-flight leases untouched.
 *
 * The library ships the state primitive only. The consumer composes it
 * into their RaftStateMachine: `pause` / `resume` are mutations that flow
 * through the consumer's own state-machine commands; reads of `isPaused`
 * happen inside command handlers. This file is sync, deterministic, and
 * safe to call from inside `applyCommand`.
 *
 * Design notes:
 *  - Sync API. Consumer-facing async surface (proposing a command through
 *    Raft) is wired by the consumer; the library primitive is just the
 *    state container.
 *  - Pause-with-TTL via `untilMs?` for incident auto-recovery. Past the
 *    deadline, `isPaused` reports false and `getPauseState` returns null,
 *    but the underlying field is NOT auto-cleared — callers explicitly
 *    `resume()` (or sweeper proposes a resume command) when it's safe.
 *    This keeps the getter pure-functional and replication-safe.
 *  - Snapshot / restore so this composes cleanly with
 *    `RaftStateMachineBase.exportUserState` / `importUserState`.
 *  - Per-queue scoping is the consumer's choice — hold one
 *    `InMemoryPauseControl` per queue (or per consumer-group, when T6
 *    lands, to pause one group while leaving siblings active).
 *
 * Re-export under `distributed-core` (top-level) and
 * `distributed-core/messaging`.
 */

/**
 * Snapshot of a queue's pause state. Plain data — safe to JSON-encode for
 * Raft snapshots / cross-replica state transfer.
 */
export interface PauseState {
  /** Free-form reason supplied by ops. Null when not provided. */
  readonly reason: string | null;

  /** ms epoch when `pause` was called. */
  readonly atMs: number;

  /**
   * Optional auto-resume deadline (ms epoch). When set, `isPaused(nowMs)`
   * reports false once `nowMs >= untilMs`. The field is NOT auto-cleared
   * — callers must explicitly `resume` (or replicate a resume command
   * from a sweeper) to drop the pause record.
   */
  readonly untilMs?: number;
}

/** Options for `pause`. */
export interface PauseOptions {
  /** Free-form reason (visible to ops via `getPauseState`). */
  reason?: string;

  /**
   * Optional auto-resume deadline (ms epoch). After this point,
   * `isPaused` reports false even though the underlying field is still
   * set. Useful for incident-response auto-recovery: pause for 10
   * minutes; if no one explicitly resumes, the queue resumes itself.
   */
  untilMs?: number;

  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

/** Options for `isPaused` / `getPauseState`. */
export interface PauseQueryOptions {
  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  nowMs?: number;
}

/**
 * Pause / resume contract. The reference impl is `InMemoryPauseControl`;
 * consumers may also implement this directly over their own backing store.
 */
export interface Pausable {
  /**
   * Set the pause flag. Idempotent — re-pausing while already paused
   * overwrites the existing state with the new options (latest call wins).
   */
  pause(opts?: PauseOptions): void;

  /**
   * Clear the pause flag. No-op when not paused.
   */
  resume(): void;

  /**
   * True iff the queue is currently paused. Honors `untilMs`: returns
   * false once the deadline has passed, even if `resume` has not been
   * called.
   */
  isPaused(opts?: PauseQueryOptions): boolean;

  /**
   * Active pause state, or null if not paused (or `untilMs` has elapsed).
   * Use `getRawState` to inspect the underlying field including expired
   * pauses.
   */
  getPauseState(opts?: PauseQueryOptions): PauseState | null;

  /**
   * Underlying pause field as-is. Returns the most recent state passed to
   * `pause`, even if its `untilMs` deadline has elapsed. For snapshot /
   * audit / debug. Most state-machine apply paths want `getPauseState`.
   */
  getRawState(): PauseState | null;

  /**
   * Serialize for snapshot / cross-replica state transfer. Pairs with
   * `restore`.
   */
  snapshot(): PauseState | null;

  /**
   * Restore from a snapshot. Overwrites any current state. Pass `null` to
   * clear.
   */
  restore(state: PauseState | null): void;
}

/** Options for `InMemoryPauseControl`. */
export interface InMemoryPauseControlOptions {
  /** Clock injection for deterministic tests. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * In-memory pause-state primitive. Sync, deterministic, snapshot-friendly.
 *
 * Composes inside a `RaftStateMachine`: hold one instance per queue (or
 * per consumer-group), call `pause` / `resume` from your `applyCommand`,
 * and check `isPaused` before allowing a `lease`-shaped command to
 * succeed. Wire `snapshot` / `restore` through your state machine's
 * `exportUserState` / `importUserState`.
 */
export class InMemoryPauseControl implements Pausable {
  private state: PauseState | null = null;
  private readonly defaultNow: () => number;

  constructor(opts: InMemoryPauseControlOptions = {}) {
    this.defaultNow = opts.now ?? Date.now;
  }

  pause(opts: PauseOptions = {}): void {
    const now = opts.now ?? this.defaultNow;
    this.state = {
      reason: opts.reason ?? null,
      atMs: now(),
      untilMs: opts.untilMs,
    };
  }

  resume(): void {
    this.state = null;
  }

  isPaused(opts: PauseQueryOptions = {}): boolean {
    return this.getPauseState(opts) !== null;
  }

  getPauseState(opts: PauseQueryOptions = {}): PauseState | null {
    if (this.state === null) return null;
    if (this.state.untilMs !== undefined) {
      const nowMs = opts.nowMs ?? this.defaultNow();
      if (nowMs >= this.state.untilMs) return null;
    }
    return this.state;
  }

  getRawState(): PauseState | null {
    return this.state;
  }

  snapshot(): PauseState | null {
    return this.state;
  }

  restore(state: PauseState | null): void {
    this.state = state;
  }
}
