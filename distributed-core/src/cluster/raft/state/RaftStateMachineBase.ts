import { EventEmitter } from 'eventemitter3';
import type { IRaftStateMachine } from './IRaftStateMachine';
import type {
  RaftLogEntry,
  RaftClusterConfig,
  RaftSnapshot,
  RaftBuiltinCommand,
} from '../types';

/**
 * Abstract base class providing the standard Raft plumbing every state
 * machine needs:
 *  - Handling of built-in `'config-change'` and `'noop'` commands
 *  - Snapshot scaffolding (subclass provides
 *    {@link RaftStateMachineBase.exportUserState} /
 *    {@link RaftStateMachineBase.importUserState})
 *  - Commit-bookkeeping (`lastAppliedIndex`, `lastAppliedTerm`)
 *
 * Subclass and override {@link RaftStateMachineBase.applyCommand} to
 * handle your own command types. Built-in commands are intercepted
 * before `applyCommand` sees them.
 *
 * The class extends {@link EventEmitter} so subclasses can emit
 * domain-specific events (e.g. `'entity:created'`) for downstream
 * registries to consume.
 *
 * The two type parameters allow strongly-typed user commands and
 * apply-result types. `null` is returned for built-in commands.
 */
export abstract class RaftStateMachineBase<TCommand, TResult>
  extends EventEmitter
  implements IRaftStateMachine<TCommand | RaftBuiltinCommand, TResult | null>
{
  protected _lastAppliedIndex = 0;
  protected _lastAppliedTerm = 0;
  protected _clusterConfig: RaftClusterConfig;

  constructor(initialConfig: RaftClusterConfig) {
    super();
    this._clusterConfig = { ...initialConfig };
  }

  /**
   * Apply a user command. Built-in commands (`'config-change'`,
   * `'noop'`) are NOT routed here — the base class handles them.
   */
  protected abstract applyCommand(
    command: TCommand,
    entry: RaftLogEntry<TCommand>,
  ): TResult;

  /**
   * Snapshot the user-defined state. The base class adds the standard
   * Raft metadata (lastIncludedIndex, lastIncludedTerm, clusterConfig).
   */
  protected abstract exportUserState(): unknown;

  /** Restore user-defined state from a snapshot. */
  protected abstract importUserState(state: unknown): void;

  // ─────────── IRaftStateMachine implementation ───────────

  apply(entry: RaftLogEntry<TCommand | RaftBuiltinCommand>): TResult | null {
    const cmd = entry.command;
    let result: TResult | null = null;
    if (this.isBuiltinCommand(cmd)) {
      this.applyBuiltin(cmd as RaftBuiltinCommand);
    } else {
      result = this.applyCommand(
        cmd as TCommand,
        entry as RaftLogEntry<TCommand>,
      );
    }
    this._lastAppliedIndex = entry.index;
    this._lastAppliedTerm = entry.term;
    return result;
  }

  applyBatch(
    entries: readonly RaftLogEntry<TCommand | RaftBuiltinCommand>[],
  ): void {
    for (const e of entries) this.apply(e);
  }

  get lastAppliedIndex(): number {
    return this._lastAppliedIndex;
  }
  get lastAppliedTerm(): number {
    return this._lastAppliedTerm;
  }
  get clusterConfig(): RaftClusterConfig {
    return this._clusterConfig;
  }

  /**
   * Export the user-defined state. The Raft node wraps this result in a
   * {@link RaftSnapshot} envelope (via {@link exportRaftSnapshot}) before
   * persisting through the snapshot manager.
   */
  exportSnapshot(): unknown {
    return this.exportUserState();
  }

  /**
   * Build a fully-formed {@link RaftSnapshot} envelope wrapping the
   * user state with Raft bookkeeping. Useful when the caller needs the
   * envelope directly (e.g., to forward via InstallSnapshot RPC).
   */
  exportRaftSnapshot(): RaftSnapshot {
    return {
      lastIncludedIndex: this._lastAppliedIndex,
      lastIncludedTerm: this._lastAppliedTerm,
      state: this.exportUserState() as RaftSnapshot['state'],
      clusterConfig: { ...this._clusterConfig },
      sessions: {}, // ClientSessionTable handles its own sessions outside the SM
    };
  }

  importSnapshot(snap: RaftSnapshot): void {
    this.importUserState(snap.state);
    this._lastAppliedIndex = snap.lastIncludedIndex;
    this._lastAppliedTerm = snap.lastIncludedTerm;
    this._clusterConfig = { ...snap.clusterConfig };
  }

  protected isBuiltinCommand(cmd: unknown): boolean {
    return (
      typeof cmd === 'object' &&
      cmd !== null &&
      'type' in cmd &&
      ((cmd as { type: unknown }).type === 'config-change' ||
        (cmd as { type: unknown }).type === 'noop')
    );
  }

  protected applyBuiltin(cmd: RaftBuiltinCommand): void {
    if (cmd.type === 'config-change') {
      this._clusterConfig = { ...cmd.config };
    }
    // noop: nothing to do
  }
}
