# Phase C3 — Cross-DC replication

## Goal

Ship a replicator that streams `ChangeFeed<K,V>` mutations from a source cluster to a destination cluster over a pluggable transport. Many-to-many topology with cluster-id origin tags to prevent loops.

## Why

Library has multi-AZ replication within one cluster (Raft groups + zone-aware placement). It has nothing for cross-cluster replication. Cassandra-style multi-region active-active and DynamoDB Global Tables both need this.

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper contract C3; depends on A1, B3
2. `docs/specs/library-expansion/01-rationale.md`
3. `src/cluster/changefeed/ChangeFeed.ts` (paper contract from B3) — the mutation source

## Paper-contract dependencies

- **A1** — `PartitionId`
- **B3** — `ChangeFeed<K,V>`, `Mutation<K,V>`, `Cursor`, `MutationWithCursor<K,V>`

Code against the contracts in `00-system-context.md`.

## Files to create

### Source
- `src/cluster/replication/CrossDCReplicator.ts` — main class
- `src/cluster/replication/CrossDCCursorStore.ts` — interface + `InMemoryCrossDCCursorStore` reference
- `src/cluster/replication/types.ts` — `ClusterId`, supporting types
- `src/cluster/replication/index.ts` — barrel exports

### Tests
- `test/unit/cluster/replication/CrossDCReplicator.unit.test.ts`
- `test/integration/cluster/replication/two-cluster-stream.integration.test.ts`

### Public exports
- Add to `src/index.ts`: `CrossDCReplicator`, `CrossDCCursorStore`, `InMemoryCrossDCCursorStore`, `ClusterId`

## Concrete signatures

Lift the contract from `00-system-context.md` section C3 verbatim.

### `InMemoryCrossDCCursorStore` reference

```ts
// src/cluster/replication/CrossDCCursorStore.ts
export class InMemoryCrossDCCursorStore implements CrossDCCursorStore {
  private cursors = new Map<string, Cursor>(); // key: `${partitionId}|${remoteCluster}`
  async load(partitionId: PartitionId, remoteCluster: ClusterId): Promise<Cursor | null>;
  async save(partitionId: PartitionId, remoteCluster: ClusterId, cursor: Cursor): Promise<void>;
}
```

### Implementation notes

- For each `sourceFeed` in `sourceFeeds`:
  - On `start()`:
    - Load cursor from `cursorStore.load(feed.partitionId, remoteClusterId)`
    - Subscribe via `feed.subscribe(cursor)`
    - Iterate the async iterable
    - For each `MutationWithCursor`:
      - Check origin tag: if `mutation` carries an origin (added below), and origin matches `remoteClusterId`, SKIP — this is a loop
      - Otherwise: `apply(remoteClusterId, mutation)` (caller-supplied RPC)
      - On success: `cursorStore.save(feed.partitionId, remoteClusterId, mutation.cursor)`
      - On failure: retry with exponential backoff, log to metrics, eventually resume from last saved cursor
- Loop prevention via origin tag:
  - Each `Mutation<K,V>` flowing through a CrossDCReplicator's `apply` is annotated with `originClusterId: localClusterId` BEFORE being applied on the remote side
  - The remote's apply implementation (consumer-supplied) is responsible for embedding `originClusterId` into the mutation it `publish`es into its own `ChangeFeed`
  - When that mutation reaches another `CrossDCReplicator` heading back to the original cluster, the origin tag matches and the mutation is skipped
  - **Library annotation**: extend `Mutation<K,V>` with optional `originClusterId?: ClusterId` field (additive; default undefined for local mutations)
  - This is a B3 contract update — coordinate via the B3 brief; until then, the C3 agent annotates externally (e.g., via a wrapper map). Surface this dependency in the final report if B3 doesn't add the field.
- Lag computation:
  - For each partition, lag = `feed.latestCursor - lastSavedCursor` (numeric subtraction if cursor is a stringified seqnum; abstract if not)
  - The library doesn't impose a cursor format, so lag is a best-effort number; if the cursor is opaque, lag is 0 (with a flag indicating opaque)
- Metrics: `crossdc.mutations.applied`, `crossdc.mutations.failed`, `crossdc.mutations.skipped` (loop prevention), `crossdc.lag` (gauge per partition), `crossdc.apply.duration` (histogram)
- `start()` returns once initial cursor is loaded; the iteration runs as a detached async task
- `stop()` cancels the iteration and awaits its completion

## Test plan

### `CrossDCReplicator.unit.test.ts`
Mock `apply`, `cursorStore`. Use an `InMemoryChangeFeed`.
- Publish 5 mutations on source feed; replicator applies all 5 on remote in order
- Cursor is saved after each successful apply
- `apply` throws on the 3rd mutation: replicator retries; subsequent mutations queued behind it
- Origin tag: source mutation carries `originClusterId: 'cluster-B'`, replicator targets cluster B → skipped, metric incremented, NO apply call
- `stop()` cancels the iteration mid-stream; subsequent mutations not applied
- Restart picks up from saved cursor (no replay of already-applied)

### Integration test
`two-cluster-stream.integration.test.ts`:
- Two `InMemoryChangeFeed`s representing two clusters
- Replicator A→B, Replicator B→A
- Publish a mutation on A with no origin → A→B applies it on B with origin=A
- Loop check: B's feed sees the mutation; replicator B→A skips it (origin matches A)
- Publish a mutation on B with no origin → B→A applies it on A with origin=B
- Verify no duplicates, no loops

## Acceptance

- [ ] All listed unit tests pass
- [ ] Integration test passes (two-cluster loop prevention)
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks
- [ ] No transport coupling — `apply` is caller-supplied

## Out of scope

- Don't implement automatic conflict resolution across clusters — that's a consumer concern (LWW, CRDT merge)
- Don't ship a transport — the `apply` callback is the seam
- Don't implement bidirectional batching / compression — first cut is per-mutation; optimization is later
- Don't ship a durable cursor store — in-memory reference only

If you find an unstated dependency, surface it in your final report. **In particular**, if `Mutation<K,V>` does NOT have an `originClusterId` field after B3 lands, you must surface this — it's the loop-prevention mechanism.

## Dispatch context

```
Implement Phase C3 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/C3-cross-dc-replication.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (sections C3, A1, B3 are LAW)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/C3-cross-dc-replication.md (your brief)

You depend on B3 (concurrent worktree). The Mutation<K,V> origin tag is
the loop-prevention mechanism — coordinate via the contract in B3.

In-memory reference only; transport is caller-supplied via `apply`.

Your worktree is the absolute working directory. Do NOT write to the
main repo path.

Don't expand scope. Surface unstated dependencies.
```
