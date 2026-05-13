/**
 * LogReplicaReceiver — receives and stores log entries shipped from a
 * storage node's LogReplicator.
 *
 * This is the "log replica" side described in the 2022 DynamoDB paper:
 * a lightweight node that stores only the WAL (not the full B-tree/LSM
 * data). It provides an additional durability layer and can supply
 * recent writes for recovery if the primary storage node fails.
 *
 * Storage: configurable ring buffer (in-memory) with retention by count.
 * Supports range queries by sequence number for recovery reads.
 *
 * Generic over entry type `E` to match LogReplicator<E>.
 */

import type { SequencedEntry, LogReplicaTransport } from './LogReplicator';

export interface LogReplicaReceiverConfig {
  /** Maximum number of entries to retain. Default: 100000 */
  maxEntries?: number;
}

/**
 * Stores log entries received from a LogReplicator.
 * Acts as an append-only log with ring-buffer semantics for memory bounds.
 */
export class LogReplicaReceiver<E> {
  private readonly maxEntries: number;

  /** Append-only log of sequenced entries */
  private entries: SequencedEntry<E>[] = [];
  /** Highest acknowledged sequence number */
  private highestAckSeq = 0;

  constructor(config?: LogReplicaReceiverConfig) {
    this.maxEntries = config?.maxEntries ?? 100000;
  }

  /**
   * Receive a batch of entries. Stores them and returns the highest
   * sequence number in the batch as acknowledgment.
   */
  receive(entries: SequencedEntry<E>[]): number {
    if (entries.length === 0) return this.highestAckSeq;

    for (const entry of entries) {
      // Skip duplicates (idempotent receive)
      if (entry.seq <= this.highestAckSeq) continue;

      this.entries.push(entry);

      if (entry.seq > this.highestAckSeq) {
        this.highestAckSeq = entry.seq;
      }
    }

    // Enforce retention limits
    this.evict();

    return this.highestAckSeq;
  }

  /**
   * Get the highest acknowledged sequence number.
   */
  getAcknowledgedSeq(): number {
    return this.highestAckSeq;
  }

  /**
   * Query entries by sequence number range (inclusive).
   * Used for recovery — a failed storage node can read back its recent
   * writes from this log replica.
   */
  getEntries(fromSeq: number, toSeq?: number): SequencedEntry<E>[] {
    const end = toSeq ?? this.highestAckSeq;
    return this.entries.filter(e => e.seq >= fromSeq && e.seq <= end);
  }

  /**
   * Get all stored entries.
   */
  getAllEntries(): SequencedEntry<E>[] {
    return [...this.entries];
  }

  /**
   * Get the number of stored entries.
   */
  getEntryCount(): number {
    return this.entries.length;
  }

  /**
   * Get entries as plain entry objects (without sequence metadata).
   * Useful for replaying into a store during recovery.
   */
  getRawEntries(fromSeq: number, toSeq?: number): E[] {
    return this.getEntries(fromSeq, toSeq).map(e => e.entry);
  }

  /**
   * Check if a specific sequence number has been received.
   */
  hasSeq(seq: number): boolean {
    if (seq > this.highestAckSeq) return false;
    return this.entries.some(e => e.seq === seq);
  }

  /**
   * Get the lowest sequence number still stored.
   * Returns 0 if empty.
   */
  getLowestSeq(): number {
    if (this.entries.length === 0) return 0;
    return this.entries[0].seq;
  }

  /**
   * Clear all stored entries (e.g., after successful recovery).
   */
  clear(): void {
    this.entries = [];
    this.highestAckSeq = 0;
  }

  /**
   * Evict entries exceeding retention limits.
   * Removes oldest entries when count exceeds maxEntries.
   */
  private evict(): void {
    if (this.entries.length > this.maxEntries) {
      this.entries = this.entries.slice(this.entries.length - this.maxEntries);
    }
  }
}

/**
 * In-memory transport that directly connects a LogReplicator to a
 * LogReplicaReceiver. Useful for testing and single-process deployments.
 */
export class InMemoryLogReplicaTransport<E> implements LogReplicaTransport<E> {
  private readonly receiver: LogReplicaReceiver<E>;

  constructor(receiver: LogReplicaReceiver<E>) {
    this.receiver = receiver;
  }

  async send(entries: SequencedEntry<E>[]): Promise<number> {
    return this.receiver.receive(entries);
  }

  async getAcknowledgedSeq(): Promise<number> {
    return this.receiver.getAcknowledgedSeq();
  }
}
