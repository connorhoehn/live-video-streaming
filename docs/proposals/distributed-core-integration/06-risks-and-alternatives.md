# 6. Risks & Alternatives

## 6.1 Risks

Ordered by severity, with the phase at which each risk crystallizes
and a concrete mitigation.

### 6.1.1 Split-brain during partition (phase 2) — **High severity, low frequency**

Two pods claim ownership of the same ARN during a network partition
or Redis flap. Both accept WHIP writes. Recording and mesh fan-out
diverge until the partition heals.

**Why the current system is better here.** Redis TTL claim + 307
redirect means a second claimer has to wait 30s for the old key to
expire; the current-owner pod almost always wins those 30s. It's slow
but serial.

**Why the new system is worse here.** Failure detection is 6s, so the
split-brain window opens 5× faster. The registry is eventually
consistent, so writes on both sides are persisted locally and collide
on heal.

**Mitigation.**
- Upstream request 5.1 (fencing tokens) closes this properly.
- Until it lands: **application-layer fencing.** When a WHIP post
  accepts a stream, it writes a `claimEpoch` field into Redis
  (`channel:epoch:<arn>`). Any mesh/recording write includes the
  epoch. Higher epoch wins. This is a ~40-line addition to
  `src/api/channels/whip.js` and is in scope for phase 2.
- Operationally: alert on `dcore_election_leader_count{group="X"} > 1`
  and `dcore_router_duplicate_claim_total > 0` (we add this counter
  ourselves).

### 6.1.2 API instability of a pre-1.0 library (all phases) — **Medium severity, medium frequency**

`distributed-core` README says "This is a research kernel and
pre-production library." The API can change between minor versions.
Our integration is wide (kernel-level) so drift is expensive.

**Mitigation.**
- Pin to a specific version in `package.json` (`"distributed-core":
  "0.3.1"`, not `^0.3`).
- Write the wrapper `src/cluster/kernel.js` as a narrow adapter —
  the rest of this codebase imports from our wrapper, never directly
  from `distributed-core`. If the upstream API shifts, the blast
  radius is one file.
- Contribute the changes we need back, so the version we depend on is
  one we helped shape.

### 6.1.3 Event-loop starvation still wedges failure detection (phase 1+) — **Medium severity**

The zombie-ffmpeg incident showed that a stuck Node event loop can
silently pass Redis health checks while the SFU is unresponsive. The
same problem applies to `FailureDetector`'s heartbeat: it's a
`setInterval` on the main loop. An overwhelmed pod happily heartbeats
while refusing real work.

**Mitigation.**
- Enable `enableActiveProbing` (default on) — peers will probe
  silent-but-alive-on-loop pods and can still mark them DEAD if the
  ping handler can't respond.
- Pair heartbeat with a **true readiness** probe on `/api/health`
  that exercises a mediasoup operation (e.g. `router.getRtpCapabilities()`).
  Kubernetes already kills pods on probe failure, so this covers the
  case where distributed-core can't.
- Track `event_loop_lag_ms` as a Prometheus metric. Pods with >500ms
  lag are candidates for pre-emptive restart.

### 6.1.4 Redis becomes a harder dependency, not a softer one (all phases) — **Low severity**

We're using Redis for *both* transport (PubSub) and storage (channel
metadata). An outage is worse — today it's "no new channels," tomorrow
it's "no cluster coordination either."

**Mitigation.**
- Isolated failure: failing Redis only stops *new* claims, not
  existing ones. In-memory `EntityRegistry` keeps serving reads until
  reconnect.
- Redis HA deployment: we already run Bitnami Redis in Kubernetes with
  persistence. A Sentinel or Cluster upgrade closes the resilience
  gap for both roles simultaneously.
- Long-term: pluggable transport means we could swap to NATS for
  coordination while keeping Redis as a pure KV store.

### 6.1.5 Tombstone memory growth (phase 4) — **Low severity, high eventuality**

If we adopt the CRDT registry (phase 4), tombstones grow unbounded
per upstream request 5.3. A cluster that churns 100 channels/day hits
an uncomfortable memory footprint within months.

**Mitigation.**
- Delay CRDT adoption until upstream 5.3 lands, or PR it ourselves.
- Fall back to WAL registry (simpler semantics, bounded by compaction)
  if CRDT timelines slip.

### 6.1.6 Premature leader election feels like regression (phase 3) — **Low severity, one-time**

The first time a leader-elected worker moves between pods, it will
look to an operator like "the metric is flapping." The log line is
`leader-changed`, not `stable on pod-2 for 47 minutes`.

**Mitigation.**
- Stability SLO: log at info "leader-changed" once; leader-deposed +
  leader-elected within 10s should be flagged in dashboard as a
  routine failover, not an incident.
- Keep leader-elected workers idempotent so a brief double-execution
  has no semantic impact.

## 6.2 Alternatives considered

### 6.2.1 Keep Redis, add `redlock`

**Shape.** Add the `redlock` library (Redis-based distributed lock
using the Redlock algorithm) for the "only one pod runs this" cases.
Tighten heartbeat cadence to 1s. Write our own auto-reclaim loop.

**Pros.**
- Minimal new dependency surface. `redlock` is stable, ~10 years old.
- No new conceptual framework for the team.
- Everything stays visible in `redis-cli`.

**Cons.**
- Redlock has well-documented theoretical issues (Kleppmann vs.
  Antirez debate). Fine for our scale but not a growth path.
- We'd still hand-roll failure detection, reclaim, leader election.
  That's ~400 lines of code with subtle bugs that `distributed-core`
  has already survived.
- No placement strategies. No primitive composition.

**Verdict.** Viable for 3-pod clusters, awkward for 30. If we wanted
the minimum change possible, this would be it. We don't want the
minimum change.

### 6.2.2 Adopt etcd or Consul

**Shape.** Replace Redis coordination with etcd (strong consistency,
Raft). Keep Redis for non-coordination storage.

**Pros.**
- Genuine consensus. Split-brain is not a concern.
- Battle-tested at scale.

**Cons.**
- Operational overhead: a second datastore to run, monitor, back up.
- Latency: every claim is a Raft write (~10–50ms), vs. ~1ms Redis.
- For our read/write profile — ~10 claims/minute at peak — we're paying
  Raft overhead for a workload that doesn't need it.
- Client libraries are heavier, more opinionated.

**Verdict.** The right answer at *10×* our scale or stronger
consistency requirements. Not the right answer for a 3–10 pod SFU
cluster.

### 6.2.3 Adopt a Raft library directly (`dragon`, `hashicorp/raft`
equivalents in JS)

**Shape.** Embed Raft in-process. Nodes vote on channel ownership and
membership.

**Pros.**
- Full consensus, no external datastore.

**Cons.**
- JS Raft libraries are less mature than their Go/Rust counterparts.
- Operational complexity (snapshot management, log compaction) comparable
  to adopting etcd.
- Forces the whole team to learn Raft semantics — pager-page latency
  for ops that `distributed-core` would handle transparently.

**Verdict.** Strictly more work than etcd, with less of a safety net.
Not recommended.

### 6.2.4 Do nothing

**Shape.** Keep running manual Prune, keep 30s recovery windows, keep
"first WHIP wins" placement.

**Pros.**
- Zero engineering cost.

**Cons.**
- The pain inventory in chapter 2 keeps bleeding. Every 3 pods added
  doubles the operator load.
- We have no story for leader-elected singletons, which is a blocker
  for a real metrics story, recording GC, and half a dozen future
  features.

**Verdict.** Tenable this quarter, untenable next.

## 6.3 Recommendation

Ship **phase 0 and phase 1** (kernel + membership replacement)
unconditionally — they are strict wins, rollback is cheap, and they
unlock the rest.

Gate **phase 2** (channel ownership) on either:
- upstream request 5.1 (fencing tokens) landing, or
- the application-layer `claimEpoch` fencing mentioned in 6.1.1 being
  implemented and soaked.

Ship **phase 3** (leader-elected workers, auto-cleanup, placement)
after phase 2 has run in production for two weeks.

Defer **phase 4** (WAL registry, S3 recordings) until the rest has
settled.

In parallel, file the eight upstream tickets in chapter 5. The first
two (5.1 fencing, 5.4 RedisPubSubManager) we'll try to carry
ourselves. The rest await core-team direction.

## 6.4 RebalancePolicy load formula — converged design

After the cross-team round trip with the `distributed-core` agent, the
auto-rebalance load formula (originally framed as `(localLoad -
idealLoad) / max(localLoad, 1)` in §2 of `GAPS-FOR-DISTRIBUTED-CORE.md`)
landed as **cluster-mean-relative + asymmetric + P95-dampened + caller-
parameterized**. Recording the rationale here so future agents
approaching this fresh don't relitigate.

### Why not local-relative

`(localLoad - idealLoad) / max(localLoad, 1)` measures how far *this
node* is from where the placement strategy says it should be. That
works when every resource has uniform cost, but **SFU loads are
heterogeneous**: one 8 Mbps publisher equals roughly 8× 1 Mbps
publishers in CPU/network. The "ideal" isn't a count; it's an
aggregate. Local-relative also can't tell whether the cluster is
balanced — every node could be off-ideal symmetrically and no
rebalance is warranted.

### The chosen formula

```
shouldRebalance(localLoad, clusterMean, p95Window) =
  localLoad / clusterMean > 1 + thresholdAboveMean   AND
  p95(window) / clusterMean > 1 + (thresholdAboveMean - 0.05)
```

with default `thresholdAboveMean = 0.30` (we picked the upper end of
the 25–30% range for our broadcast-heavy traffic shape; the upstream
default is 0.20 for less-bursty consumers).

Three properties matter:

1. **Cluster-mean-relative.** Compares against `mean(peerLoads)` so
   "balance" is measured cluster-wide. Single-node spikes don't
   trigger rebalances if everyone is equally loaded.
2. **Asymmetric (only above mean).** A pod *below* mean does not
   rebalance — moving work TO an underloaded pod is fine, but pulling
   work FROM that pod just pushes the underload elsewhere. The
   policy only fires from the loaded side.
3. **P95 over a 60s window.** Bursty WebRTC traffic (publishers
   joining + leaving) creates short-lived load spikes. Without
   dampening, the policy flaps. P95 of the window must also exceed
   threshold — a single spike doesn't trigger.

### Caller wires `loadFn` and `peerLoadProvider`

The library can't compute load itself — it doesn't know what a
"resource" costs in the consumer's domain. Two callbacks must be
wired:

- **`loadFn(resourceId)`** — application returns a number representing
  the cost of one resource. For our SFU: `sumEgressBpsForResource(arn)`
  derived from `transportManager.getProducerStats()` aggregates.
- **`peerLoadProvider()`** — application returns `Map<nodeId, totalLoad>`
  for cluster-mean computation. For us: scrape from
  `/api/proxy/<peer>/api/health` (which already returns transport
  counts), or read a gossiped Redis hash (`peer-load:<nodeId>`)
  populated by each pod every 5s. **Without `peerLoadProvider`, the
  policy degrades to no-op + warning** — there's no defensible
  cluster-wide comparison without sampled peer state.

### What the wiring looks like

```js
new RebalancePolicy(router, {
  loadFn:               (arn)  => sumEgressBpsForResource(arn),
  peerLoadProvider:     async ()  => readPeerLoadFromRedis(),
  thresholdAboveMean:   0.30,           // 30% above mean for our workload
  dampeningWindowMs:    60_000,         // default
  dampeningPercentile:  0.95,           // default
  jitterMs:             2000,           // mirror AutoReclaimPolicy
  maxTransfersPerSecond: 5,             // throttle stampede
});
```

Phase 3 of the migration plan (chapter 4) is where this gets wired —
between leader-elected workers landing (so we have a peer-load
collector to gossip from) and `HashPlacement` becoming the default.

### Soft debt: heterogeneous loadFn samples

For us specifically, `sumEgressBpsForResource` is straightforward
(consumer count × consumer bitrate). But it's a *snapshot*, not a
moving average. Two pods sampling at different millisecond offsets
can disagree on instantaneous load by 10-20%. We accept this as
noise; the P95 dampener absorbs it. If the noise dominates, the next
step is to gossip 30s-EWMA load instead of raw sums.

---

## 6.5 Success criteria (6 months post-phase-3)

- Ghost-node incidents: 0 (vs. current ~1/week).
- Median channel recovery time after pod loss: <10s (vs. current ~30s).
- Manual Prune button usage: <1/month (vs. current ~daily).
- Leader-elected singletons running in prod: at least 3.
- Cluster scale: successfully tested at N=12 pods without placement
  degradation.
- Zero split-brain incidents (or, if any: detected and auto-mitigated
  within 1 min).

---

End of proposal. Return to the [index](README.md).
