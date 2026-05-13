# chat — Distributed Chat Room System

This example implements a full chat room system extracted from the core library.
It demonstrates the `ApplicationModule` contract for third-party module authors:
lifecycle hooks, resource type registration, CRUD with rollback-on-failure, and
observability. A `ChatTopologyManager` tracks room distribution, capacity, and
scaling recommendations across the cluster, while a `ChatRoomCoordinator`
manages room creation, message routing, user presence, and subscriptions.

## How to run

```bash
cd examples/chat
npm install
npm test                      # run unit tests
```

## What it demonstrates

| Primitive | Usage |
|---|---|
| `ApplicationModule` (via `ChatApplicationModule`) | Full lifecycle: `onInitialize`, `onStart`, `onStop`, `onConfigurationUpdate` |
| `ResourceTopologyManager` | Generic topology queries enhanced with chat-specific room distribution |
| `ResourceRegistry` | Cluster-wide resource tracking with create/remove and event listeners |
| `ClusterManager` | Member lifecycle events (`member-joined`, `member-left`, `member-updated`) |
| `Router` | Registers chat message handlers (`chat.join`, `chat.message`, `chat.history`, etc.) |
| `StateAggregator` / `MetricsTracker` | Cluster state aggregation and metric collection for scaling decisions |
| Room sharding and HA | Per-room sharding strategy, replication factor, and geographic constraints |
