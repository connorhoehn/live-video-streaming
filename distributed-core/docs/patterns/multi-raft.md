# Multi-Raft Coordinator

`MultiRaftCoordinator` hosts multiple independent Raft groups on a single
cluster node. Each group gets its own `RaftNode`, log, persistent state store,
and snapshot manager, with storage isolated under
`{dataDir}/groups/{groupId}/`.

Use `MultiRaftCoordinator` when different shards, services, or tenants need
separate consensus instances but share the same process:

| Use case | Guidance |
|---|---|
| Single replicated state machine | Use `RaftNode` directly |
| Multiple independent consensus groups on one node | `MultiRaftCoordinator` |
| Geo-distributed groups across AZs | Pass `zoneTopology` option |

---

## Construction

```ts
import { MultiRaftCoordinator } from 'distributed-core';
import type { MultiRaftCoordinatorOptions, RaftConfig } from 'distributed-core';

const defaultRaftConfig: RaftConfig = {
  electionTimeoutMs: 150,
  heartbeatIntervalMs: 50,
  dataDir: '',       // overridden per-group; this field is ignored at coordinator level
  snapshotThreshold: 1000,
};

const coordinator = new MultiRaftCoordinator(
  'node-1',           // localNodeId
  transport,          // Transport
  cluster,            // ClusterManager
  rpcRouter,          // RaftRpcRouter
  {
    defaultRaftConfig,
    dataDir: './data/raft',       // groups live at ./data/raft/groups/{groupId}/
    zoneTopology,                 // optional — for multi-AZ replication cadence
  },
);
```

## Lifecycle

```ts
await coordinator.start();
// Creates ./data/raft/groups/ directory; required before createGroup

await coordinator.stop();
// Stops all groups (removeData: false — data is preserved for restart)
```

---

## Creating and destroying groups

```ts
import type { IRaftStateMachine } from 'distributed-core';

// Implement the state machine for your domain
class CounterStateMachine implements IRaftStateMachine<'increment', number> {
  private count = 0;
  apply(_cmd: 'increment', _seq: number): number { return ++this.count; }
  get(): number { return this.count; }
  snapshot() { return this.count; }
  restore(state: unknown) { this.count = state as number; }
  get clusterConfig() { return { members: [] }; }
}

const sm = new CounterStateMachine();

// Create a Raft group — returns a typed RaftGroup facade
const group = await coordinator.createGroup<'increment', number>({
  groupId: 'counter-shard-1',
  members: ['node-1', 'node-2', 'node-3'],
  stateMachine: sm,
  // Optional: per-group config overrides (dataDir is always ignored)
  config: { electionTimeoutMs: 300 },
  // Optional: live membership provider (defaults to static members above)
  getAliveMembers: () => cluster.getAliveMembers().map(m => m.id),
});

// Destroy a group — removes data directory by default
await coordinator.destroyGroup('counter-shard-1');

// Destroy and preserve data (e.g. for planned restart)
await coordinator.destroyGroup('counter-shard-1', { removeData: false });
```

Throws if `groupId` already exists. Throws if the coordinator is not started.

---

## Using a RaftGroup

`RaftGroup<TCommand, TResult>` is a typed facade over the underlying
`RaftNode`. Ownership stays with the coordinator — destroy via
`coordinator.destroyGroup()`, not directly on the group.

```ts
// Propose a command — must be the leader for this group
try {
  const { index, result } = await group.propose('increment');
  // result: number — what the state machine returned
} catch (e) {
  if (e instanceof NotLeaderError) {
    const leaderId = group.getLeaderId();
    // Forward to the leader node
  }
  if (e instanceof RaftTimeoutError) {
    // Proposal did not commit within the deadline
  }
}

// Linearisable read — wait for commit to catch up, then read state
const commitIndex = await group.readIndex();
// ...wait until group.getLastApplied() >= commitIndex...
const value = sm.get();

// Introspection
group.isLeader()         // boolean
group.getLeaderId()      // NodeId | null
group.getCurrentTerm()   // number
group.getCommitIndex()   // number
group.getLastApplied()   // number
group.getRole()          // 'leader' | 'follower' | 'candidate'
group.getStateMachine()  // the IRaftStateMachine you passed in
```

### Group events

```ts
group.on('role-change', ({ role, term }) => { });
group.on('leader-change', ({ leaderId, term }) => { });
group.on('commit-advanced', ({ commitIndex }) => { });
group.on('entry-applied', ({ index, result }) => { });
group.on('snapshot-created', ({ index, term }) => { });
group.on('snapshot-installed', ({ index, term, fromLeader }) => { });
group.on('term-changed', ({ prevTerm, newTerm }) => { });
```

---

## Coordinator-level access and events

```ts
// Look up a group by ID
const g = coordinator.getGroup<'increment', number>('counter-shard-1');
// null if not registered

// Iterate all groups
coordinator.getAllGroups();   // readonly RaftGroup<unknown, unknown>[]
coordinator.getGroupCount(); // number

// Coordinator events
coordinator.on('group-created', ({ groupId }) => { });
coordinator.on('group-destroyed', ({ groupId }) => { });
// Fires on any group's leader change — useful for cluster-level dashboards
coordinator.on('group-leader-changed', ({ groupId, leaderId, term }) => { });
```

---

## Storage layout

```
{dataDir}/
  groups/
    counter-shard-1/
      raft.log
      raft.state
      snapshots/
    billing-shard-2/
      ...
```

Each group's directory is created by `createGroup` and deleted by
`destroyGroup` (unless `removeData: false`). Groups are fully isolated:
a failure in one group's storage does not affect others.

---

## Operational notes

- **`start()` before `createGroup()`.** The coordinator must be running
  before any group is created. Calling `createGroup` on a stopped
  coordinator throws immediately.
- **`stop()` preserves data.** Coordinator `stop()` calls `destroyGroup`
  with `removeData: false` on every group — data survives planned restarts.
  To permanently remove a group's data, call `destroyGroup` explicitly
  before stopping.
- **`dataDir` per-group config override is ignored.** The coordinator
  always places group data under its own `{dataDir}/groups/{groupId}/`
  to enforce storage isolation. Any `dataDir` in the per-group `config`
  override is silently replaced.
- **RPC routing is the caller's responsibility.** `MultiRaftCoordinator`
  constructs each group with the same `RaftRpcRouter`. Phase F2b (not yet
  shipped) will add `groupId` stamping so the router dispatches to the
  right group. Until then, single-group deployments work out of the box;
  multi-group deployments need a custom router.

## See also

- `src/cluster/raft/multi/MultiRaftCoordinator.ts`
- `src/cluster/raft/multi/RaftGroup.ts`
- `docs/patterns/leader-election.md` — single-group Raft leader election
- `docs/patterns/quorum-readwrite.md` — quorum reads/writes without Raft
