/**
 * ReadRepairManager — generic inline read repair for quorum reads.
 *
 * After a quorum read selects the freshest response, this manager
 * asynchronously writes the fresh value back to any replica that returned
 * a stale version. This is fire-and-forget: the read response is not
 * blocked by the repair writes.
 *
 * Generic over key type `K` and value type `V`.
 *
 * Design:
 *   - After quorum read returns, the caller inspects individual replica
 *     responses to identify stale replicas (using FreshnessComparator).
 *   - For each stale replica, an async writeback of the freshest value is
 *     dispatched via ReadRepairTransport (fire-and-forget).
 *   - Repair failures are silently swallowed (they'll be corrected on
 *     the next read or by anti-entropy).
 */

/**
 * Transport interface for writing back repaired values to stale replicas.
 */
export interface ReadRepairTransport<K, V> {
  writeback(target: string, key: K, value: V): Promise<void>;
}

/**
 * Comparator interface to determine which of two values is fresher.
 */
export interface FreshnessComparator<V> {
  /**
   * Returns true if `a` is fresher (more recent) than `b`.
   */
  isFresher(a: V, b: V): boolean;
}

/**
 * A replica's response to a quorum read — includes the node identity and value.
 */
export interface ReplicaReadResponse<V> {
  nodeId: string;
  value: V | null;
}

export interface ReadRepairStats {
  repairsAttempted: number;
  repairsSucceeded: number;
  repairsFailed: number;
}

export interface ReadRepairManagerConfig {
  /** Enable/disable read repair. Default: true. */
  enabled?: boolean;
}

/**
 * Manages asynchronous read repair for stale replicas detected during
 * quorum reads. Generic over key type K and value type V.
 */
export class ReadRepairManager<K, V> {
  private readonly transport: ReadRepairTransport<K, V>;
  private readonly comparator: FreshnessComparator<V>;
  private readonly enabled: boolean;
  private stats: ReadRepairStats = {
    repairsAttempted: 0,
    repairsSucceeded: 0,
    repairsFailed: 0,
  };

  constructor(
    transport: ReadRepairTransport<K, V>,
    comparator: FreshnessComparator<V>,
    config?: ReadRepairManagerConfig,
  ) {
    this.transport = transport;
    this.comparator = comparator;
    this.enabled = config?.enabled ?? true;
  }

  /**
   * Inspect quorum read responses and trigger async repair for stale replicas.
   *
   * Identifies the freshest value using the FreshnessComparator, then writes
   * it back to any replica that returned a stale (or null) value.
   *
   * This method is fire-and-forget: it returns immediately and does not
   * block on the repair writes completing.
   *
   * @param key - The key that was read.
   * @param responses - All individual replica responses from the quorum read.
   */
  maybeRepair(key: K, responses: ReplicaReadResponse<V>[]): void {
    if (!this.enabled) return;
    if (responses.length <= 1) return;

    // Find the freshest value among all responses
    let freshestResponse: ReplicaReadResponse<V> | null = null;
    for (const resp of responses) {
      if (resp.value === null) continue;
      if (freshestResponse === null || freshestResponse.value === null) {
        freshestResponse = resp;
      } else if (this.comparator.isFresher(resp.value, freshestResponse.value)) {
        freshestResponse = resp;
      }
    }

    // Nothing to repair if no replica has a value
    if (!freshestResponse || freshestResponse.value === null) return;

    const freshestValue = freshestResponse.value;
    const staleReplicas: string[] = [];

    for (const resp of responses) {
      if (resp.nodeId === freshestResponse.nodeId) continue;

      // A replica is stale if it has no value or a less-fresh value
      if (resp.value === null) {
        staleReplicas.push(resp.nodeId);
      } else if (this.comparator.isFresher(freshestValue, resp.value)) {
        staleReplicas.push(resp.nodeId);
      }
    }

    if (staleReplicas.length === 0) return;

    // Fire-and-forget: dispatch repairs asynchronously
    this.dispatchRepairs(staleReplicas, key, freshestValue);
  }

  /**
   * Get read repair statistics.
   */
  getStats(): ReadRepairStats {
    return { ...this.stats };
  }

  /**
   * Reset statistics (for testing).
   */
  resetStats(): void {
    this.stats = { repairsAttempted: 0, repairsSucceeded: 0, repairsFailed: 0 };
  }

  /**
   * Check if read repair is enabled.
   */
  isEnabled(): boolean {
    return this.enabled;
  }

  // ─── Private ──────────────────────────────────────────────────────────────

  private dispatchRepairs(
    staleReplicas: string[],
    key: K,
    value: V,
  ): void {
    for (const replicaId of staleReplicas) {
      this.stats.repairsAttempted++;

      // Fire-and-forget — do not await
      this.transport.writeback(replicaId, key, value)
        .then(() => {
          this.stats.repairsSucceeded++;
        })
        .catch(() => {
          this.stats.repairsFailed++;
          // Silently swallowed — anti-entropy or next read will fix it
        });
    }
  }
}
