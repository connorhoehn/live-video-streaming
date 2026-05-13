# consumer-group — Hello-world for T6 ConsumerGroup

A 3-worker consumer-group lifecycle scenario using `InMemoryConsumerGroup`
(v0.12.0+). Single process, single Node binary — the example shows the
canonical wire-up `ConsumerGroup ← Assignor + OffsetStore + Metrics`.

## How to run

```bash
cd examples/consumer-group
npm install
npx ts-node src/index.ts
```

Press `Ctrl-C` to gracefully leave the group.

## What it demonstrates

| Primitive | Where in `src/index.ts` |
|---|---|
| `InMemoryConsumerGroup` + `RangeAssignor` | top-level `group` construction |
| `JoinResult.partitions` + `JoinResult.committedOffsets` | `Worker.start()` — cursors seeded from prior commits |
| `'rebalance'` event | `Worker.start()` — re-binds owned partitions on every rebalance |
| `ConsumerGroup.heartbeat()` + session-timeout eviction | `Worker.start()` heartbeat loop |
| `FencedOffsetStore.commitFenced(...)` + `StaleGenerationError` | `Worker.processOnce()` — fences stale workers from overwriting offsets |
| `MeteredOffsetStore` | `offsetStore` construction — `dc_consumer_group_committed_offset` updates live |
| `ConsumerGroupMetrics` + `formatPrometheus` | `main()` metrics ticker prints `dc_consumer_group_*` every 5s |
| Graceful shutdown via `ConsumerGroup.leave()` | `shutdown()` SIGINT/SIGTERM handler |

## What you'll see in the output

```
[2026-04-30T...] worker-1: joined gen=2 owns=[p0,p1]
[2026-04-30T...] worker-2: joined gen=4 owns=[p2,p3]
[2026-04-30T...] worker-3: joined gen=6 owns=[p3]
[2026-04-30T...] worker-1: rebalanced gen=6 owns=[p0]
[2026-04-30T...] worker-2: rebalanced gen=6 owns=[p1,p2]
[2026-04-30T...] worker-1: processing p0@0
[2026-04-30T...] worker-2: processing p1@0
...
--- dc_consumer_group_* ---
dc_consumer_group_members{groupId="orders",node_id="example-node"} 3
dc_consumer_group_rebalance_count_total{groupId="orders",node_id="example-node"} 6
dc_consumer_group_committed_offset{groupId="orders",node_id="example-node",partitionId="p0"} 5
...
```

The generation token bumps with every join — `gen=2 → 4 → 6` as workers
join in sequence. RangeAssignor hands contiguous partitions; on each
rebalance every worker's `owned` list is recomputed.

## What the example does NOT show

- **Multi-node Raft replication** — `InMemoryConsumerGroup` is single-process.
  When `RaftConsumerGroup` ships (hub#84), an example for that will live
  alongside this one.
- **Real queue / message storage** — fake messages are synthesized as
  `partitionId@offset` strings. A real consumer would read from a
  `BatchedQueue<T,L>` or similar.
- **`dc_consumer_group_lag`** — caller-driven (the library can't compute
  lag without a queue-side `endOfLog` accessor). See
  `docs/patterns/job-queue.md` §"Optional: T6 ConsumerGroup" for the recipe.

## See also

- Pattern doc: `docs/patterns/job-queue.md` §"Optional: T6 ConsumerGroup"
- T6 audit: `docs/audits/2026-04-30-t6-post-ship-review.md`
- v0.12.0 release notes: `CHANGELOG.md`
