# queue-worker — Distributed Task Queue

This example implements a distributed task queue where each range partition acts
as an independent queue. A `TaskProducer` hashes task IDs to discover the owning
range and enqueues work; workers dequeue and acknowledge tasks from their
assigned partitions. The entire cluster runs in-process with an in-memory
coordinator and transport.

## How to run

```bash
cd examples/queue-worker
npm install
npm test                      # run unit tests
npx ts-node src/index.ts      # run the example
```

## What it demonstrates

| Primitive | Usage |
|---|---|
| `createClusterNode` | Bootstraps a 3-worker cluster with in-memory coordinator and transport |
| `RangeCoordinator` | Assigns range partitions to workers and delivers messages |
| `RangeHandler` (via `QueueHandler`) | Handles `ENQUEUE`, `DEQUEUE`, and `ACK` message types per partition |
| `TaskProducer` | Client-side hash-based routing to discover the owning range for a task |
| Task lifecycle | Tracks tasks through `pending`, `processing`, and `completed` states |
