/**
 * Declarative queue admin (T15 / library-expansion-3).
 *
 * Top-level surface for queue lifecycle: create / list / describe /
 * alter / delete. Mirrors SQS (CreateQueue / GetQueueAttributes /
 * SetQueueAttributes / DeleteQueue) and Kafka AdminClient
 * (createTopics / describeTopics / alterConfigs / deleteTopics).
 *
 * The library ships the *descriptor* lifecycle. Each consumer's queue
 * implementation has its own state-machine commands + ownership story;
 * QueueAdmin doesn't try to subsume those. Instead it offers a pluggable
 * `QueueLifecycle` callback bag where consumers wire the actual
 * queue-side work (state-machine command propose, drain wait via T11,
 * registry registration via ResourceRegistry, etc.).
 *
 * Idempotency: `create` returns `{ existed: true }` rather than
 * throwing on duplicate name (SQS-style). `delete` of an unknown name
 * returns `{ existed: false }` rather than throwing.
 *
 * Versioning during `alter`: the library does NOT quiesce active
 * traffic. Consumers wanting "drain → alter → resume" semantics wrap
 * the call themselves using T10 (pause) + T11 (drain) before invoking
 * `alter`. The library's `alter` is a pure descriptor merge.
 *
 * Drain-on-delete (`mode: 'drain'`) delegates to the lifecycle's
 * optional `drain` callback. With no drain callback, the library
 * silently treats the call as `mode: 'purge'` (descriptor removed
 * immediately) — the consumer's wrapper is the right place for
 * drain-then-delete orchestration using T11 explicitly.
 *
 * Authz / persistence are not the library's concern. The reference
 * impl is in-memory; consumers swap in their own QueueAdmin backed by
 * Raft / KVStore / etc.
 */

// =============================================================================
// Types
// =============================================================================

/** Queue config knobs. All optional — consumer's queue impl supplies defaults. */
export interface QueueConfig {
  /** Default visibility timeout (ms) for newly-leased messages. */
  visibilityTimeoutMs?: number;
  /** Default per-message delay (s) — SQS DelaySeconds. */
  delaySecondsDefault?: number;
  /** Max delivery attempts before routing to DLQ. */
  maxAttempts?: number;
  /** DLQ destination identifier (consumer interprets — queue name, ARN, etc.). */
  dlqTarget?: string;
  /** Message retention window (ms). */
  retentionMs?: number;
  /** FIFO ordering by `groupId`. */
  fifo?: boolean;
  /** Library-side dedup based on body hash. SQS-FIFO content-based dedup. */
  contentBasedDedup?: boolean;
}

/** Snapshot of a queue's admin state. */
export interface QueueDescriptor {
  readonly name: string;
  readonly config: QueueConfig;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}

/** Options for `QueueAdmin.delete`. */
export interface DeleteOptions {
  /**
   * `'purge'`: remove the descriptor immediately, even if pending work
   * exists. `'drain'`: invoke the lifecycle's `drain` callback (if
   * supplied) and wait up to `drainTimeoutMs` before removing the
   * descriptor. With no `drain` callback, behaves like `'purge'`.
   */
  mode: 'purge' | 'drain';
  /** Drain budget. Required for `'drain'` mode. */
  drainTimeoutMs?: number;
}

/** Result of `create` / `delete`. */
export interface AdminResult {
  /** True iff the queue existed prior to this call. */
  existed: boolean;
}

/** Result of `delete` in drain mode. */
export interface DeleteResult extends AdminResult {
  /**
   * Drain outcome — null when mode='purge' (no drain attempted), else
   * 'drained' / 'timed-out' from the lifecycle drain callback.
   */
  drainOutcome: 'drained' | 'timed-out' | null;
}

/** Optional consumer-supplied lifecycle callbacks. */
export interface QueueLifecycle {
  /** Called after the descriptor is created. */
  onCreate?: (name: string, config: QueueConfig) => Promise<void>;
  /** Called after the descriptor is altered (with merged config). */
  onAlter?: (name: string, config: QueueConfig) => Promise<void>;
  /**
   * Called after the descriptor is removed. Receives the mode the
   * caller passed to `delete`. Use this hook to clean up the queue's
   * underlying state machine, registry registrations, metrics labels,
   * etc.
   */
  onDelete?: (name: string, mode: 'purge' | 'drain') => Promise<void>;
  /**
   * Drain hook — called for `delete({ mode: 'drain' })` BEFORE removal.
   * Implementations should compose T11's drain helper. Returns
   * `'drained'` if drained within budget, `'timed-out'` otherwise.
   */
  drain?: (name: string, timeoutMs: number) => Promise<'drained' | 'timed-out'>;
}

/** Admin contract. */
export interface QueueAdmin {
  /**
   * Idempotent create. If a queue with `name` already exists, leaves
   * its config untouched and returns `{ existed: true }`. Use `alter`
   * to update an existing queue's config.
   */
  create(name: string, config: QueueConfig): Promise<AdminResult>;

  /**
   * Remove a queue. With `mode: 'drain'` and a lifecycle `drain`
   * callback, waits for in-flight work to complete (bounded by
   * `drainTimeoutMs`) before removing the descriptor.
   */
  delete(name: string, opts: DeleteOptions): Promise<DeleteResult>;

  /** All current descriptors. Order is consumer-defined (insertion order here). */
  list(): Promise<ReadonlyArray<QueueDescriptor>>;

  /** Single descriptor lookup; null on miss. */
  describe(name: string): Promise<QueueDescriptor | null>;

  /**
   * Shallow-merge new fields into the existing config. No-op fields
   * (undefined) leave the existing value alone. Returns the descriptor
   * post-merge; null when name unknown.
   */
  alter(name: string, changes: Partial<QueueConfig>): Promise<QueueDescriptor | null>;
}

// =============================================================================
// Reference impl
// =============================================================================

/** Options for `InMemoryQueueAdmin`. */
export interface InMemoryQueueAdminOptions {
  /** Optional lifecycle hooks for consumer-side queue plumbing. */
  lifecycle?: QueueLifecycle;
  /** Clock injection for deterministic createdAtMs / updatedAtMs. */
  now?: () => number;
}

/** In-memory `QueueAdmin` reference. */
export class InMemoryQueueAdmin implements QueueAdmin {
  private readonly descriptors = new Map<string, QueueDescriptor>();
  private readonly lifecycle: QueueLifecycle;
  private readonly nowFn: () => number;

  constructor(opts: InMemoryQueueAdminOptions = {}) {
    this.lifecycle = opts.lifecycle ?? {};
    this.nowFn = opts.now ?? Date.now;
  }

  async create(name: string, config: QueueConfig): Promise<AdminResult> {
    if (this.descriptors.has(name)) {
      return { existed: true };
    }
    const now = this.nowFn();
    const descriptor: QueueDescriptor = {
      name,
      config: { ...config },
      createdAtMs: now,
      updatedAtMs: now,
    };
    this.descriptors.set(name, descriptor);
    if (this.lifecycle.onCreate) {
      await this.lifecycle.onCreate(name, descriptor.config);
    }
    return { existed: false };
  }

  async delete(name: string, opts: DeleteOptions): Promise<DeleteResult> {
    if (!this.descriptors.has(name)) {
      return { existed: false, drainOutcome: null };
    }

    let drainOutcome: 'drained' | 'timed-out' | null = null;
    if (opts.mode === 'drain' && this.lifecycle.drain) {
      if (opts.drainTimeoutMs === undefined) {
        throw new Error("delete with mode='drain' requires drainTimeoutMs");
      }
      drainOutcome = await this.lifecycle.drain(name, opts.drainTimeoutMs);
    }

    this.descriptors.delete(name);

    if (this.lifecycle.onDelete) {
      await this.lifecycle.onDelete(name, opts.mode);
    }

    return { existed: true, drainOutcome };
  }

  async list(): Promise<ReadonlyArray<QueueDescriptor>> {
    return [...this.descriptors.values()];
  }

  async describe(name: string): Promise<QueueDescriptor | null> {
    return this.descriptors.get(name) ?? null;
  }

  async alter(
    name: string,
    changes: Partial<QueueConfig>,
  ): Promise<QueueDescriptor | null> {
    const existing = this.descriptors.get(name);
    if (existing === undefined) return null;

    // Shallow merge — undefined keys in `changes` should not overwrite.
    const mergedConfig: QueueConfig = { ...existing.config };
    for (const [key, value] of Object.entries(changes)) {
      if (value !== undefined) {
        (mergedConfig as Record<string, unknown>)[key] = value;
      }
    }

    const updated: QueueDescriptor = {
      ...existing,
      config: mergedConfig,
      updatedAtMs: this.nowFn(),
    };
    this.descriptors.set(name, updated);

    if (this.lifecycle.onAlter) {
      await this.lifecycle.onAlter(name, mergedConfig);
    }

    return updated;
  }
}
