import type { RaftLogEntry, RaftClusterConfig, RaftSnapshot } from '../types';

/**
 * Generic Raft state machine interface. Implementers handle their own
 * command types; the abstract base class {@link RaftStateMachineBase}
 * provides the standard plumbing for `'config-change'` / `'noop'` and
 * snapshot bookkeeping that every Raft-backed state machine needs.
 *
 * The two type parameters allow strongly-typed user commands and
 * apply-result types. Use `unknown` if you don't care.
 *
 * Snapshot asymmetry:
 *   - `exportSnapshot()` returns the *user-defined* state. The Raft node
 *     wraps this in a {@link RaftSnapshot} envelope (adding
 *     lastIncludedIndex / lastIncludedTerm / clusterConfig / sessions)
 *     before handing it to the snapshot manager.
 *   - `importSnapshot()` receives the full envelope and the
 *     state-machine extracts user state plus metadata from it.
 *
 *   This asymmetry is preserved from the pre-F1 contract; F1 generalises
 *   the interface without breaking the existing call paths in
 *   {@link RaftNode}, {@link RaftSnapshotManager}, and
 *   {@link RaftEntityRegistry}.
 */
export interface IRaftStateMachine<TCommand = unknown, TResult = unknown> {
  /**
   * Apply a single committed entry. Idempotent over `entry.index` —
   * applying the same entry twice must produce the same end state.
   */
  apply(entry: RaftLogEntry<TCommand>): TResult;

  /**
   * Bulk apply for replay on startup. Default implementation calls
   * `apply` per entry; override for batch optimization.
   */
  applyBatch(entries: readonly RaftLogEntry<TCommand>[]): void;

  /** Highest log index applied. Used by RaftNode for snapshot timing. */
  readonly lastAppliedIndex: number;

  /** Term of the highest applied entry. */
  readonly lastAppliedTerm: number;

  /**
   * Current cluster configuration as understood by this state machine.
   * Updated when a `'config-change'` log entry is applied.
   */
  readonly clusterConfig: RaftClusterConfig;

  /**
   * Take a point-in-time snapshot of user-defined state. The Raft node
   * wraps this in a {@link RaftSnapshot} envelope before persisting.
   */
  exportSnapshot(): unknown;

  /**
   * Restore from a {@link RaftSnapshot} envelope (e.g., InstallSnapshot
   * RPC). The implementation extracts user state and Raft metadata.
   */
  importSnapshot(snap: RaftSnapshot): void;
}
