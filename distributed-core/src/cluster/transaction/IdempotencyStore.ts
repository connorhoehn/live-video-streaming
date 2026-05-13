/**
 * Idempotency store — deduplicates client request tokens for
 * two-phase transactions.
 *
 * The coordinator checks this store before executing a transaction.
 * If a matching token is found, the cached result is returned without
 * re-executing the transaction.
 */

import type { TwoPhaseTransactionResult } from './TwoPhaseTransactionCoordinator';

/**
 * Abstract idempotency store. Consumers may provide a distributed
 * implementation (e.g., Redis-backed); the default in-memory
 * implementation is suitable for single-node deployments and tests.
 */
export interface IdempotencyStore {
  /** Retrieve a cached result by client request token. Returns null if not found or expired. */
  get(token: string): Promise<TwoPhaseTransactionResult | null>;

  /** Store a result keyed by client request token with a TTL. */
  put(token: string, result: TwoPhaseTransactionResult, ttlMs: number): Promise<void>;

  /** Check existence without retrieving the full result. */
  has(token: string): Promise<boolean>;
}

/**
 * In-memory idempotency store with TTL-based auto-eviction.
 *
 * Entries are evicted lazily on access (get/has) and eagerly via a
 * periodic sweep that runs every `sweepIntervalMs` (default: 60s).
 * The sweep timer is unref'd so it does not keep the event loop alive.
 */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, { result: TwoPhaseTransactionResult; expiresAt: number }>();
  private readonly sweepTimer: ReturnType<typeof setInterval>;

  constructor(sweepIntervalMs = 60_000) {
    this.sweepTimer = setInterval(() => this.sweep(), sweepIntervalMs);
    if (typeof (this.sweepTimer as unknown as { unref?: () => void }).unref === 'function') {
      (this.sweepTimer as unknown as { unref: () => void }).unref();
    }
  }

  async get(token: string): Promise<TwoPhaseTransactionResult | null> {
    const entry = this.entries.get(token);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this.entries.delete(token);
      return null;
    }
    return entry.result;
  }

  async put(token: string, result: TwoPhaseTransactionResult, ttlMs: number): Promise<void> {
    this.entries.set(token, { result, expiresAt: Date.now() + ttlMs });
  }

  async has(token: string): Promise<boolean> {
    const entry = this.entries.get(token);
    if (!entry) return false;
    if (Date.now() >= entry.expiresAt) {
      this.entries.delete(token);
      return false;
    }
    return true;
  }

  /** Stop the periodic sweep timer. Call when the store is no longer needed. */
  dispose(): void {
    clearInterval(this.sweepTimer);
  }

  private sweep(): void {
    const now = Date.now();
    for (const [token, entry] of this.entries) {
      if (now >= entry.expiresAt) {
        this.entries.delete(token);
      }
    }
  }
}
