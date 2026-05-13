/**
 * Streaming subscribe primitive (T8 / library-expansion-3).
 *
 * Push-style consumer abstraction: "give me a queue and a handler; you
 * manage the worker pool, ack/nack, visibility heartbeats, and graceful
 * shutdown." Composes T5 (long-polling receive) with consumer-supplied
 * ack/nack semantics and an optional visibility-timeout heartbeat for
 * long-running handlers.
 *
 * Library does NOT ship a queue — the consumer wires a structural
 * `SubscribableQueue<T, L>` adapter over their own state machine /
 * blockingReceive composition. The adapter has four entry points:
 *
 *   receive(workerId, opts) → Promise<L | null>      // long-poll
 *   ack(lease)              → Promise<void>           // success
 *   nack(lease, { retry? }) → Promise<void>           // failure (retry or DLQ)
 *   extendVisibility?(lease, additionalMs) → Promise<void>  // optional heartbeat
 *
 * Auto-ack mode (the only mode shipped here):
 *   - Handler resolves with `{ kind: 'ack' }` or `void`     → queue.ack(lease)
 *   - Handler resolves with `{ kind: 'nack', retry? }`      → queue.nack(lease, { retry })
 *   - Handler throws                                         → queue.nack(lease, { retry: true })
 *
 * Manual-ack mode (where the handler itself calls ack/nack via the
 * context object) is intentionally deferred — the auto-ack shape covers
 * the documented job-queue / consumer pattern, and manual mode adds
 * surface area (lease leak risk if the handler forgets to ack) without
 * a current consumer ask. File a follow-up when one surfaces.
 *
 * Visibility heartbeat: opt-in via `visibilityRenewMs` AND a
 * `queue.extendVisibility` implementation. If `visibilityRenewMs` is set
 * but the queue does not expose `extendVisibility`, the heartbeat is a
 * silent no-op (onError fires once at start time so the consumer notices
 * the misconfiguration).
 *
 * Stop semantics:
 *   - `stop()` (default `{ drain: true }`) → set running=false, wait for
 *     in-flight handlers to complete naturally. If `timeoutMs` is set
 *     and elapses, fire the AbortSignal and wait again briefly before
 *     returning.
 *   - `stop({ drain: false })` → fire AbortSignal immediately. Handlers
 *     that respect the signal can self-cancel; handlers that ignore it
 *     run to completion (we do not synchronously kill them).
 *
 * Backpressure: the worker-pool concurrency IS the backpressure — there
 * is no internal buffer between receive and handler. The library does
 * not pre-fetch.
 */

import type { Envelope } from '../envelope/Envelope';

// =============================================================================
// Types
// =============================================================================

/**
 * Minimum lease shape the subscriber needs from the consumer's queue.
 * Consumers' richer lease types satisfy this structurally.
 */
export interface SubscriberLease<T> {
  readonly envelope: Envelope<T>;
  /** Attempt count visible to the handler context (0 on first attempt). */
  readonly attemptCount?: number;
}

/** Adapter contract over the consumer's queue. */
export interface SubscribableQueue<T, L extends SubscriberLease<T>> {
  /**
   * Long-poll for the next available lease. Resolves with `null` on
   * timeout; otherwise returns a lease whose visibility is held for at
   * least `visibilityMs`.
   */
  receive(
    workerId: string,
    opts: { timeoutMs: number; visibilityMs: number },
  ): Promise<L | null>;

  /** Acknowledge successful processing — remove the work. */
  ack(lease: L): Promise<void>;

  /**
   * Negative-acknowledge — return work to the queue (retry=true / default)
   * or signal the queue to route to its configured DLQ (retry=false).
   * The library does NOT call into a DLQ directly; the consumer's queue
   * adapter decides how to route.
   */
  nack(lease: L, opts?: { retry?: boolean }): Promise<void>;

  /**
   * Optional: extend the lease's visibility window during a long
   * handler run. When omitted, the subscriber's heartbeat is a no-op.
   */
  extendVisibility?(lease: L, additionalMs: number): Promise<void>;
}

/** Handler return value (or `void`, treated as ack). */
export type HandlerResult = { kind: 'ack' } | { kind: 'nack'; retry?: boolean };

/** Per-handler-invocation context. */
export interface HandlerContext {
  /**
   * Aborts when `subscriber.stop({ drain: false })` is called, or when
   * a drain-with-timeout exceeds its budget. Handlers that respect this
   * signal can return early; handlers that ignore it run to completion.
   */
  readonly signal: AbortSignal;
  /** Attempt count visible from the lease (0 if not provided). */
  readonly attemptCount: number;
  /** Worker id the handler is running on. Useful for log scoping. */
  readonly workerId: string;
}

/** Handler signature. */
export type Handler<T> = (
  env: Envelope<T>,
  ctx: HandlerContext,
) => Promise<HandlerResult | void>;

/** Phase tag for `onError` callbacks. */
export type ErrorPhase = 'receive' | 'handler' | 'ack' | 'nack' | 'extend' | 'config';

/** `onError` callback context. */
export interface ErrorContext {
  phase: ErrorPhase;
  workerId: string;
}

/** Options for `Subscriber.start` / constructor. */
export interface SubscribeOptions<T, L extends SubscriberLease<T>> {
  queue: SubscribableQueue<T, L>;
  handler: Handler<T>;
  /** Worker pool size. Must be >= 1. */
  concurrency: number;
  /**
   * Timeout passed to `queue.receive` for each long-poll. Defaults to
   * 30_000 ms. Workers loop on receive timeouts.
   */
  receiveTimeoutMs?: number;
  /** Initial visibility window passed to `queue.receive`. */
  visibilityTimeoutMs: number;
  /**
   * If set AND `queue.extendVisibility` is available, the subscriber
   * runs a heartbeat that calls `extendVisibility(lease,
   * visibilityTimeoutMs)` every `visibilityRenewMs` ms while the
   * handler is in-flight.
   */
  visibilityRenewMs?: number;
  /**
   * Worker id naming prefix (default `'sub'`). Workers are numbered
   * `<prefix>-<index>` starting at 0.
   */
  workerIdPrefix?: string;
  /**
   * Optional error callback. Fires for every internal failure (receive,
   * handler-throw, ack-fail, nack-fail, extend-fail, config). Handlers
   * that throw are auto-nacked with retry=true; the callback is for
   * observability only.
   */
  onError?: (err: unknown, ctx: ErrorContext) => void;
}

/** Options for `Subscriber.stop`. */
export interface StopOptions {
  /** Default true. When false, fires AbortSignal immediately. */
  drain?: boolean;
  /**
   * Hard ceiling on stop duration (ms). When elapsed, fires the
   * AbortSignal (if not already) and resolves with whatever workers
   * remain outstanding.
   */
  timeoutMs?: number;
}

/** Return value of `Subscriber.stop`. */
export interface StopResult {
  /** Workers that completed their loop cleanly. */
  drained: number;
  /** Workers that did not complete before the hard timeout. */
  outstanding: number;
  /** Wall-clock duration of stop (ms). */
  durationMs: number;
}

/** Subscriber contract. */
export interface Subscriber {
  start(): Promise<void>;
  stop(opts?: StopOptions): Promise<StopResult>;
  isRunning(): boolean;
}

// =============================================================================
// Reference impl
// =============================================================================

const DEFAULT_RECEIVE_TIMEOUT_MS = 30_000;
const DEFAULT_WORKER_PREFIX = 'sub';

/** Reference subscriber over `SubscribableQueue<T, L>`. */
export class InMemorySubscriber<T, L extends SubscriberLease<T>> implements Subscriber {
  private readonly opts: Required<
    Omit<
      SubscribeOptions<T, L>,
      'visibilityRenewMs' | 'onError'
    >
  > & {
    visibilityRenewMs: number | undefined;
    onError: ((err: unknown, ctx: ErrorContext) => void) | undefined;
  };

  private running = false;
  private workers: Promise<void>[] = [];
  private abortController: AbortController | null = null;
  private startedOnce = false;

  constructor(options: SubscribeOptions<T, L>) {
    if (options.concurrency < 1) {
      throw new Error('concurrency must be >= 1');
    }
    if (options.visibilityTimeoutMs <= 0) {
      throw new Error('visibilityTimeoutMs must be > 0');
    }
    this.opts = {
      queue: options.queue,
      handler: options.handler,
      concurrency: options.concurrency,
      receiveTimeoutMs: options.receiveTimeoutMs ?? DEFAULT_RECEIVE_TIMEOUT_MS,
      visibilityTimeoutMs: options.visibilityTimeoutMs,
      visibilityRenewMs: options.visibilityRenewMs,
      workerIdPrefix: options.workerIdPrefix ?? DEFAULT_WORKER_PREFIX,
      onError: options.onError,
    };
  }

  isRunning(): boolean {
    return this.running;
  }

  async start(): Promise<void> {
    if (this.running) return;
    if (this.startedOnce) {
      throw new Error('Subscriber cannot be restarted after stop');
    }
    this.startedOnce = true;
    this.running = true;
    this.abortController = new AbortController();

    if (
      this.opts.visibilityRenewMs !== undefined &&
      typeof this.opts.queue.extendVisibility !== 'function'
    ) {
      // Misconfiguration: surface once and continue (heartbeat is a no-op).
      this.fireOnError(
        new Error(
          'visibilityRenewMs is set but queue.extendVisibility is not implemented; heartbeat will not extend leases',
        ),
        { phase: 'config', workerId: '' },
      );
    }

    this.workers = [];
    for (let i = 0; i < this.opts.concurrency; i++) {
      const workerId = `${this.opts.workerIdPrefix}-${i}`;
      this.workers.push(this.runWorker(workerId));
    }
  }

  async stop(opts: StopOptions = {}): Promise<StopResult> {
    const drain = opts.drain ?? true;
    const timeoutMs = opts.timeoutMs;
    const startMs = Date.now();

    if (!this.running) {
      return { drained: 0, outstanding: 0, durationMs: 0 };
    }

    this.running = false;

    if (!drain) {
      this.abortController?.abort();
    }

    const workerPromises = this.workers;
    let drained = 0;
    let outstanding = 0;

    if (timeoutMs === undefined) {
      // Wait indefinitely for all workers to drain.
      await Promise.all(workerPromises);
      drained = workerPromises.length;
    } else {
      const tracked = workerPromises.map((p) =>
        p.then(() => ({ done: true })).catch((_err: unknown) => ({ done: true })),
      );
      const timeout = new Promise<{ done: false }>((resolve) =>
        setTimeout(() => resolve({ done: false }), timeoutMs),
      );
      // Wait until either all done or timeout.
      const anyDoneOrTimeout = await Promise.race([
        Promise.all(tracked).then(() => 'all-done' as const),
        timeout.then(() => 'timeout' as const),
      ]);

      if (anyDoneOrTimeout === 'all-done') {
        drained = workerPromises.length;
      } else {
        // Timeout reached. Fire abort if not already, then give workers
        // a brief grace period to react before counting them as outstanding.
        if (!this.abortController?.signal.aborted) {
          this.abortController?.abort();
        }
        // Best-effort settle.
        const settled = await Promise.race([
          Promise.all(tracked).then(() => 'all-done' as const),
          new Promise<'still-running'>((resolve) =>
            setTimeout(() => resolve('still-running'), 50),
          ),
        ]);
        if (settled === 'all-done') {
          drained = workerPromises.length;
        } else {
          // Still some outstanding. Count what's settled vs not.
          const results = await Promise.all(
            workerPromises.map((p) =>
              Promise.race([
                p.then(() => 'done' as const).catch((_err: unknown) => 'done' as const),
                new Promise<'pending'>((r) => setImmediate(() => r('pending'))),
              ]),
            ),
          );
          drained = results.filter((r) => r === 'done').length;
          outstanding = results.length - drained;
        }
      }
    }

    return { drained, outstanding, durationMs: Date.now() - startMs };
  }

  // ---- internals -----------------------------------------------------------

  private async runWorker(workerId: string): Promise<void> {
    while (this.running) {
      let lease: L | null = null;
      try {
        lease = await this.opts.queue.receive(workerId, {
          timeoutMs: this.opts.receiveTimeoutMs,
          visibilityMs: this.opts.visibilityTimeoutMs,
        });
      } catch (err: unknown) {
        this.fireOnError(err, { phase: 'receive', workerId });
        if (!this.running) break;
        // Brief backoff to avoid tight error loops.
        await sleep(50);
        continue;
      }

      if (lease === null) continue;
      if (!this.running) {
        // Shutdown started while we held a lease — return it so it
        // becomes someone else's problem (with retry).
        await this.safeNack(lease, true, workerId);
        break;
      }

      const heartbeatHandle = this.startHeartbeat(lease, workerId);
      const ctx: HandlerContext = {
        signal: this.abortController!.signal,
        attemptCount: lease.attemptCount ?? 0,
        workerId,
      };

      let result: HandlerResult = { kind: 'ack' };
      try {
        const ret = await this.opts.handler(lease.envelope, ctx);
        if (ret !== undefined) result = ret;
      } catch (err: unknown) {
        this.fireOnError(err, { phase: 'handler', workerId });
        result = { kind: 'nack', retry: true };
      } finally {
        clearInterval(heartbeatHandle);
      }

      try {
        if (result.kind === 'ack') {
          await this.opts.queue.ack(lease);
        } else {
          await this.opts.queue.nack(lease, { retry: result.retry ?? true });
        }
      } catch (err: unknown) {
        this.fireOnError(err, {
          phase: result.kind === 'ack' ? 'ack' : 'nack',
          workerId,
        });
      }
    }
  }

  private startHeartbeat(lease: L, workerId: string): ReturnType<typeof setInterval> | undefined {
    if (
      this.opts.visibilityRenewMs === undefined ||
      typeof this.opts.queue.extendVisibility !== 'function'
    ) {
      return undefined;
    }
    const renewMs = this.opts.visibilityRenewMs;
    const extend = this.opts.queue.extendVisibility.bind(this.opts.queue);
    const visibilityTimeoutMs = this.opts.visibilityTimeoutMs;

    const handle = setInterval(() => {
      void (async () => {
        try {
          await extend(lease, visibilityTimeoutMs);
        } catch (err: unknown) {
          this.fireOnError(err, { phase: 'extend', workerId });
        }
      })();
    }, renewMs);

    return handle;
  }

  private async safeNack(lease: L, retry: boolean, workerId: string): Promise<void> {
    try {
      await this.opts.queue.nack(lease, { retry });
    } catch (err: unknown) {
      this.fireOnError(err, { phase: 'nack', workerId });
    }
  }

  private fireOnError(err: unknown, ctx: ErrorContext): void {
    if (!this.opts.onError) return;
    try {
      this.opts.onError(err, ctx);
    } catch {
      // Don't let user callback failures kill the worker.
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
