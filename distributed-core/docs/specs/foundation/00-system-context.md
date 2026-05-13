# System Context — Where Extension Points Already Live (and What's Missing)

This document maps the current Raft + state-machine + transport layers and pinpoints where the extension points needed by F1–F4 fit. Read this once before starting any phase.

## Current Raft architecture

```
RaftNode
├─ ElectionManager     ← timer + vote counting
├─ ReplicationManager  ← per-peer nextIndex/matchIndex, AppendEntries, CheckQuorum
├─ ReadIndexProtocol   ← linearizable read barrier
├─ ClientSessionTable  ← exactly-once dedup
├─ RaftLog             ← persistent log (WAL + cache)
├─ RaftPersistentStateStore
├─ RaftStateMachine    ← ⭐ THE TARGET OF F1
├─ RaftRpcRouter       ← ⭐ THE TARGET OF F2 (multiplexing)
└─ RaftSnapshotManager
```

## Current state-machine surface (the F1 target)

`src/cluster/raft/state/RaftStateMachine.ts`:

```ts
export class RaftStateMachine extends EventEmitter {
  private entities: Map<string, EntityRecord> = new Map();
  private nodeId: string;
  private _lastAppliedIndex: number = 0;
  private _lastAppliedTerm: number = 0;
  private _clusterConfig: RaftClusterConfig;

  constructor(nodeId: string, initialConfig: RaftClusterConfig) { ... }

  apply(entry: RaftLogEntry): EntityRecord | null {
    switch (entry.command.type) {
      case 'entity-update': /* ... */
      case 'config-change': /* ... */
      case 'noop': /* ... */
    }
  }

  applyBatch(entries: RaftLogEntry[]): void { ... }
  exportSnapshot(): RaftSnapshot { ... }
  importSnapshot(snap: RaftSnapshot): void { ... }
  // entity-specific accessors:
  getEntity(id: string): EntityRecord | null { ... }
  getEntityHost(id: string): string | null { ... }
  getAllKnownEntities(): EntityRecord[] { ... }
  // ... etc.
}
```

**Problem**: this class mixes Raft-required surface (apply, snapshot, clusterConfig) with entity-specific surface (getEntity, getEntitiesByPrefix). A typed state machine for queues, counters, or wide-column tables can't use it without forking.

**F1's job**: extract the Raft-required surface into an interface (`IRaftStateMachine`) and an abstract base (`RaftStateMachineBase`) that handles `'config-change'` / `'noop'` plumbing and snapshot scaffolding. Today's class becomes `EntityStateMachine` (a default implementation) + a backwards-compat alias.

## Current command type

`src/cluster/raft/types.ts`:

```ts
export type RaftCommand =
  | { type: 'entity-update'; update: EntityUpdate }
  | { type: 'config-change'; config: RaftClusterConfig }
  | { type: 'noop' };
```

**F1 generic-ization**: open this up so users can extend with their own command types. Two built-ins (`'config-change'`, `'noop'`) stay; everything else becomes pluggable.

## Current RPC router (the F2 target)

`src/cluster/raft/rpc/RaftRpcRouter.ts` wraps `PeerMessaging` and exposes:

```ts
class RaftRpcRouter {
  onAppendEntries(handler: (req, from) => Promise<AppendEntriesResponse>): void;
  onRequestVote(handler: (req, from) => Promise<RequestVoteResponse>): void;
  onPreVote(handler: (req, from) => PreVoteResponse): void;
  onInstallSnapshot(handler: (req, from) => Promise<InstallSnapshotResponse>): void;
  // outbound:
  appendEntries(targetId, req): Promise<AppendEntriesResponse>;
  requestVote(targetId, req): Promise<RequestVoteResponse>;
  // ...
}
```

This assumes ONE RaftNode per cluster. The handler registration is global.

**F2's job**: introduce a `groupId` field on every RPC request/response, dispatch incoming RPCs by `groupId` to the right RaftNode in a `MultiRaftCoordinator`. Backwards-compat: missing `groupId` defaults to `'default'`.

## Current RaftLog

`src/cluster/raft/log/RaftLog.ts` is per-Raft-instance, takes a `dataDir`. Multi-Raft just needs each group to use a different `dataDir` (one subdirectory per group). No major changes needed.

## Current PeerMessaging (the F4 integration point)

`src/messaging/peer/PeerMessaging.ts` provides:

```ts
sendToPeer(peerId, topic, payload, opts?): Promise<void>      // fire-and-forget
requestPeer(peerId, topic, payload, opts?): Promise<Response> // request/response
```

Has at-most-once and at-least-once paths. When a target is unreachable, current behavior is to drop or eventually time out.

**F4's job**: add an optional `HintedHandoffQueue`. When `sendToPeer` fails AND the peer is in MembershipTable but not ALIVE, enqueue the message instead of dropping. Drain on `node-recovered` from FailureDetector.

## Existing CRDT support (the F3 starting point)

`src/cluster/entity/CrdtEntityRegistry.ts` is the only CRDT-flavored thing in the codebase. It's a per-entity LWW system:

```ts
export class CrdtEntityRegistry extends EventEmitter implements EntityRegistry {
  // Logical clock + nodeId tiebreaker LWW for entity ownership records.
  // Tombstones with TTL.
  // Optional zone-aware TTL (P4b multi-AZ).
}
```

**F3's job**: ship a *library* of canonical CRDT data types as composable building blocks (GCounter, PNCounter, GSet, TwoPhaseSet, LWWRegister, ORSet, LWWMap). These are independent of `CrdtEntityRegistry` — they're for app code that needs CRDT-flavored data types directly.

A small `CrdtSyncAdapter<T>` wraps any CRDT instance and syncs it via `EventBus` / `PubSubManager` — same pattern as `EntityRegistrySyncAdapter`.

## Existing FailureDetector events (F4 input)

`src/monitoring/FailureDetector.ts` emits:

```
'node-suspected'  → peer is SUSPECT
'node-failed'     → peer is DEAD
```

But it does NOT emit `'node-recovered'`. F4 will need it — easy add: emit when membership transitions a peer from SUSPECT/DEAD back to ALIVE.

## Existing test harnesses

- `test/harnesses/raft-cluster-harness.ts` — the gold standard. Already supports multi-AZ topology.
- F1/F2 must not break this harness; F2 will extend it for multi-group setups.

## Type files to know

| File | Holds |
|---|---|
| `src/cluster/raft/types.ts` | `RaftCommand`, `RaftLogEntry`, `RaftConfig`, `RaftClusterConfig`, `RaftSnapshot` |
| `src/cluster/raft/rpc-types.ts` | All RPC request/response types (the F2 wire-format target) |
| `src/cluster/types.ts` | `MembershipEntry`, `NodeStatus`, `NodeInfo` |
| `src/types.ts` | `NodeId`, `Message`, `MessageType` |

## Recent precedents to follow

The multi-AZ rollout (`docs/specs/multi-az/`) established the pattern these foundation phases should mirror:

1. **Backwards-compat defaults**: every new feature is opt-in. Existing apps with no config changes see no behavior change.
2. **Structural duck-typing for cross-package interfaces**: e.g., `ZoneTopologyLike` in ReplicationManager — small interfaces declared at the consumer's site to avoid hard package coupling. F1 should use this pattern for the `IRaftStateMachine` interface.
3. **Per-phase dispatch briefs**: each phase has one document, file-by-file scope, concrete API signatures, explicit out-of-scope rules. Agents work from the brief without re-deriving design.

## Things to read once before starting any phase

- `src/cluster/raft/state/RaftStateMachine.ts` (the F1 target)
- `src/cluster/raft/node/RaftNode.ts` constructor + state-machine interactions
- `src/cluster/raft/rpc/RaftRpcRouter.ts` (the F2 target)
- `src/cluster/raft/types.ts` (command types)
- `src/cluster/entity/CrdtEntityRegistry.ts` (F3 reference for CRDT-style sync)
- `src/messaging/peer/PeerMessaging.ts` (F4 integration point)
- The phase brief you're working on
- `docs/specs/multi-az/00-system-context.md` for the precedent on cross-package interface design

That's the floor.
