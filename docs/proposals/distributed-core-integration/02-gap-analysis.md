# 2. Gap Analysis

Chapter 1 described what exists. This chapter scores what is *missing*
against the operational pain observed in the last two weeks of running
the cluster — and against a short wish list the team has implicitly
converged on.

## 2.1 Observed operational pain (past 14 days)

Ranked by severity and frequency:

| Incident / friction | Root cause | Today's "fix" |
|---|---|---|
| sfu-4/5/6 ghost nodes persisting in dashboard after scale-down | 30s lastSeen window is loose; only admin-Prune clears full state | Operator clicks "Prune now" |
| sfu-2 CrashLoopBackOff after ConfigMap schema drift | Unrelated to coordination — deployment-side | `kubectl delete pod` |
| Channel "stuck in pending" for 30s+ | Ownership refresh timer wedged behind event-loop starvation caused by zombie ffmpeg | Operator `pkill -9 ffmpeg` + pod restart |
| Zombie ffmpeg from deleted channels | Deletion notification doesn't reach downstream process supervisors when owning pod dies | Manual kill |
| WHEP returns 201 with no bytes | Stale piped-producer registry from before pod restart; routed consumers to dead pipes | Wait for client retry after cleanup |
| Manual mesh re-establishment after pod restart | No "welcome back" event — new pod must be re-integrated by producer re-publish | Accept restart loss |
| Recording download 404 after pod was drained | Recording `nodeId` stamp is frozen; redirects to a dead pod | Operator re-uploads or ignores |

Six of seven are coordination problems. One (CrashLoopBackOff) is not,
and is out of scope for this proposal.

## 2.2 Wish list (explicit + implicit)

From dashboard, roadmap, and recent conversations:

1. **Cheap leader-elected singletons** — we want a metrics aggregator,
   thumbnail garbage collector, recording re-indexer, and nightly
   WAL compactor that each run on exactly one pod at a time.
2. **Placement-aware channel assignment** — "first WHIP wins"
   is not acceptable as pod count grows. Consistent hash or
   least-loaded should be the default.
3. **Automatic recovery from pod loss under 10 seconds** — today best
   case is ~30s (TTL expiry); WHEP clients typically give up before
   then.
4. **No ghost state** — stale node entries, stale pipes, stale pipe
   producers must be reaped without human action.
5. **Observability of membership** — every transition (node joined,
   node suspected, node dead, node recovered) should produce an event
   we can log, metric, and alert on.
6. **Split-brain detection** — two pods claiming ownership of the same
   ARN should be *visible* even if not automatically prevented.

## 2.3 Scoring the gap

Against the wish list, today's Redis-based coordination scores:

| Wish | Today | Needed |
|---|---|---|
| 1. Leader-elected singletons | 0 — no lock primitive | `ClusterLeaderElection` (exists in distributed-core) |
| 2. Placement strategies | 0 — first-writer-wins | `ResourceRouter` + `HashPlacement` / `LeastLoadedPlacement` |
| 3. <10s failure recovery | ~30s TTL expiry | `FailureDetector` (6s DEAD) + `AutoReclaimPolicy` (jittered reclaim) |
| 4. No ghost state | manual prune | `FailureDetectorBridge` (auto-cleanup on node-failed event) |
| 5. Membership observability | zero — no events, just Redis polling | `ClusterManager` events + `MetricsRegistry` hooks |
| 6. Split-brain detection | zero | Partial — distributed-core doesn't prevent it either (see chapter 5) |

Five of six wishes map cleanly onto distributed-core primitives that
already exist. The sixth (split-brain detection) is partially covered
and is one of the upstream requests in chapter 5.

## 2.4 Why not just harden the Redis layer?

A fair alternative is: keep Redis, add `redlock` for locks, tighten the
heartbeat loop, add proper `EX NX` claim semantics, and write our own
failure-detector/reclaim logic in `src/services/`.

**The counterargument is maintenance cost.** The primitives we would
need to write are:

- A heartbeat-based failure detector with active probing
- A fair, jittered orphan-reclaim policy
- A lease-renewing leader election with deposition on renewal failure
- An `EntityRegistry`-shaped ownership map with event emission
- A placement-strategy abstraction

That is nontrivial code. It has well-known failure modes that a small
team is unlikely to get right on first attempt (thundering herd,
lease-fencing, split-brain during partition). `distributed-core`
already has tests for each of these, documented limitations, and a
small but focused API surface.

The payoff from the "just use Redis harder" path is that the
ownership, heartbeat, and cleanup code all stays in this repo, where
it is easier to iterate on. The payoff from the `distributed-core`
path is that any future service built on these primitives gets the
same cluster-aware guarantees for free.

We believe the second payoff is larger, *provided* the upstream
requests in chapter 5 land. Chapter 6 revisits this decision with
sharper risk-weighting.

## 2.5 Non-goals

Stating these explicitly so the scope stays honest.

- **Not consensus.** We are not chasing Paxos/Raft semantics.
  `distributed-core` is eventually-consistent and we accept that.
- **Not a replacement for Redis as a key-value store.** Channel
  metadata, stream-key reverse lookup, and recording lists stay on
  Redis.
- **Not a replacement for Kubernetes.** Pod lifecycle, scaling, and
  restart policy remain the responsibility of `kubectl` and the
  StatefulSet controller.
- **Not a cross-region story.** Everything assumed single-cluster,
  single-region. Geo-distributed clusters introduce partition
  semantics that `distributed-core` itself flags as out of scope.

---

Next: [integration architecture](03-integration-architecture.md).
