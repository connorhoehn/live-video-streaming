# kv-database — Distributed Key-Value Store

This example builds a distributed key-value database on top of `RangeCoordinator`
and `RangeHandler`. Keys are hashed to a range partition; the owning node stores
values in a local `StateStore`. A thin `KVClient` discovers range ownership
across the cluster and routes SET/GET/DELETE operations to the correct node.
When a node leaves, surviving nodes continue serving their ranges.

## How to run

```bash
cd examples/kv-database
npm install
npm test                      # run unit tests
npx ts-node src/index.ts      # run the example
```

## What it demonstrates

| Primitive | Usage |
|---|---|
| `createClusterNode` | Bootstraps a 3-node cluster with in-memory coordinator and transport |
| `RangeCoordinator` | Manages range ownership, lease heartbeats, and message delivery |
| `RangeHandler` (via `KVHandler`) | Implements `onJoin`, `onLeave`, `onMessage`, and `onTopologyChange` callbacks |
| `StateStore` | Per-range persistence for key-value data |
| `KVClient` | Client-side consistent-hash routing across owned ranges |
| Range rebalancing | Demonstrates behaviour when a node is stopped and ranges become unavailable |
