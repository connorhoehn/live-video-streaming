/**
 * Hinted-handoff durable queue (v0.9.0 / Phase F4 + F4-retrofit).
 *
 * Eliminates message loss in cross-AZ delivery: when a peer is in the
 * MembershipTable but not ALIVE, callers (e.g. PeerMessaging) can stash a
 * "hint" here instead of dropping the message. On peer recovery the caller
 * drains hints and replays them.
 *
 * F4-retrofit (v0.9.0-rc): persistence is interface-driven. The queue calls
 * a `QueueStore` per target (created lazily by a caller-supplied factory).
 * Three reference impls ship with the library:
 *
 *   - `InMemoryQueueStore`     — DEFAULT; tests and ephemeral use.
 *   - `HintedHandoffTargetLog` — opt-in filesystem-backed store (durable
 *                                across crashes for single-process consumers).
 *   - (caller-provided)        — e.g., a Redis/Dynamo-backed impl in
 *                                websocket-gateway that rides existing
 *                                infra instead of forking the filesystem one.
 *
 * Per the foundation rationale: filesystem defaults invite "just for now"
 * production wiring. The default is in-memory so durability is an explicit
 * decision.
 *
 * Single-process only — no cross-process coordination, no encryption, no
 * priority queues. Bounded depth per target (default 10_000), TTL retention
 * (default 4h), max-in-flight per target (default 16) gate concurrent drains.
 *
 * Public API surface:
 *   - constructor(opts)
 *   - start() / stop()
 *   - enqueue(targetNodeId, payload) → hintId
 *   - drain(targetNodeId) → AsyncIterable<Hint>
 *   - ack(hintId) / nack(hintId)
 *   - size() / sizeFor(targetNodeId)
 *   - on('hint-expired'|'queue-full', cb)
 *
 * Durability guarantees (with a durable QueueStore):
 *   - enqueue() resolves only after the store reports the record durable.
 *   - ack() asks the store to durably remove before resolving.
 *   - nack() leaves the hint in the store for the next drain to retry.
 */

import { EventEmitter } from 'events';
import {
  HintedHandoffTargetLog,
  Hint,
  newHintId,
} from './HintedHandoffStore';
import { InMemoryQueueStore } from './InMemoryQueueStore';
import type { QueueStore, QueueStoreFactory } from './QueueStore';
import { NotStartedError } from '../../common/errors';

/** Public type re-export. */
export type { Hint };

export interface HintedHandoffOptions {
  /**
   * Per-target store factory. Defaults to `(id) => new InMemoryQueueStore(id)`.
   *
   * Pass an explicit factory to opt into durability:
   *   - Filesystem (single-process):
   *       `queueStoreFactory: (id) => new HintedHandoffTargetLog(dataDir, id)`
   *   - Custom (e.g., Redis): provide your own `QueueStore` impl.
   *
   * Mutually exclusive with `dataDir` (deprecated convenience option).
   */
  queueStoreFactory?: QueueStoreFactory;
  /**
   * Deprecated convenience: when provided (and `queueStoreFactory` is not),
   * the queue auto-builds a filesystem-backed factory pointing at this dir.
   * Prefer passing `queueStoreFactory` explicitly per the integration-pattern
   * guidance — filesystem-as-default invites production wiring of a tool
   * that's only fit for single-process use.
   */
  dataDir?: string;
  /** TTL for queued hints. Default: 4h. */
  retentionMs?: number;
  /** Max queued hints per target. Default: 10_000. */
  maxQueueDepth?: number;
  /** Max concurrent in-flight drained hints per target. Default: 16. */
  maxInFlightPerTarget?: number;
}

const DEFAULT_RETENTION_MS = 4 * 60 * 60 * 1000;
const DEFAULT_MAX_QUEUE_DEPTH = 10_000;
const DEFAULT_MAX_IN_FLIGHT = 16;

/**
 * In-memory FIFO bookkeeping for one target. The durable copy lives in the
 * `QueueStore`; this mirror tracks ordering, expiration, and in-flight
 * checkout state.
 */
interface QueuedHint {
  hint: Hint;
  /** True while the hint is checked out by a drain() iterator. */
  inFlight: boolean;
}

/** Per-target queue state — store + in-memory mirror + concurrency book. */
class TargetQueue {
  /** FIFO of queued hints (oldest at index 0). Mirrors the store's order. */
  hints: QueuedHint[] = [];
  /** The per-target durable store. Lazily started on first use. */
  store: QueueStore;
  storeStarted = false;
  /** Single mutex serializing append/ack at the queue level. */
  writeChain: Promise<void> = Promise.resolve();
  /** Currently in-flight count (gates drain throughput). */
  inFlightCount = 0;

  constructor(store: QueueStore) {
    this.store = store;
  }
}

export class HintedHandoffQueue extends EventEmitter {
  private readonly opts: Required<
    Omit<HintedHandoffOptions, 'dataDir' | 'queueStoreFactory'>
  > & { dataDir?: string };
  private readonly storeFactory: QueueStoreFactory;
  private readonly targets = new Map<string, TargetQueue>();
  /** Reverse index: hintId → (targetNodeId, hintRef). */
  private readonly hintIndex = new Map<
    string,
    { targetNodeId: string; queued: QueuedHint }
  >();
  private started = false;
  private expirationTimer?: NodeJS.Timeout;

  constructor(opts: HintedHandoffOptions = {}) {
    super();
    this.opts = {
      dataDir: opts.dataDir,
      retentionMs: opts.retentionMs ?? DEFAULT_RETENTION_MS,
      maxQueueDepth: opts.maxQueueDepth ?? DEFAULT_MAX_QUEUE_DEPTH,
      maxInFlightPerTarget: opts.maxInFlightPerTarget ?? DEFAULT_MAX_IN_FLIGHT,
    };

    // Resolve the store factory:
    //   1. Explicit factory wins.
    //   2. Else, if `dataDir` was provided, build a filesystem factory (legacy
    //      convenience — the option is documented as deprecated).
    //   3. Else, default to in-memory (the documented test-only default).
    if (opts.queueStoreFactory) {
      this.storeFactory = opts.queueStoreFactory;
    } else if (opts.dataDir) {
      const dataDir = opts.dataDir;
      this.storeFactory = (id: string) => new HintedHandoffTargetLog(dataDir, id);
    } else {
      this.storeFactory = (id: string) => new InMemoryQueueStore(id);
    }
  }

  /**
   * Start the queue. When the store factory produces durable stores
   * (filesystem-backed or otherwise), this also recovers any previously
   * stored hints into the in-memory FIFO mirror.
   *
   * For filesystem stores the legacy behavior is preserved: scan dataDir for
   * `handoff-*.log` files, reload each one, drop expired hints.
   */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;

    if (this.opts.dataDir) {
      await this.recoverFromDisk();
    }

    // Periodic expiration sweep — runs every minute or one quarter of the
    // retention window, whichever is smaller (with a 25ms floor so tests
    // with very short retentions still see expirations promptly). Unref'd
    // so it doesn't hold the process open.
    const interval = Math.max(
      25,
      Math.min(60_000, Math.floor(this.opts.retentionMs / 4)),
    );
    this.expirationTimer = setInterval(() => this.sweepExpired(), interval);
    this.expirationTimer.unref?.();
  }

  /**
   * Stop the queue. Calls `stop()` on each per-target store (durable stores
   * close file handles; in-memory stores no-op). Does NOT delete state —
   * hints remain durable across process restarts when the store is durable.
   */
  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    if (this.expirationTimer) {
      clearInterval(this.expirationTimer);
      this.expirationTimer = undefined;
    }

    for (const [, tq] of this.targets) {
      try {
        await tq.writeChain;
      } catch {
        /* swallow — surface only via prior reject */
      }
      if (tq.storeStarted && tq.store.stop) {
        await tq.store.stop();
        tq.storeStarted = false;
      }
    }
  }

  /**
   * Enqueue a hint for `targetNodeId`. The returned promise resolves only
   * after the hint is durable (or, for in-memory stores, immediately).
   *
   * Bounded by `maxQueueDepth`: if the queue is full, the oldest hint is
   * dropped and a `'queue-full'` event is emitted.
   */
  async enqueue(targetNodeId: string, payload: Buffer | string): Promise<string> {
    if (!this.started) {
      throw new NotStartedError('HintedHandoffQueue');
    }

    const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
    const id = newHintId();
    const now = Date.now();
    const expiresAt = now + this.opts.retentionMs;

    const tq = await this.getOrCreateTarget(targetNodeId);

    // Drop-oldest if we're at capacity. The drop is fully consummated
    // (durably + in-memory) before we accept the new hint.
    if (tq.hints.length >= this.opts.maxQueueDepth) {
      const dropped = tq.hints[0];
      await this.removeHint(targetNodeId, dropped.hint.id);
      this.emit('queue-full', {
        targetNodeId,
        dropped: dropped.hint,
      });
    }

    const hint: Hint = {
      id,
      targetNodeId,
      enqueuedAt: now,
      expiresAt,
      payload: buf,
    };

    // Serialize per-target writes via the writeChain.
    const op = tq.store.append(hint);
    tq.writeChain = tq.writeChain.then(() => op, () => op);
    await op;

    const queued: QueuedHint = { hint, inFlight: false };
    tq.hints.push(queued);
    this.hintIndex.set(id, { targetNodeId, queued });

    return id;
  }

  /**
   * Lazily yield queued hints for `targetNodeId`. Each yielded hint is marked
   * "in-flight"; the caller MUST eventually call ack(id) (success) or
   * nack(id) (transient failure — keeps it for retry).
   *
   * The iterator respects `maxInFlightPerTarget` — it will not yield a new
   * hint until previously-yielded hints are ack'd or nack'd back below the
   * limit.
   *
   * The iterator terminates when no more hints are available (or all
   * remaining hints are already in-flight).
   */
  drain(targetNodeId: string): AsyncIterable<Hint> {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- capture for async iterator closure
    const self = this;
    return {
      [Symbol.asyncIterator](): AsyncIterator<Hint> {
        return {
          async next(): Promise<IteratorResult<Hint>> {
            const tq = self.targets.get(targetNodeId);
            if (!tq) return { done: true, value: undefined };

            // Wait for an in-flight slot (cooperative — small backoff loop,
            // bounded by the caller eventually ack-ing).
            while (tq.inFlightCount >= self.opts.maxInFlightPerTarget) {
              await new Promise((r) => setTimeout(r, 5));
            }

            // Find the oldest non-in-flight, non-expired hint.
            const now = Date.now();
            for (const queued of tq.hints) {
              if (queued.inFlight) continue;
              if (queued.hint.expiresAt <= now) continue; // expired sweep will GC
              queued.inFlight = true;
              tq.inFlightCount++;
              return { done: false, value: queued.hint };
            }

            return { done: true, value: undefined };
          },
        };
      },
    };
  }

  /**
   * Mark a previously-drained hint as successfully delivered. The hint is
   * removed from the in-memory queue and the store's durable copy before
   * this promise resolves.
   */
  async ack(hintId: string): Promise<void> {
    const entry = this.hintIndex.get(hintId);
    if (!entry) return;

    const tq = this.targets.get(entry.targetNodeId);
    if (!tq) return;

    if (entry.queued.inFlight) {
      tq.inFlightCount = Math.max(0, tq.inFlightCount - 1);
      entry.queued.inFlight = false;
    }

    await this.removeHint(entry.targetNodeId, hintId);
  }

  /**
   * Mark a previously-drained hint as transiently failed. Leaves it in the
   * queue (durable AND in-memory) for the next drain pass to retry.
   */
  async nack(hintId: string): Promise<void> {
    const entry = this.hintIndex.get(hintId);
    if (!entry) return;
    const tq = this.targets.get(entry.targetNodeId);
    if (!tq) return;
    if (entry.queued.inFlight) {
      tq.inFlightCount = Math.max(0, tq.inFlightCount - 1);
      entry.queued.inFlight = false;
    }
    // Notify the store as well — most impls treat this as a no-op, but
    // custom impls may use it to clear in-flight bookkeeping of their own.
    await tq.store.nack(hintId);
  }

  /** Total number of pending hints across all targets. */
  size(): number {
    let n = 0;
    for (const [, tq] of this.targets) n += tq.hints.length;
    return n;
  }

  /** Pending hints for a single target. */
  sizeFor(targetNodeId: string): number {
    return this.targets.get(targetNodeId)?.hints.length ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  /**
   * Get or lazily create the per-target queue + store. The store's `start()`
   * is invoked on first use so durable impls open their file handles only
   * for targets that actually have hints.
   */
  private async getOrCreateTarget(targetNodeId: string): Promise<TargetQueue> {
    let tq = this.targets.get(targetNodeId);
    if (!tq) {
      tq = new TargetQueue(this.storeFactory(targetNodeId));
      this.targets.set(targetNodeId, tq);
    }
    if (!tq.storeStarted && tq.store.start) {
      await tq.store.start();
      tq.storeStarted = true;
    } else if (!tq.storeStarted) {
      tq.storeStarted = true;
    }
    return tq;
  }

  /**
   * Remove a single hint from a target's in-memory queue + durable store.
   * Serialized through the writeChain.
   */
  private async removeHint(targetNodeId: string, hintId: string): Promise<void> {
    const tq = this.targets.get(targetNodeId);
    if (!tq) return;
    const idx = tq.hints.findIndex((h) => h.hint.id === hintId);
    if (idx === -1) return;

    tq.hints.splice(idx, 1);
    this.hintIndex.delete(hintId);

    const op = tq.store.ack(hintId);
    tq.writeChain = tq.writeChain.then(() => op, () => op);
    await op;
  }

  /**
   * Filesystem-recovery convenience for the legacy `dataDir` option. Scans
   * the directory for `handoff-*.log` files and pre-creates a target queue
   * (with its store started) for each one, dropping expired hints.
   *
   * Only invoked when `dataDir` is set. Custom QueueStore factories are
   * responsible for their own recovery (typically inside `start()`).
   */
  private async recoverFromDisk(): Promise<void> {
    if (!this.opts.dataDir) return;
    const fs = await import('fs/promises');
    let files: string[] = [];
    try {
      files = await fs.readdir(this.opts.dataDir);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      return;
    }
    const now = Date.now();
    for (const file of files) {
      const m = file.match(/^handoff-(.+)\.log$/);
      if (!m) continue;
      const targetNodeId = m[1];
      const tq = await this.getOrCreateTarget(targetNodeId);

      // The store has already recovered itself in start(); we read its
      // current FIFO via drain() and rebuild our in-memory mirror, dropping
      // already-expired hints (calling ack on each so the store compacts).
      const expiredIds: string[] = [];
      for await (const h of tq.store.drain()) {
        if (h.expiresAt <= now) {
          expiredIds.push(h.id);
          continue;
        }
        const queued: QueuedHint = { hint: h, inFlight: false };
        tq.hints.push(queued);
        this.hintIndex.set(h.id, { targetNodeId, queued });
      }
      for (const id of expiredIds) {
        await tq.store.ack(id);
      }
    }
  }

  /** Periodic expiration sweep. Removes expired hints, fires events. */
  private sweepExpired(): void {
    const now = Date.now();
    for (const [targetNodeId, tq] of this.targets) {
      const expiredIds: string[] = [];
      for (const queued of tq.hints) {
        if (queued.hint.expiresAt <= now && !queued.inFlight) {
          expiredIds.push(queued.hint.id);
        }
      }
      for (const id of expiredIds) {
        const entry = this.hintIndex.get(id);
        const expired = entry?.queued.hint;
        // Fire-and-forget removal.
        void this.removeHint(targetNodeId, id);
        if (expired) this.emit('hint-expired', expired);
      }
    }
  }
}
