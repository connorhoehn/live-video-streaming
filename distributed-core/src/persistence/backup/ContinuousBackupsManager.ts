/**
 * ContinuousBackupsManager — tracks per-partition PITR (Point-In-Time Recovery)
 * enabled/disabled state.
 *
 * The actual PITR mechanics (WAL append, snapshot restore) are handled by
 * other components. This manager only tracks the user-facing enabled/disabled
 * toggle and computes the restorable time window.
 */

export interface ContinuousBackupsStatus {
  enabled: boolean;
  /** Epoch ms of the earliest restorable point (undefined if PITR disabled). */
  earliestRestorableDateTime?: number;
  /** Epoch ms of the latest restorable point (undefined if PITR disabled). */
  latestRestorableDateTime?: number;
}

export class ContinuousBackupsManager {
  private state: Map<string, { enabled: boolean; enabledAt?: number }> = new Map();
  /** Retention window in ms. Default 35 days. */
  private readonly retentionMs: number;

  constructor(options?: { retentionDays?: number }) {
    this.retentionMs = (options?.retentionDays ?? 35) * 24 * 60 * 60 * 1000;
  }

  /**
   * Get the PITR status for a partition.
   * Partitions not explicitly configured default to disabled.
   */
  getStatus(partitionId: string): ContinuousBackupsStatus {
    const entry = this.state.get(partitionId);
    if (!entry || !entry.enabled) {
      return { enabled: false };
    }
    const now = Date.now();
    const earliest = Math.max(entry.enabledAt ?? now, now - this.retentionMs);
    return {
      enabled: true,
      earliestRestorableDateTime: earliest,
      latestRestorableDateTime: now,
    };
  }

  /**
   * Enable or disable PITR for a partition.
   */
  setEnabled(partitionId: string, enabled: boolean): void {
    const existing = this.state.get(partitionId);
    if (enabled) {
      this.state.set(partitionId, {
        enabled: true,
        enabledAt: existing?.enabledAt ?? Date.now(),
      });
    } else {
      this.state.set(partitionId, { enabled: false });
    }
  }

  /**
   * Check if PITR is enabled for a partition.
   */
  isEnabled(partitionId: string): boolean {
    return this.state.get(partitionId)?.enabled ?? false;
  }
}
