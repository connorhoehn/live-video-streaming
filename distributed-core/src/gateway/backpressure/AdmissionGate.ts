/**
 * AdmissionGate — stateless in-flight admission control.
 *
 * Unlike BackpressureController (which manages per-key queues with batched
 * flushing and drop strategies), AdmissionGate is a simple counter-based
 * gate: acquire a slot before processing a request, release it when done.
 * When all slots are taken, `acquire()` returns false and the caller should
 * reject the request immediately (e.g. HTTP 503, CQL OVERLOADED).
 *
 * Use cases:
 *   - Coordinator-level write admission (cap in-flight mutations)
 *   - Connection-level request gating
 *   - Any scenario where you want "reject immediately" not "queue and flush"
 *
 * Thread-safe by JS event loop guarantee. No I/O, no timers, no allocation
 * on the hot path.
 */

export interface AdmissionGateOptions {
  /** Maximum concurrent in-flight operations. Must be >= 1. */
  maxConcurrent: number;
}

export interface AdmissionGateStats {
  /** Current number of acquired (in-flight) slots. */
  inFlight: number;
  /** Maximum capacity. */
  maxConcurrent: number;
  /** Total successful acquisitions since creation. */
  totalAcquired: number;
  /** Total rejections (acquire returned false) since creation. */
  totalRejected: number;
}

export class AdmissionGate {
  private readonly maxConcurrent: number;
  private inFlight = 0;
  private totalAcquired = 0;
  private totalRejected = 0;

  constructor(opts: AdmissionGateOptions) {
    if (opts.maxConcurrent < 1) {
      throw new Error('AdmissionGate: maxConcurrent must be >= 1');
    }
    this.maxConcurrent = opts.maxConcurrent;
  }

  /**
   * Try to acquire a slot. Returns true if granted, false if at capacity.
   * Caller MUST call `release()` exactly once after the operation completes
   * (use try/finally).
   */
  acquire(): boolean {
    if (this.inFlight >= this.maxConcurrent) {
      this.totalRejected++;
      return false;
    }
    this.inFlight++;
    this.totalAcquired++;
    return true;
  }

  /**
   * Release a previously-acquired slot. Must be called exactly once per
   * successful `acquire()`. Calling without a matching acquire throws.
   */
  release(): void {
    if (this.inFlight <= 0) {
      throw new Error('AdmissionGate: release() called without matching acquire()');
    }
    this.inFlight--;
  }

  /** Returns true when the gate is at capacity. */
  isSaturated(): boolean {
    return this.inFlight >= this.maxConcurrent;
  }

  /** Current utilization as a fraction [0, 1]. */
  utilization(): number {
    return this.inFlight / this.maxConcurrent;
  }

  /** Snapshot of gate statistics. */
  getStats(): AdmissionGateStats {
    return {
      inFlight: this.inFlight,
      maxConcurrent: this.maxConcurrent,
      totalAcquired: this.totalAcquired,
      totalRejected: this.totalRejected,
    };
  }
}
