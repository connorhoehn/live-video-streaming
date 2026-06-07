# Singleton Leader Election — Split-Brain in CRDT Mode (2026-05-13)

> **HISTORICAL — closed. The fix landed via a different path than the
> recommendation below.** SingletonManager now elects via dcore
> `LeasedKVLock` over a Redis-backed `LeaseStore` — see
> `src/cluster/singletons.js` (constructor comment cites this doc).
> The same primitive backs `ChannelRouter` per-channel claims, so
> singleton election and channel ownership share one consistency
> oracle (Redis-via-LeasedKVLock). Path B (Redis SETNX backstop) was
> NOT adopted; the LeasedKVLock primitive is strictly better — TTL +
> heartbeat + onLeaseLost are built in, no Redlock-lite handcrafting.
> `dcore_election_leader{group}=1` should now hold on exactly one
> pod per group. RECORDING_GC_ENABLED now defaults true, so this
> election is load-bearing. The original analysis below is preserved
> as the root-cause record; do not re-propose Path A/B/C — the
> migration shipped.

---

## Original 2026-05-13 analysis (preserved)

Surfaced live during the 2026-05-13 Block 9 verification on the 3-pod
colima cluster. After fixing the metric-wiring bugs in commits
`440e48f` + `0e8cd52`, the `dcore_election_leader{group}` gauge
revealed every pod independently claiming leadership for every
singleton group:

```
sfu-0: dcore_election_leader{group="recording-gc"}    1
       dcore_election_leader{group="channel-reaper"}  1
sfu-1: dcore_election_leader{group="recording-gc"}    1
       dcore_election_leader{group="channel-reaper"}  1
sfu-2: dcore_election_leader{group="recording-gc"}    1
       dcore_election_leader{group="channel-reaper"}  1
```

This is not stale post-rollout state. Each pod logged `elected leader,
starting worker` at boot, with no `deposed` events. Three live
leaders, no consensus.

## Root cause

`ClusterLeaderElection` (distributed-core) calls
`cluster.lock.tryAcquire(groupId, …)`. In our `ClusterAdapter` config:

```js
// src/services/cluster-adapter.js:98
registry: { type: registryType },   // registryType defaults to 'crdt'
```

We boot with `registry: 'crdt'`. The CRDT-backed lock is **local-only**
— `tryAcquire` succeeds on every pod independently because there is no
cross-pod arbitration. Confirmed in-cluster:

```sh
$ kubectl exec -n live-streaming sfu-0 -- node -e "
  const { Cluster } = require('distributed-core');
  const c = await Cluster.createSingleNode({
    nodeId: 'probe-x', registry: { type: 'crdt' }
  });
  await c.start();
  const h = await c.lock.tryAcquire('test-key', { ttlMs: 5000 });
  console.log('tryAcquire result:', !!h, h);
"
tryAcquire result: true {
  lockId: 'test-key',
  nodeId: 'probe-x',
  acquiredAt: 1778716978237,
  expiresAt: 1778716983237,
  fencingToken: 1n
}
```

The fencing token + lockId are tracked in the local `heldLocks` map.
There is no Raft log, no quorum check, no peer notification. CRDTs
give eventual consistency for state replication, not mutual-exclusion
locking. Singleton election needs the latter.

## Why no data corruption yet

The two singleton workers currently elected on every pod are
idempotent or independently gated:

- **`channel-reaper`** — sweeps for ghost channels (no producers + no
  recent activity). 3× sweeps means 3× scans + 3× delete attempts
  against the same Redis keys. Idempotent, just wasted work.

- **`recording-gc`** — the worker logs
  `redisMesh absent — start() is a no-op` when `RECORDING_GC_ENABLED`
  isn't set. In the running cluster, the env isn't set, so the GC is
  a no-op on every pod regardless of election outcome. The legacy
  Redis SETNX gate at `src/workers/recording-gc.js` would also serialize
  GC under multi-leader if the worker did run.

So today the multi-leader story is wrong but not user-visible.

## Why it must be fixed before `RECORDING_GC_ENABLED=true`

Once the GC worker actually runs:

- 3 pods would each scan the same `recording:*` Redis keyspace every
  `RECORDING_GC_TICK_MS`.
- 3× the metadata-read load on Redis, 3× the listObjects calls on S3
  (when destination=s3), 3× the deletion attempts.
- Disk-pressure check uses local `RECORDING_DIR` free-space — sfu-2
  would happily delete files owned by sfu-0's local volume if they
  shared a PVC, or each pod would scan/skip its own slice with no
  cross-pod coordination.
- Worst case: a pod that's about to be terminated mid-sweep leaves
  half-deleted recordings (manifest gone, segments orphaned in S3).

## Options

### A. Switch to `registry: 'raft'` (strong fix)

Distributed-core supports `registry: 'raft'` which provides
linearizable lock semantics. Singleton election would Just Work.

**Costs:**
- Requires a Raft seed cycle on first cluster boot — needs a stable
  3-pod quorum at startup, not the rolling-update-friendly pattern
  we have today.
- Per the platform handoff `b6cfc86` + `52dc30a` cluster-stability
  fixes only landed for CRDT mode; Raft mode hasn't been exercised on
  v0.18.x.
- ChannelOwnershipRouter is Raft-backed (`COORDINATION_OWNERSHIP=on`)
  and works. So Raft isn't blocked upstream — but the `ClusterAdapter`
  Cluster.create call would need to thread a separate Raft registry
  for the lock service while keeping the entity registry CRDT.
  Distributed-core may or may not support that split.

**Verification gate:** check `distributed-core` v0.18.x for whether
`Cluster.create({ registry: { type: 'raft' } })` gives a working
lock service standalone, or if it requires a separate Raft-FSM
config path.

### B. Redis-backed singleton election (cheap fix)

Layer a Redis SETNX + TTL renewal on top of `SingletonManager.start()`.
Election outcome is determined by who wins the Redis SET NX EX —
single-source-of-truth via Redis (which we already require for
channel-store + rate-limit).

```js
// pseudocode
async function tryElect(group, nodeId, leaseSec) {
  const ok = await redis.set(`election:${group}`, nodeId, 'EX', leaseSec, 'NX');
  return ok === 'OK';
}
```

**Pros:**
- ~30 lines of code in `SingletonManager`.
- No dependency on dcore registry mode — works in CRDT too.
- Easy to reason about (single Redis instance is the consistency
  oracle).

**Cons:**
- Adds a Redis dependency for singleton election. We already require
  Redis for channel-store + rate-limit + recording metadata, so this
  is incremental, not new.
- Renewal cadence + lease-loss handling needs the standard "Redlock-
  lite" pattern (renew at TTL/2, drop leadership on renewal failure).
- Architecturally inconsistent: ownership goes through dcore Raft,
  singleton election goes through Redis. Two consensus systems.

### C. Keep multi-leader, make workers safe (no-op fix)

Accept that every pod runs the worker; make the worker itself
cooperatively safe. Current `recording-gc` already has a Redis SETNX
gate; extend the same pattern to `channel-reaper`.

**Pros:**
- No election changes needed.
- Already the pattern for `recording-gc`.

**Cons:**
- Wastes compute (every pod scans even when only one will act).
- Doesn't fix the gauge: `dcore_election_leader{group}=1` on every
  pod is operationally misleading.
- The architectural intent of `SingletonManager` was clearly "elect
  one, only that one runs the work." Walking that back is a defeat.

## Recommendation

**Path B (Redis SETNX backstop)** is the right immediate fix:

- Smallest blast radius.
- Doesn't block dcore activation work.
- Operator can verify with `redis-cli get election:recording-gc`.
- Makes the `dcore_election_leader` gauge truthful again — exactly
  one pod will hold the Redis lease.

**Path A (Raft mode)** is the right *eventual* fix, but it's
contingent on distributed-core supporting CRDT-entities + Raft-lock
in the same `Cluster.create()` call, and on Raft mode being battle-
tested for our use case. File as a follow-up for the next
distributed-core agent handoff.

Path C is rejected: the gauge lie is a real operator-visibility
defect, and `recording-gc` is the more important singleton — its
correctness must not depend on every-pod-running being safe forever.

## Pointers

- `src/services/cluster-adapter.js:98` — where `registry: 'crdt'`
  is wired.
- `src/cluster/singletons.js:42-86` — `SingletonManager.start()`,
  the layer where a Redis backstop would slot in.
- `src/workers/recording-gc.js` — already has a Redis SETNX gate.
  Pattern to mirror.
- `distributed-core/src/cluster/Cluster.ts` — check `registry`
  config surface for combined CRDT-entities + Raft-locks support.
- `kubectl exec sfu-0 -- node -e "..."` — quick way to probe
  `cluster.lock.tryAcquire` behavior in any registry mode without
  redeploying.

## Live confirmation commands

```sh
# Verify all pods claim leadership (CRDT mode → split-brain).
for ip in $(kubectl get pod -n live-streaming -l app=sfu \
    -o jsonpath='{range .items[*]}{.status.podIP} {end}'); do
  echo "=== $ip ==="
  kubectl exec -n live-streaming wcli-... -- \
    curl -sS "http://$ip:3001/api/metrics" \
    | grep dcore_election_leader
done

# Expected after fix: exactly one pod returns `=1` per group.
```
