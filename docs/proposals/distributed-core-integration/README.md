# Proposal — Integrate `distributed-core` as the Cluster Coordination Backbone

**Status:** Phase 0 mostly done · **Last updated:** 2026-04-30 ·
**Author:** claude + connor

> **Quick status:** distributed-core installed via local `file:` link
> (sibling repo at `/Users/dev/Projects/distributed-core`,
> currently 0.12.0); cluster kernel boot wired in `src/app.js` behind
> `COORDINATION_KERNEL=off` by default; smoke test 3/3 PASS on
> distributed-core@0.12.0 (post the v0.4.0 `transport`→`pubsub` rename);
> pre-phase-2 baselines locked in. Awaiting maintainer-credentialed
> `npm publish` to switch the install from `file:` to `^x.y.z`
> (tracked separately as hub#131). Phase 1 (membership swap) is the
> next milestone. See [TECH-DEBT.md](TECH-DEBT.md) status snapshot
> for the full picture.

This proposal argues that the `distributed-core` library (sibling repo at
`/Users/dev/Sandbox/distributed-core`) should replace the ad-hoc
Redis-based coordination layer in this project. The goal is stronger
self-healing (automatic orphan reclamation, failure detection, leader
election with lease renewal) and a cleaner path to horizontal scale
(placement strategies, pluggable membership).

The proposal is also a forcing function to identify what
`distributed-core` is *missing* today — upstream requests are catalogued
alongside the integration plan, so both repos evolve together rather
than this project forking primitives it needs.

---

## Chapters

1. [Current coordination surface](01-current-state.md) — every place this
   project writes or reads cross-pod Redis state, with file:line refs.
2. [Gap analysis](02-gap-analysis.md) — what the current surface cannot
   do (that operators feel), scored against a wish list.
3. [Integration architecture](03-integration-architecture.md) — the
   primitive-by-primitive mapping between
   `distributed-core` and this codebase. What gets replaced, what stays
   on Redis, what is net-new.
4. [Migration phases](04-migration-phases.md) — a four-phase rollout
   that never takes the cluster fully offline. Each phase is
   independently shippable and reversible.
5. [Upstream requests to `distributed-core`](05-upstream-requests.md) —
   eight concrete gaps in the library that, if closed, make this
   integration materially better. Each is labeled *blocker* / *strong*
   / *nice* so the `distributed-core` team can triage.
6. [Risks & alternatives](06-risks-and-alternatives.md) — where this
   plan can go wrong, the alternatives considered (keep Redis + redlock;
   adopt etcd; adopt Raft), and why `distributed-core` wins on balance.
7. [Migration readiness](MIGRATION-READINESS.md) — gaps in **this**
   project that must be closed for the migration to land; sized
   in engineer-days and indexed by which phase they gate.
8. [Gap report for `distributed-core`](GAPS-FOR-DISTRIBUTED-CORE.md) —
   project-neutral hand-off document for the **other** team; safe
   to share verbatim. Mirrors chapter 5 but reads cold (no
   live-video-streaming context).
9. [Tech-debt ledger](TECH-DEBT.md) — running list of debt items
   surfaced after the phase 0 reconcile (TD-1 through TD-18).
   Recommended unblock order at the bottom.

## TL;DR

- **What changes.** Channel ownership, node membership, pipe-transport
  registry, and stale-state cleanup all move from hand-rolled Redis
  patterns onto `EntityRegistry` + `ResourceRouter` +
  `FailureDetector` + `AutoReclaimPolicy`.
- **What stays.** Channel *metadata* (name, stream key, ingest URL),
  stream-key reverse lookup, and recording list storage remain on Redis
  — `distributed-core` is a coordination kernel, not a key-value store.
- **What appears.** Leader-elected singletons become cheap:
  metrics-aggregator, recording-index rebuilder, thumbnail GC, backfill
  jobs. Manual "Prune now" becomes unnecessary for the common case of
  dead pods.
- **What we ask upstream.** Fencing tokens for leader election,
  automatic rebalancing on node join, CRDT tombstone TTL, an ESM build,
  and a facade to compact the current 5-object boilerplate.

## Ownership & next step

If accepted, this proposal turns into a tracking issue in this repo and
a matching set of GitHub issues filed against the `distributed-core`
repo. **Phase 1** ships independently of any upstream changes — it
re-implements today's behaviour on `distributed-core` primitives with
no semantic change. **Phases 2–4** unlock new behaviour and depend on
selected upstream requests landing.

Read [`01-current-state.md`](01-current-state.md) next.
