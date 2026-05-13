/**
 * Phase B3 — DurableChangeFeed configuration types.
 *
 * Separated into their own module so consumers can import options types
 * without pulling in the full implementation (useful for factory patterns
 * and dependency-injection containers).
 */

/**
 * Configuration for `DurableChangeFeed`. All fields except `dataDir` have
 * sensible defaults suitable for production use.
 */
export interface DurableChangeFeedOptions {
  /**
   * Directory where segment files are stored. Created on `start()` if it
   * does not exist. Each DurableChangeFeed instance MUST have its own
   * dedicated directory — sharing is undefined behavior.
   */
  dataDir: string;

  /**
   * Maximum size (in bytes) of the active segment before rotation.
   * Default: 64 MiB.
   */
  segmentSizeBytes?: number;

  /**
   * Maximum age (in milliseconds) of a rotated segment before it is pruned.
   * Default: 86_400_000 (24 hours).
   */
  retentionMs?: number;

  /**
   * Maximum total size (in bytes) of all retained segments. Oldest segments
   * are pruned first when exceeded. Default: Infinity (unlimited).
   */
  retentionBytes?: number;

  /**
   * Interval (in milliseconds) between fsync calls on the active segment.
   * A shorter interval reduces the window of data loss on power failure at
   * the cost of I/O. Default: 1000 (1 second).
   */
  fsyncIntervalMs?: number;
}
