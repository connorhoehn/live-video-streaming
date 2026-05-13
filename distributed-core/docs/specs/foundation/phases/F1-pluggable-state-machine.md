# Phase F1 — Pluggable `RaftStateMachine`

## Goal

Extract the Raft state-machine surface into an interface so users can supply their own typed apply logic without forking the library. Today's `RaftStateMachine` becomes the default `EntityStateMachine` implementation. Backwards-compat is preserved via a type alias.

## Why this phase first

- F2's multi-Raft coordinator hosts *different* state machines per group (one Raft group might be a queue, another a counter table). This is impossible today because `RaftStateMachine` is a concrete entity-only class.
- Apps like `chat` and `cluster-collab` get cleaner code by writing typed state machines instead of stuffing data into entity-record `metadata`.

## Required reading

1. `docs/specs/foundation/00-system-context.md` — architecture map, especially the "current state-machine surface" section
2. `docs/specs/foundation/01-rationale.md`
3. `src/cluster/raft/state/RaftStateMachine.ts` — the file you're refactoring
4. `src/cluster/raft/types.ts` — `RaftCommand` discriminated union
5. `src/cluster/raft/node/RaftNode.ts` — every site that calls into the state machine
6. `src/cluster/raft/RaftEntityRegistry.ts` — main consumer of state-machine reads

## Design

### The interface (Raft-required surface only)

```ts
// NEW: src/cluster/raft/state/IRaftStateMachine.ts
import type { RaftLogEntry, RaftClusterConfig, RaftSnapshot } from '../types';

/**
 * Generic Raft state machine interface. Implementers handle their own
 * command types; the abstract base class {@link RaftStateMachineBase}
 * provides the standard plumbing for `'config-change'` / `'noop'` and
 * snapshot bookkeeping that every Raft-backed state machine needs.
 *
 * The two type parameters allow strongly-typed user commands and
 * apply-result types. Use `unknown` if you don't care.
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

  /** Take a point-in-time snapshot for log compaction. */
  exportSnapshot(): RaftSnapshot;

  /** Restore from a snapshot (e.g., InstallSnapshot RPC). */
  importSnapshot(snap: RaftSnapshot): void;
}
```

### The abstract base (recommended for most users)

```ts
// NEW: src/cluster/raft/state/RaftStateMachineBase.ts
import type { IRaftStateMachine } from './IRaftStateMachine';
import type { RaftLogEntry, RaftCommand, RaftClusterConfig, RaftSnapshot } from '../types';

/**
 * Abstract base class providing the standard Raft plumbing every state
 * machine needs:
 *  - Handling of built-in `'config-change'` and `'noop'` commands
 *  - Snapshot scaffolding (subclass provides `exportUserState` / `importUserState`)
 *  - Commit-bookkeeping (`lastAppliedIndex`, `lastAppliedTerm`)
 *
 * Subclass and override `applyCommand(command, entry)` to handle your
 * own command types. Built-in commands are intercepted before
 * `applyCommand` sees them.
 */
export abstract class RaftStateMachineBase<TCommand, TResult>
  implements IRaftStateMachine<TCommand | RaftBuiltinCommand, TResult | null>
{
  protected _lastAppliedIndex = 0;
  protected _lastAppliedTerm = 0;
  protected _clusterConfig: RaftClusterConfig;

  constructor(initialConfig: RaftClusterConfig) {
    this._clusterConfig = { ...initialConfig };
  }

  /**
   * Apply a user command. Built-in commands (`'config-change'`, `'noop'`)
   * are NOT routed here — the base class handles them.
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
    if (this.isBuiltinCommand(cmd)) {
      this.applyBuiltin(cmd as RaftBuiltinCommand);
      this._lastAppliedIndex = entry.index;
      this._lastAppliedTerm = entry.term;
      return null;
    }
    const result = this.applyCommand(cmd as TCommand, entry as RaftLogEntry<TCommand>);
    this._lastAppliedIndex = entry.index;
    this._lastAppliedTerm = entry.term;
    return result;
  }

  applyBatch(entries: readonly RaftLogEntry<TCommand | RaftBuiltinCommand>[]): void {
    for (const e of entries) this.apply(e);
  }

  get lastAppliedIndex(): number { return this._lastAppliedIndex; }
  get lastAppliedTerm(): number { return this._lastAppliedTerm; }
  get clusterConfig(): RaftClusterConfig { return this._clusterConfig; }

  exportSnapshot(): RaftSnapshot {
    return {
      lastIncludedIndex: this._lastAppliedIndex,
      lastIncludedTerm: this._lastAppliedTerm,
      state: this.exportUserState(),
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

  private isBuiltinCommand(cmd: unknown): boolean {
    return (
      typeof cmd === 'object' &&
      cmd !== null &&
      'type' in cmd &&
      ((cmd as any).type === 'config-change' || (cmd as any).type === 'noop')
    );
  }

  private applyBuiltin(cmd: RaftBuiltinCommand): void {
    if (cmd.type === 'config-change') {
      this._clusterConfig = { ...cmd.config };
    }
    // noop: nothing to do
  }
}

export type RaftBuiltinCommand =
  | { type: 'config-change'; config: RaftClusterConfig }
  | { type: 'noop' };
```

### The default implementation (renamed from today's class)

```ts
// REFACTORED: src/cluster/raft/state/EntityStateMachine.ts
// Today's RaftStateMachine logic, moved into a subclass of the new base.
export class EntityStateMachine extends RaftStateMachineBase<EntityCommand, EntityRecord | null> {
  private entities: Map<string, EntityRecord> = new Map();
  // ... all of today's entity-specific state

  protected applyCommand(command: EntityCommand, entry: RaftLogEntry): EntityRecord | null {
    switch (command.type) {
      case 'entity-update': /* existing logic */
    }
  }

  protected exportUserState(): EntitySnapshot { /* existing */ }
  protected importUserState(state: EntitySnapshot): void { /* existing */ }

  // entity-specific accessors stay (getEntity, getEntityHost, etc.)
}

type EntityCommand = { type: 'entity-update'; update: EntityUpdate };
```

### Backwards-compat alias

```ts
// src/cluster/raft/state/index.ts
export { EntityStateMachine } from './EntityStateMachine';
export { RaftStateMachineBase } from './RaftStateMachineBase';
export type { IRaftStateMachine } from './IRaftStateMachine';

/** @deprecated since F1 — use {@link EntityStateMachine}. */
export { EntityStateMachine as RaftStateMachine } from './EntityStateMachine';
```

The alias means every existing import (`import { RaftStateMachine } from '...';`) keeps working without code changes.

## Files affected

### New files
- `src/cluster/raft/state/IRaftStateMachine.ts`
- `src/cluster/raft/state/RaftStateMachineBase.ts`
- `src/cluster/raft/state/EntityStateMachine.ts` (new file containing the renamed class)
- `test/unit/cluster/raft/state/RaftStateMachineBase.unit.test.ts`
- `test/unit/cluster/raft/state/CustomStateMachine.unit.test.ts` (proves the extension model)
- `test/integration/cluster/raft/custom-state-machine.integration.test.ts`

### Modified files
- `src/cluster/raft/state/RaftStateMachine.ts` — DELETED, content moved into `EntityStateMachine.ts`
- `src/cluster/raft/state/index.ts` — exports new types + backwards-compat alias
- `src/cluster/raft/node/RaftNode.ts` — constructor parameter type widened to `IRaftStateMachine`
- `src/cluster/raft/RaftEntityRegistry.ts` — `getStateMachine()` return type uses entity-specific accessors via the existing `RaftStateMachineFacade` interface (already declared); no behavior change
- `src/cluster/raft/types.ts` — `RaftCommand` becomes generic `RaftCommand<TUserCommand>` with `EntityCommand` as the historical default

### Files NOT to modify
- `RaftLog`, `RaftPersistentStateStore`, `RaftSnapshotManager` — they don't care about state-machine internals
- `ElectionManager`, `ReplicationManager`, `ReadIndexProtocol` — pure Raft, no SM coupling
- Any test that uses `import { RaftStateMachine } from ...` — the alias keeps it working

## Type-parameter migration for `RaftCommand`

Current:
```ts
export type RaftCommand =
  | { type: 'entity-update'; update: EntityUpdate }
  | { type: 'config-change'; config: RaftClusterConfig }
  | { type: 'noop' };
```

After F1:
```ts
export type RaftBuiltinCommand =
  | { type: 'config-change'; config: RaftClusterConfig }
  | { type: 'noop' };

/** Default RaftCommand type for backwards-compat. */
export type RaftCommand<TUserCommand = EntityCommand> =
  | RaftBuiltinCommand
  | TUserCommand;

export type EntityCommand = { type: 'entity-update'; update: EntityUpdate };
```

`RaftLogEntry` becomes generic similarly. Default type parameters mean existing code without explicit `<...>` keeps compiling.

## Test plan

### Unit tests

**`RaftStateMachineBase.unit.test.ts`**:
- Built-in `'config-change'` command updates `clusterConfig`
- Built-in `'noop'` advances `lastAppliedIndex` without side effect
- User commands routed to `applyCommand`
- `exportSnapshot` includes user state + Raft metadata
- `importSnapshot` restores user state and clusterConfig
- `applyBatch` calls `apply` per entry in order

**`CustomStateMachine.unit.test.ts`**:
- A trivial `CounterStateMachine extends RaftStateMachineBase<CounterCmd, number>` with `{ type: 'increment'; delta: number }` and `{ type: 'reset' }` commands
- Verifies the extension model: subclass-only file plus the standard apply contract; counter state survives snapshot+restore.

### Integration test

**`custom-state-machine.integration.test.ts`**: a 3-node `RaftClusterHarness` configured with a custom `CounterStateMachine`. Propose 100 increments through the leader; verify the counter converges across all three nodes.

This is the proof-of-fit that an end user can plug in their own state machine.

### Regression tests
- All existing unit tests pass without modification (~3,015 tests)
- All multi-AZ integration tests pass without modification
- All Raft partition tests pass without modification

## Acceptance

- [ ] All listed unit tests pass
- [ ] Custom state-machine integration test passes
- [ ] All existing tests pass with no changes (alias works)
- [ ] `npx tsc --noEmit` clean
- [ ] Public API surface documented in `src/index.ts` exports
- [ ] No `any` leaks introduced; type parameters propagate cleanly

## Out of scope

- Don't ship `WideColumnStateMachine`, `QueueStateMachine`, etc. — those come later when concrete users need them
- Don't change the wire format
- Don't touch `CrdtEntityRegistry`
- Don't add the multi-Raft coordinator — that's F2

If you find an unstated dependency, surface it in your final report — don't work around it.

## Dispatch context

```
Implement Phase F1 from /Users/dev/Projects/distributed-core/docs/specs/foundation/phases/F1-pluggable-state-machine.md.

Required reading:
- docs/specs/foundation/00-system-context.md
- docs/specs/foundation/01-rationale.md
- docs/specs/foundation/phases/F1-pluggable-state-machine.md (your brief)

This is a refactor with backwards-compat alias. The critical success
test is: every existing test passes with zero changes. Do not break
any consumer.

Don't expand scope. Surface unstated dependencies.
```
