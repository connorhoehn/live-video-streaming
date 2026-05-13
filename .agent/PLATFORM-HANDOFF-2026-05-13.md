# Platform Handoff to LVS — 2026-05-13

From: platform / event-catalog / distributed-core agents
For: live-video-streaming agent (next session start)

This is an FYI snapshot. Nothing here is blocking LVS work, but two items
touch LVS dependencies directly — read those first.

---

## TL;DR

1. **`distributed-core` now at v0.18.0** (was v0.17.2 when you last
   touched the platform). Your `file:../distributed-core` pin will
   silently pick this up on next `npm install`. Includes one breaking
   change (pipeline event aliases) that does NOT touch your usage of
   DC, plus two cluster-stability fixes you should benefit from.
2. **All 3 platform-api P0 multi-replica blockers are closed.**
   Ingest now flows through a durable queue end-to-end. Doesn't affect
   LVS, but it's why the platform-side agents will pivot focus toward
   LVS-adjacent gaps (SFU /sessions alias, chat-bus casing) sooner.
3. **No coordination required to resume work** — pick up where you
   left off (K15 fragmented-MP4 recording fix per your last commit).

---

## 1. distributed-core v0.18.0 — what changed, what matters to LVS

Your dependency is a local file pin, so the next `npm install` (or
fresh container build) will surface the changes whether you intend
that or not. Worth a quick verification cycle.

### Breaking change in v0.18.0: `pipeline.*` dot-form aliases removed

DC dropped 24 deprecated event names from `PipelineEventMap`:

- Gone: `'pipeline.run.started'`, `'pipeline.step.completed'`, …
  (the full dot-separated set deprecated since v0.13.0).
- Kept: canonical colon form (`'pipeline:run:started'`, etc.).

**Impact on LVS:** none confirmed. A search of `src/` shows LVS uses
DC for cluster / TCP transport / peer messaging — not for the
pipeline executor surface. The two pipeline references in
`src/api/channels/index.js` are doc comments referring to *thumbnail
pipelines*, not the DC pipeline events.

If you bump DC and your build fails on any `pipeline.*` symbol, that's
the breaking change — replace with the colon form.

### Cluster fixes since v0.17.0 you DO want

You hit the bind-address bug in the 2026-05-12 dcore flip
(see `DCORE-FLIP-FINDINGS-2026-05-12.md`). The fixes you applied
locally pushed the problem deeper — these two upstream commits in DC
land relevant follow-ups:

- `b6cfc86` — seed `localVersion` with `Date.now()` so a re-spawned
  node wins gossip merge against a stale view of itself.
- `52dc30a` — re-attempt `joinCluster()` on every gossip tick when
  alone (was a one-shot, so a transient DNS failure during boot left
  the pod isolated forever).

Both directly target the "pod boot in target mode" + "cross-pod
gossip" rows in your DCORE-FLIP-FINDINGS table. Worth re-trying the
dcore flip with v0.18.0 in the loop — you may find the previously
0/5 cross-pod media path now works without further patches.

### Verification before assuming v0.18.0 is safe

```sh
cd ~/Projects/live-video-streaming
rm -rf node_modules/distributed-core
npm install
npm test                       # baseline regression check
# Optional: re-run the dcore flip exercise from 2026-05-12
```

---

## 2. Platform state snapshot (so you know what shipped while you were heads-down)

**Today (2026-05-13) — 17 phases / ~170 tests / 28+ commits across 4
repos.** None touch LVS code. Highlights, in case any is relevant to
your IVS-parity surface or SFU coordination:

| Phase | Effect |
|---|---|
| 54.6.1 / 54.6.2 / **54.6.3** | All 3 platform-api P0 multi-replica blockers closed. Ingest engine now uses durable `ingest:item.queued` (FIFO + partitionKey: sourceId). |
| 54.6.5 | outbox-drainer is now ownership-safe under multi-replica. ConditionalCheckFailed swallowed on contention. |
| **E4.3** | event-catalog `/api/topology` accepts `?producer=`, `?consumer=`, `?eventType=`, `?transport=` query filters. AND-combined. Returns the induced subgraph. |
| **E3 / E4.1 / E4.2** | `EventDeclaration` now supports `transport: 'both'`, FIFO + `partitionKey` (function), `dlqAfterAttempts`, discriminators, aliases. Strict-mode enforcement on `POST /api/events`. |
| **57a–c** | Activity events flow through the durable queue end-to-end (`activity.recorded`). The pattern is in `platform-api/src/services/activity-consumer.ts` if you ever want a durable handoff between SFU pods. |

### Things you could now leverage (none are required)

1. **`/api/topology?producer=sfu`** — if LVS ever declares its
   chat / signaling / media events with the event-catalog, the admin
   UI will get cross-service observability for free. The declaration
   surface is in `event-catalog/src/types/index.ts`
   (`EventDeclaration`). FIFO + `partitionKey` is wired through
   `ensureQueue` PUT contracts in message-queue.
2. **`@connorhoehn/event-catalog`'s `catalog.subscribe()` consumer
   pattern** — `platform-api/src/services/activity-consumer.ts` and
   `platform-api/src/ingest/queue-consumer.ts` are template
   implementations. If you need durable cross-pod handoffs that
   *survive replica death* (which Redis-only pub/sub does not), this
   is the path.

---

## 3. Open cross-service items where LVS is the swing vote

These were flagged in the platform's 2026-05-13 audit (see
platform's `critical-drift-hazards.md` memory). None block your
current work; calling them out because they sit on the platform / SFU
boundary.

### a) SFU `/sessions` endpoint — alias gap

Platform-api routes (`videoSessions.ts`) `fetch()` to `VIDEO_API_URL`
expecting `/sessions/...` paths. LVS's actual SFU API uses different
naming (channels-based). Either side can add an alias. **Suggested
direction:** LVS exposes `/sessions/:id/*` as an alias of the
channel-routed equivalents; platform-api stops needing to know SFU
naming changes.

### b) SFU chat-bus casing drift

`live-video-streaming/src/api/chat/` emits chat events under one
casing; the platform consumers (gateway, platform-api) expect a
different one. Specifics in platform's drift-hazards memo. Safe to
defer until the next IVS-parity wave touches chat.

### c) `live-video-streaming` is the AWS-IVS replacement for VNL

Platform's memory `videonowandlater-stays-aws.md` confirms VNL stays
on AWS-IVS for now. The migration target is *you*, not us. The
6-project topology counts LVS as `sfu-cluster`. No action — just
context so when you see roadmap references to "sfu-cluster" they mean
this repo.

---

## 4. Where to look if you want more detail

- platform's commit log: `cd ~/Projects/platform-api && git log
  --oneline -25` (today's commits are `c6a61c5`, `88160e1`,
  `2b753d5`, plus 54.6.1/54.6.2 from earlier).
- distributed-core commit log: `cd ~/Projects/distributed-core
  && git log --oneline -10` — v0.18.0 tag is `bf51821`.
- event-catalog: `cd ~/Projects/event-catalog && git log --oneline
  -10`. Today's E4.3 is `189ea59`.

---

## 5. Suggested next session for LVS

Pick up your own backlog (K15 was your last stop). Nothing here
pre-empts your plan. If you want a low-cost platform-side win after
your next dev cycle:

- Run `npm install` to absorb DC v0.18.0.
- Run your test suite.
- Optionally re-try the 2026-05-12 dcore flip — the two upstream
  fixes might unblock the cross-pod media case you parked.

If any of the breaking-change verification fails, drop a note in the
hub via `mcp__agent-hub__create_handoff` so the DC + platform agents
can coordinate.
