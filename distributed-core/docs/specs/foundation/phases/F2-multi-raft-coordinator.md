# Phase F2 — Multi-Raft Coordinator

## Goal

Allow a single `ClusterManager` to host N independent Raft groups, each with its own log, snapshot, leader, election timer, and state machine. Unlocks per-room Raft for `live-video` and `chat`, per-partition Raft for `queue-worker`, and is the foundation for any future sharded data store.

This phase has **three parallel sub-tasks (F2a, F2b, F2c)** that can run concurrently after the F2a interface stabilizes — see "Wave dispatch" below.

## Why this phase last in the rollout

Multi-Raft is the largest architectural change in the foundation rollout. It touches:
- The wire format (every Raft RPC needs a `groupId`)
- The RPC router (multiplex incoming RPCs by group)
- The state-machine wiring (each group hosts a different state machine — depends on F1)
- The harness (multi-group test scaffolding)
- Every storage path (per-group data directories)

Doing this *after* F1 (pluggable state machine) is non-negotiable. Doing it before F3/F4 would slow them down without benefit.

## Required reading

1. `docs/specs/foundation/00-system-context.md` — entire architecture map; especially the RPC router and state-machine sections
2. `docs/specs/foundation/01-rationale.md`
3. `docs/specs/foundation/phases/F1-pluggable-state-machine.md` — F2 hosts `IRaftStateMachine` instances per group; you NEED the F1 interface
4. `src/cluster/raft/rpc/RaftRpcRouter.ts` — the file you'll multiplex
5. `src/cluster/raft/rpc-types.ts` — every RPC type gets a `groupId` field
6. `src/cluster/raft/node/RaftNode.ts` — needs `groupId` parameter, scoped RPC handlers
7. `src/cluster/raft/log/RaftLog.ts` — per-group `dataDir` already supported; verify isolation
8. `src/transport/Transport.ts` — `LIBRARY_WIRE_VERSION` bump

## Architecture

```
ClusterManager
    │
    └── MultiRaftCoordinator              ← NEW
            ├── RaftGroup<TCommand,TResult>  ← NEW (wraps RaftNode + state machine)
            │     ├── groupId: string
            │     ├── raftNode: RaftNode
            │     ├── log: RaftLog
            │     ├── stateMachine: IRaftStateMachine
            │     └── snapshotManager: RaftSnapshotManager
            ├── RaftGroup
            ├── RaftGroup
            └── ...
            
            shared:
            ├── RaftRpcRouter (multiplexed by groupId)  ← MODIFIED
            ├── transport
            └── PeerMessaging
```

### Public API

```ts
// src/cluster/raft/multi/MultiRaftCoordinator.ts
export interface MultiRaftCoordinatorOptions {
  /** Default RaftConfig applied to groups that don't override. */
  defaultRaftConfig: RaftConfig;
  /** Optional ZoneTopology for per-group multi-AZ replication policies (P4a). */
  zoneTopology?: ZoneTopology;
  /** Root data directory; per-group dirs are created underneath. */
  dataDir: string;
}

export class MultiRaftCoordinator {
  constructor(
    localNodeId: string,
    transport: Transport,
    cluster: ClusterManager,
    rpcRouter: RaftRpcRouter,
    options: MultiRaftCoordinatorOptions,
  );

  async start(): Promise<void>;
  async stop(): Promise<void>;

  /** Create a new Raft group with its own state machine. */
  async createGroup<TCommand, TResult>(opts: {
    groupId: string;
    members: string[];
    stateMachine: IRaftStateMachine<TCommand, TResult>;
    config?: Partial<RaftConfig>;
  }): Promise<RaftGroup<TCommand, TResult>>;

  /** Destroy a group: stop the RaftNode, remove the data dir. */
  async destroyGroup(groupId: string): Promise<void>;

  /** Look up a group by ID. */
  getGroup<TCommand = unknown, TResult = unknown>(
    groupId: string,
  ): RaftGroup<TCommand, TResult> | null;

  /** Iterate all groups. */
  getAllGroups(): readonly RaftGroup<any, any>[];

  /** Events. */
  on(event: 'group-created', cb: (e: { groupId: string }) => void): void;
  on(event: 'group-destroyed', cb: (e: { groupId: string }) => void): void;
  on(event: 'group-leader-changed', cb: (e: { groupId: string; leaderId: string | null; term: number }) => void): void;
}

// src/cluster/raft/multi/RaftGroup.ts
export class RaftGroup<TCommand, TResult> {
  readonly groupId: string;

  // Same RaftNode surface, scoped to this group:
  propose(command: TCommand, deadlineMs?: number): Promise<{ index: number; result: TResult }>;
  readIndex(): Promise<number>;
  isLeader(): boolean;
  getLeaderId(): string | null;
  getCurrentTerm(): number;
  getStateMachine(): IRaftStateMachine<TCommand, TResult>;
  getCommitIndex(): number;
  getLastApplied(): number;

  on(event: 'role-change', cb: (e: { role: RaftNodeRole; term: number }) => void): void;
  on(event: 'leader-change', cb: (e: { leaderId: string | null; term: number }) => void): void;
  on(event: 'commit-advanced', cb: (e: { commitIndex: number }) => void): void;
  on(event: 'entry-applied', cb: (e: { index: number; result: TResult }) => void): void;
}
```

### Wire-format change

Every Raft RPC gets a `groupId` field. **Two-stage rollout** for backwards-compat:

```ts
// Stage 1 (F2 ships): groupId is OPTIONAL
interface AppendEntriesRequest {
  groupId?: string; // NEW — defaults to 'default' when missing
  term: number;
  leaderId: string;
  // ...
}

// Stage 2 (next release): groupId becomes REQUIRED
//   Bump LIBRARY_WIRE_VERSION; old peers continue to default to 'default';
//   new peers ALWAYS send the field. After the migration window, drop the
//   default fallback.
```

This applies to: `AppendEntriesRequest/Response`, `RequestVoteRequest/Response`, `PreVoteRequest/Response`, `InstallSnapshotRequest/Response`, `ClientWriteRequest/Response`, `ClientReadRequest/Response`.

### RPC multiplexing

`RaftRpcRouter` becomes a dispatcher:

```ts
// Today (single-Raft):
class RaftRpcRouter {
  onRequestVote(handler: (req, from) => Promise<RequestVoteResponse>): void;
  // one global handler per RPC type
}

// After F2 (multi-Raft):
class RaftRpcRouter {
  registerGroup(groupId: string, handlers: PerGroupRpcHandlers): void;
  unregisterGroup(groupId: string): void;
  // dispatch incoming messages by request.groupId to the registered handler;
  // missing groupId → 'default'
}
```

`RaftNode` now takes a `groupId` constructor argument and registers itself with the router via `rpcRouter.registerGroup(groupId, ...)`.

### Storage isolation

Each group gets its own subdirectory: `{coordinator.dataDir}/groups/{groupId}/`. This contains the group's RaftLog WAL, persistent state store, and snapshots. Destroying a group removes the entire subdirectory.

### Resource management

100s of groups × per-group election + heartbeat timers = potential resource pressure. Mitigation in F2 v1:
- Use `setTimeout` (not `setInterval`) for election timers — already the case
- Heartbeat timer per group is unavoidable, but the heartbeat sends a SINGLE batched message per peer that covers all groups (heartbeat coalescing) — **stretch goal for F2**, can defer to F2.5 if it bloats scope

For v1: don't optimize. 100 groups @ 30ms heartbeat = 3,300 fires/sec, well within Node.js timer budget. Profile if it becomes an issue.

### Migration of existing `RaftEntityRegistry`

Before F2: `RaftEntityRegistry` directly owns a `RaftNode`.
After F2: `RaftEntityRegistry` is a thin wrapper that:
1. Constructs a `MultiRaftCoordinator` (or accepts one)
2. Creates a `default` group with `EntityStateMachine`
3. Routes all proposeEntity/etc. through that group

This is transparent to existing app code — `proposeEntity()` still works the same way.

## Files

### F2a — Coordinator core (Wave C, agent 1)

**New**:
- `src/cluster/raft/multi/MultiRaftCoordinator.ts`
- `src/cluster/raft/multi/RaftGroup.ts`
- `src/cluster/raft/multi/index.ts`
- `test/unit/cluster/raft/multi/MultiRaftCoordinator.unit.test.ts`
- `test/unit/cluster/raft/multi/RaftGroup.unit.test.ts`

**Modified**:
- `src/cluster/raft/node/RaftNode.ts` — accept `groupId` parameter (default `'default'`), pass it on every outbound RPC, register with `rpcRouter.registerGroup`
- `src/cluster/raft/types.ts` — add `groupId?: string` to `RaftConfig` if not already present (for the per-group config)

### F2b — RPC multiplexing + wire format (Wave C, agent 2)

**Modified**:
- `src/cluster/raft/rpc/RaftRpcRouter.ts` — multiplex by groupId; new `registerGroup`/`unregisterGroup` API
- `src/cluster/raft/rpc-types.ts` — add `groupId?: string` to every request/response type
- `src/transport/Transport.ts` — bump `LIBRARY_WIRE_VERSION` (additive change)
- `src/cluster/raft/node/RaftNode.ts` (coordinate with F2a) — pass groupId on outbound RPCs

**Tests**:
- `test/unit/cluster/raft/rpc/RaftRpcRouter.multiplex.unit.test.ts`
- `test/unit/cluster/raft/rpc-types.groupId.unit.test.ts` (verify default-to-'default' fallback)

### F2c — Harness + integration tests + migration (Wave C, agent 3)

**Modified**:
- `src/cluster/raft/RaftEntityRegistry.ts` — migrated to use `MultiRaftCoordinator` with `'default'` group internally; public API unchanged
- `test/harnesses/raft-cluster-harness.ts` — gain `multiGroup: true` option; expose per-group accessors
- New: `test/integration/cluster/raft/multi-raft.integration.test.ts` — multi-group integration tests

**Tests**:
- 3-node cluster with 5 groups, independent commit rates
- Kill leader of group A — group B unaffected
- Multi-AZ + multi-Raft: 9-node 3+3+3 cluster with 9 groups (one per node as primary), verify isolation under partition

## Behavior changes

**For users not adopting multi-Raft**: zero behavior change. `RaftEntityRegistry` continues to work; under the hood it uses a `MultiRaftCoordinator` with one `default` group, but no app code changes.

**For users adopting multi-Raft**: opt in by constructing `MultiRaftCoordinator` directly, calling `createGroup` for each Raft group needed.

## Test plan

### Unit tests

**MultiRaftCoordinator**:
- create group → group is registered, RaftNode wired, accessible via `getGroup`
- destroy group → RaftNode stopped, data dir removed, subsequent `getGroup` returns null
- create + destroy + create same groupId → no resource leaks
- `'group-leader-changed'` events fire correctly per-group

**RaftGroup**:
- propose() → routes to underlying RaftNode → returns `{ index, result }`
- isLeader() / getLeaderId() / etc. — pass-through with correct typing

**RaftRpcRouter multiplexing**:
- Two registered groups; request with `groupId: 'a'` dispatches to a's handler, not b's
- Missing groupId → dispatch to `'default'`
- Unregistered groupId → respond with explicit error (NOT silently dropped)
- Unregister + re-register → correct re-dispatch

**rpc-types groupId default**:
- Receive a wire message with no `groupId` field → handler sees `'default'`
- Encode/decode round-trip preserves explicit `groupId`

### Integration tests

`multi-raft.integration.test.ts`:

1. **5 independent groups**: 3-node harness + 5 groups (each with `EntityStateMachine`). Propose 100 entries on each group concurrently. All 5 converge independently; total commit rate scales near-linearly with group count.

2. **Per-group leader isolation**: Same setup. Kill the leader of group 2. Verify groups 0, 1, 3, 4 continue committing without disruption. Group 2 elects a new leader within the election timeout window.

3. **Multi-AZ + multi-Raft**: 9-node 3+3+3 harness + 9 groups (each owned-by-zone semantically). Partition az-c. Verify groups whose leaders are in az-a/az-b continue committing; groups whose leaders WERE in az-c re-elect within the surviving 6 nodes.

4. **Backwards-compat — `RaftEntityRegistry` still works**: create a `RaftEntityRegistry` (which now internally uses a coordinator with the `'default'` group). All existing entity-registry tests pass without changes.

### Stress test

`multi-raft-stress.integration.test.ts`:
- 50 groups in a 3-node cluster
- Concurrent proposals on all groups for 30 seconds
- Verify no cross-group interference (a slow group doesn't block others)
- Memory bounded (no accumulation in any group's queue)

## Acceptance

- [ ] All unit tests pass
- [ ] All integration tests pass (run 5× in CI for stability)
- [ ] Stress test passes
- [ ] All existing single-Raft tests pass with NO changes (backwards-compat via `'default'` group)
- [ ] All multi-AZ tests pass with NO changes
- [ ] `npx tsc --noEmit` clean
- [ ] `LIBRARY_WIRE_VERSION` bumped; CHANGELOG entry documents the additive groupId field
- [ ] Public API exported from `src/index.ts`: `MultiRaftCoordinator`, `RaftGroup`

## Out of scope

- **Heartbeat coalescing across groups** — defer to F2.5 if needed; v1 uses per-group heartbeat timers
- **Cross-group transactions** — defer until a spin-off needs it
- **Auto-partition split/merge** — different phase entirely; F2 just hosts groups
- **Joint-consensus membership changes per group** — single-server-at-a-time membership only in v1

## Risks and mitigations

1. **Wire-format incompatibility**: a node running pre-F2 talks to a node running F2. Mitigation: groupId is optional (defaults to `'default'`); pre-F2 messages are handled by the default group.

2. **State-machine type-erasure**: `getGroup<TCommand, TResult>` is unsafe if callers use the wrong type parameters. Mitigation: document that `groupId` and types are caller-tracked; provide a helper `Map<groupId, RaftGroup<...>>` typed-registry pattern in docs.

3. **Resource pressure**: 100+ groups overload timers. Mitigation: profile in stress test; add coalescing in F2.5 if needed.

4. **Migration of `RaftEntityRegistry`**: subtle bugs from the registry now going through a coordinator. Mitigation: ALL existing entity-registry tests must pass with zero changes.

## Wave dispatch

F2 splits into three parallel agents. **F2a's interface lands first** (~3 days), then F2b and F2c can run in parallel against it.

### F2a brief (Wave C, agent 1)
- Implement: `MultiRaftCoordinator`, `RaftGroup`, modify `RaftNode` to accept groupId
- Tests: unit tests for coordinator + group lifecycle
- DO NOT touch: RPC router, RaftEntityRegistry, harness
- Coordinate: define the `IRaftStateMachine` import contract; F2c will exercise it through harness

### F2b brief (Wave C, agent 2)
- Implement: `RaftRpcRouter` multiplexing, add `groupId` to all RPC types, bump wire version
- Tests: unit tests for multiplex dispatch + groupId default fallback
- DO NOT touch: `MultiRaftCoordinator`, `RaftGroup`, harness, `RaftEntityRegistry`
- Coordinate: F2a's RaftNode passes groupId on outbound RPCs — both agents read the type definitions in `rpc-types.ts`; F2b owns that file

### F2c brief (Wave C, agent 3)
- Implement: harness multiGroup support, integration tests, `RaftEntityRegistry` migration to use coordinator
- Tests: full multi-Raft integration suite + stress test
- DO NOT touch: `MultiRaftCoordinator`, `RaftGroup`, RPC router, rpc-types
- Coordinate: depends on F2a + F2b for the underlying primitives

## Dispatch context (F2a)

```
Implement Phase F2a (Multi-Raft Coordinator core) from
docs/specs/foundation/phases/F2-multi-raft-coordinator.md.

Required reading:
- docs/specs/foundation/00-system-context.md
- docs/specs/foundation/01-rationale.md
- docs/specs/foundation/phases/F1-pluggable-state-machine.md
- docs/specs/foundation/phases/F2-multi-raft-coordinator.md (your brief)

Earlier phase shipped: F1 (pluggable IRaftStateMachine).

Your scope: MultiRaftCoordinator, RaftGroup, RaftNode constructor change.
DO NOT touch RaftRpcRouter, rpc-types, harness, or RaftEntityRegistry —
those are F2b's and F2c's domain.

The wire-format change is F2b's responsibility; for F2a, use a
groupId parameter on RaftNode that defaults to 'default'.

Don't expand scope.
```

## Dispatch context (F2b)

```
Implement Phase F2b (RPC multiplexing + wire format) from
docs/specs/foundation/phases/F2-multi-raft-coordinator.md.

Required reading:
- docs/specs/foundation/00-system-context.md
- docs/specs/foundation/01-rationale.md
- docs/specs/foundation/phases/F2-multi-raft-coordinator.md (your brief)

Your scope: RaftRpcRouter multiplexing, add groupId to rpc-types,
bump LIBRARY_WIRE_VERSION.

groupId is OPTIONAL on the wire — missing groupId defaults to 'default'.
This is the backwards-compat lever; do not break it.

DO NOT touch MultiRaftCoordinator, RaftGroup, harness, or RaftEntityRegistry.

Don't expand scope.
```

## Dispatch context (F2c)

```
Implement Phase F2c (Harness + integration + RaftEntityRegistry
migration) from docs/specs/foundation/phases/F2-multi-raft-coordinator.md.

Required reading:
- docs/specs/foundation/00-system-context.md
- docs/specs/foundation/01-rationale.md
- docs/specs/foundation/phases/F2-multi-raft-coordinator.md (your brief)

Earlier phases: F1 (pluggable IRaftStateMachine), F2a (MultiRaftCoordinator),
F2b (RPC multiplexing).

Your scope: harness multi-group support, integration tests, migration of
RaftEntityRegistry to use the coordinator with a 'default' group.

Critical success test: ALL existing entity-registry tests pass with zero
changes after RaftEntityRegistry is migrated. The migration must be
fully transparent to existing consumers.

DO NOT touch MultiRaftCoordinator, RaftGroup, RPC router, or rpc-types.

Don't expand scope.
```
