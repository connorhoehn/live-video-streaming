# api-server — Distributed HTTP API Server

This example demonstrates an HTTP-like API server that registers typed message
handlers on a multi-node cluster. Each node handles health checks, membership
queries, data storage, and cluster info via a `Node` + `Router` + `StateStore`
stack. Responses are written to a shared in-memory map so the demo is
self-contained and runs in a single process.

## How to run

```bash
cd examples/api-server
npm install
npm test                      # run unit tests
npx ts-node src/index.ts      # run the example
```

## What it demonstrates

| Primitive | Usage |
|---|---|
| `Node` | Creates a 3-node cluster with roles, zones, and seed-node discovery |
| `Router` / `registerHandler` | Maps HTTP-like message types (`GET:/health`, `POST:/data`, etc.) to handlers |
| `StateStore` | Per-node key-value persistence for the `POST:/data` and `GET:/data` routes |
| `getClusterHealth` | Returns live cluster health (alive, suspect, dead node counts) |
| `getMembership` | Lists current cluster members and their statuses |
| `getClusterTopology` | Exposes zone and region topology for the `/info` endpoint |
