// Workqueue — rate-limited, deduplicating work queue for K8s controllers.
//
// Mirrors controller-runtime's workqueue.RateLimitingInterface:
//   - Keys are namespace/name strings.
//   - Duplicate enqueues while the key is pending are silently dropped.
//   - Failed items are re-enqueued with exponential backoff (capped at maxBackoff).
//   - process(fn) drains the queue one item at a time; call it in a loop.
//
// Usage:
//   const q = new Workqueue({ name: 'workload-controller' });
//   q.add('default/my-workload');
//   const key = await q.get();         // blocks until an item is available
//   try {
//     await reconcile(key);
//     q.done(key);
//   } catch {
//     q.addAfter(key, q.backoffFor(key));  // re-enqueue with backoff
//   }

export interface WorkqueueOptions {
  name: string;
  /** Initial backoff on first failure (ms). Default: 500. */
  baseBackoffMs?: number;
  /** Maximum backoff after many failures (ms). Default: 60_000. */
  maxBackoffMs?: number;
}

export class Workqueue {
  readonly name: string;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;

  // Items waiting to be processed (in order).
  private readonly queue: string[] = [];
  // Set of keys currently queued (for O(1) dedup).
  private readonly queued = new Set<string>();
  // Keys currently being processed (get() was called but done() not yet).
  private readonly processing = new Set<string>();
  // Failure counts per key — drives backoff calculation.
  private readonly failures = new Map<string, number>();
  // Pending timers for addAfter.
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  // Waiters blocked on get() when queue is empty.
  private readonly waiters: Array<(key: string) => void> = [];

  constructor(opts: WorkqueueOptions) {
    this.name = opts.name;
    this.baseBackoffMs = opts.baseBackoffMs ?? 500;
    this.maxBackoffMs = opts.maxBackoffMs ?? 60_000;
  }

  // Enqueue a key immediately. Deduplicates: no-op if key is already queued.
  add(key: string): void {
    if (this.queued.has(key)) return;
    this.queued.add(key);
    this.queue.push(key);
    this.flush();
  }

  // Enqueue a key after a delay.
  addAfter(key: string, delayMs: number): void {
    // Cancel any existing timer for this key.
    const existing = this.timers.get(key);
    if (existing) clearTimeout(existing);

    if (delayMs <= 0) {
      this.timers.delete(key);
      this.add(key);
      return;
    }

    const t = setTimeout(() => {
      this.timers.delete(key);
      this.add(key);
    }, delayMs);
    this.timers.set(key, t);
  }

  // Get the next item. Resolves when one is available.
  get(): Promise<string> {
    if (this.queue.length > 0) {
      const key = this.queue.shift()!;
      this.queued.delete(key);
      this.processing.add(key);
      return Promise.resolve(key);
    }
    return new Promise<string>((resolve) => {
      this.waiters.push(resolve);
    });
  }

  // Mark a key as successfully processed. Resets its failure count.
  done(key: string): void {
    this.processing.delete(key);
    this.failures.delete(key);
  }

  // Mark a key as failed and re-enqueue with exponential backoff.
  fail(key: string): void {
    this.processing.delete(key);
    const count = (this.failures.get(key) ?? 0) + 1;
    this.failures.set(key, count);
    this.addAfter(key, this.backoffFor(key));
  }

  // Compute the current backoff for a key (exponential, capped at maxBackoffMs).
  backoffFor(key: string): number {
    const count = this.failures.get(key) ?? 0;
    const backoff = this.baseBackoffMs * Math.pow(2, Math.min(count, 20));
    return Math.min(backoff, this.maxBackoffMs);
  }

  // Pending item count (excluding in-progress items).
  get length(): number {
    return this.queue.length;
  }

  // Shutdown — cancels pending timers. In-flight get() calls will never resolve.
  shutdown(): void {
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
  }

  private flush(): void {
    while (this.waiters.length > 0 && this.queue.length > 0) {
      const waiter = this.waiters.shift()!;
      const key = this.queue.shift()!;
      this.queued.delete(key);
      this.processing.add(key);
      waiter(key);
    }
  }
}
