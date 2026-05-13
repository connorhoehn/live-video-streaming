# Phase C1 — Anti-entropy / Merkle sync

## Goal

Ship a background reconciler that compares per-replica `KVStore` contents using Merkle trees and exchanges diverging key ranges to repair drift.

## Why

AP systems (e.g., consumers using B2's quorum protocol) accumulate divergent state when replicas miss writes during partitions. Background anti-entropy is the standard fix — Cassandra and DynamoDB both run something like this. Without it, the AP path is incomplete.

## Required reading

1. `docs/specs/library-expansion/00-system-context.md` — paper contract C1; depends on A1, A2
2. `docs/specs/library-expansion/01-rationale.md`
3. `src/persistence/kv/KVStore.ts` (from A2, paper contract) — the source of truth being reconciled
4. `src/cluster/partition/Partition.ts` (from A1, paper contract) — partition + replicas

## Paper-contract dependencies

- **A1** — `Partition<K>`, `KeyRange<K>`, `NodeId`
- **A2** — `KVStore<K,V>`, `KVEntry<K,V>`, `ScanOptions<K>`

Code against the contracts in `00-system-context.md`.

## Files to create

### Source
- `src/cluster/antientropy/MerkleSyncer.ts` — class
- `src/cluster/antientropy/MerkleTree.ts` — tree construction over a KVStore range
- `src/cluster/antientropy/types.ts` — `MerkleSubtree<K>`, `ConflictResolver<V>`, `SyncResult`
- `src/cluster/antientropy/index.ts` — barrel exports

### Tests
- `test/unit/cluster/antientropy/MerkleTree.unit.test.ts`
- `test/unit/cluster/antientropy/MerkleSyncer.unit.test.ts`
- `test/integration/cluster/antientropy/two-replica-divergence.integration.test.ts`

### Public exports
- Add to `src/index.ts`: `MerkleSyncer`, `MerkleSubtree`, `ConflictResolver`, `SyncResult`, `MerkleTree`

## Concrete signatures

Lift the contract from `00-system-context.md` section C1 verbatim.

### `MerkleTree` helper

```ts
// src/cluster/antientropy/MerkleTree.ts
/**
 * Build a Merkle tree over a key range of a KVStore. Leaves cover roughly
 * `leafSize` keys; the tree depth is bounded by `maxDepth`.
 *
 * Hash is sha256 over canonical JSON of (sorted key, value) pairs.
 */
export class MerkleTree<K, V> {
  static async build<K, V>(opts: {
    store: KVStore<K, V>;
    range: KeyRange<K>;
    leafSize: number; // default 256
    maxDepth: number; // default 16
    compare: (a: K, b: K) => number;
  }): Promise<MerkleSubtree<K>>;

  /**
   * Diff two subtrees. Returns the leaf-level ranges where hashes differ.
   * If a side is missing (one tree is null), returns the entire opposite range.
   */
  static diff<K>(
    a: MerkleSubtree<K> | null,
    b: MerkleSubtree<K> | null,
  ): readonly KeyRange<K>[];
}
```

### `MerkleSyncer` implementation notes

- On each `intervalMs` tick:
  1. For each replica in the partition (excluding self):
     - Build local subtree for the partition's full key range
     - `fetchSubtree(replica, range)` — get remote subtree
     - `MerkleTree.diff(local, remote)` → list of diverging ranges
     - For each diverging range:
       - `fetchValues(replica, keys)` for the range (the agent decides whether to refetch local; simpler: always refetch local for the divergent range)
       - Pair up by key; for each key:
         - `resolve(local, remote)` → winning value
         - If winner !== local, write to local store via `localStore.put(key, winner)` (or `delete` if undefined)
- Metrics: `antientropy.sweeps.total`, `antientropy.sweeps.errors`, `antientropy.keys.compared`, `antientropy.keys.repaired`, `antientropy.bytes.exchanged`, `antientropy.sweep.duration` (histogram)
- The syncer holds NO state between sweeps — every sweep rebuilds the tree from scratch
- Concurrency: only one in-flight sweep per partition at a time; second tick during in-flight is a no-op
- `start()` schedules the first tick; `stop()` cancels and awaits any in-flight sweep
- `sync()` forces a sweep regardless of cadence; returns when complete

### Tree shape and bandwidth

- Leaf granularity bounds the diff resolution: smaller leaves → finer diffs but more hashing work
- The `fetchSubtree` RPC exchanges the WHOLE tree per sweep — this is the dominant cost. The transport (which is consumer-supplied via the `fetchSubtree` callback) decides whether to compress.
- Library does NOT impose a transport. The callback signature is `(replica, range) => Promise<MerkleSubtree<K>>`; consumers wire it to PeerMessaging or whatever they prefer.

## Test plan

### `MerkleTree.unit.test.ts`
- Empty range: returns a leaf with hash = sha256("") (or a defined empty hash)
- Single key: leaf with hash over (key, value)
- Many keys: tree depth ≤ maxDepth, leaves cover ≤ leafSize keys
- Identical stores produce identical root hashes
- Single-key divergence produces a diff covering exactly that key's leaf range
- Whole-range divergence produces a diff covering the full range

### `MerkleSyncer.unit.test.ts`
Mock `fetchSubtree`, `fetchValues`, `localStore`, `resolve`. Build a 2-replica setup:
- No divergence: 0 keys repaired
- Local missing 5 keys remote has: 5 keys put on local
- Remote missing 3 keys local has: 0 puts on local (resolve returns local; though depending on resolver, could repair via delete on remote — but the syncer in C1 only writes local)
- Conflict (both have a different value): `resolve` called; winner written if not local
- Failed `fetchSubtree` for one replica: skipped, sweep continues with remaining replicas, error metric incremented
- Two ticks in quick succession: second is a no-op while first is in flight

### Integration test
`two-replica-divergence.integration.test.ts`:
- Two `MemoryKVStore` instances (A and B) representing two replicas
- Seed both with 1000 identical keys
- Diverge: write 50 different values into A, delete 30 from B
- Wire `fetchSubtree`/`fetchValues` to walk B's local store
- Run one sweep; assert A's store has the merged result (per a `lastWriterWins` resolver)
- Verify metrics: keysRepaired = 50, etc.

## Acceptance

- [ ] All listed unit tests pass
- [ ] Integration test passes
- [ ] `npx tsc --noEmit` clean
- [ ] Exports added to `src/index.ts`
- [ ] No `any` leaks
- [ ] No transport coupling — `fetchSubtree`/`fetchValues` are caller-supplied

## Out of scope

- Don't pick a default conflict resolver — every consumer has different semantics (LWW, vector clocks, CRDT merge)
- Don't auto-rebuild trees on KVStore writes — the sweep cadence is explicit
- Don't implement bidirectional repair (writing to remote replicas) — that's a follow-up. C1 only writes to the LOCAL store.
- Don't ship a transport — the callbacks are the seam

If you find an unstated dependency, surface it in your final report.

## Dispatch context

```
Implement Phase C1 from /Users/dev/Projects/distributed-core/docs/specs/library-expansion/phases/C1-anti-entropy.md.

Required reading:
1. docs/specs/library-expansion/00-system-context.md (sections C1, A1, A2 are LAW)
2. docs/specs/library-expansion/01-rationale.md
3. docs/specs/library-expansion/phases/C1-anti-entropy.md (your brief)

You depend on A1 and A2 (concurrent worktrees). Code against paper
contracts; imports resolve at merge time.

Background reconciler — local writes only. Bidirectional repair is a
follow-up.

Your worktree is the absolute working directory. Do NOT write to the
main repo path.

Don't expand scope. Surface unstated dependencies.
```
