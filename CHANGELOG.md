# Changelog

## 2026-10-16 — fenced channel ownership on distributed-core 0.49.0 (lane V1)

Upstream refinement goal, phase U5 (`aws-agentcore/docs/upstream-refinement-goal.md`).

- **distributed-core pin** moved from `b6f38f57` (v0.42.1) to
  `f0931a9b5c8fbd41d02c2a02d570c6d064a0da7c` (v0.49.0, contains v0.48.0).
  Breaking changes in between that touch this repo: the OpenTelemetry SDK
  packages, `lz4` and `zstd-codec` became optional peers (all already direct
  dependencies here; `@opentelemetry/resources` / `semantic-conventions`
  still arrive through `sdk-node`), and `redis` is a new optional peer
  (satisfied by our `redis@5`). Every symbol this repo imports from the root,
  `cluster/locks` and `messaging/peer` is unchanged.
- **`src/cluster/RedisLeaseStore.js` is deleted.** Its replacement,
  `src/cluster/FencedLeaseStore.js`, wraps the library's `FencedLease`
  (`distributed-core/cluster/leases`): `SET NX PX` plus `INCR <key>:fence` in
  one script, so every acquire of a key returns a strictly larger fencing
  token, and a lease that cannot prove ownership by its own deadline fences
  itself permanently.
- **Channel ownership (`ChannelRouter`)** claims through the fenced lease,
  single-flight per arn inside a pod. `claim()` answers `owned: true` only
  with a live lease and returns its `fencingToken`. When the lease fences,
  the pod drops the claim, releases the registry handle and the room-affinity
  lease, emits `ownershipLost`, and refuses every further write for that arn
  (`checkWrite`) until it holds a new lease.
- **Ownership-guarded writes carry and check the token.** WHIP refuses
  router/producer creation (503, retry) when the pod's lease fenced after the
  claim. `MeshPipeManager` refuses to fan out a fenced room, stamps
  `fenceToken` on every `mesh.pipe.produce`, and the receiving pod rejects a
  token below its per-room high-water mark or below the newest token in Redis
  ("stale fencing token"). The first produce under a newer token retires the
  room's piped producers minted under older tokens; the `resource:orphaned`
  teardown now closes only the dead owner's piped producers, so a new owner's
  pipes survive a late orphan event.
- **Singleton workers (`SingletonManager`)** elect through the same fenced
  lease; a leader whose renewals stop landing stops its worker by its own
  deadline.
- Tests: `test/channel-owner-failover-fenced.test.js` (four in-process nodes,
  the owner killed; ownership moves once, pipes rebuilt idempotently, no
  orphaned pipe or producer, the returning owner's stale token rejected) is in
  the unit runner. `test/helpers/fake-lease-redis.js` interprets the
  library's lease scripts in memory. `anti-stampede-multi-pod` tests 2 and 5
  now assert one winning pod and strictly increasing fencing tokens, and
  delete the `:fence` counters they create.
