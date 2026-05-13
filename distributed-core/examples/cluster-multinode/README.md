# cluster-multinode — Two-process cluster over TCP

A worked example of `createNode()` forming a real two-process cluster over a
network transport (TCP by default; WebSocket also supported). Unlike the
in-memory examples, both processes can run in separate terminals — or on
separate machines if you swap `127.0.0.1` for a routable address.

This example demonstrates three things:

1. **Seed-driven cluster formation** — node A starts with no seeds and acts as
   the seed; node B starts with `CLUSTER_SEEDS=127.0.0.1:9101` and discovers
   node A through the gossip protocol.
2. **Stable identity across restarts** — each node's id is loaded from a file
   via `loadOrCreateNodeId()`. Restarting a process with the same `NODE_ID`
   file keeps the same id, so peers recognise the rejoining node.
3. **Graceful leave** — `Ctrl+C` calls `node.stop()` which marks the local
   node as `LEAVING`, broadcasts that state, and shuts down. See the section
   on graceful leave in `docs/ARCHITECTURE.md` for what the surviving node
   actually observes.

## How to run

In two terminals, from the repo root:

```bash
# Terminal 1 — node A (seed)
./examples/cluster-multinode/start-node-a.sh

# Terminal 2 — node B (joins via node A)
./examples/cluster-multinode/start-node-b.sh
```

Within ~1–2 seconds you should see both terminals print `member:joined`
events with each other's node ids and a periodic `membership[2]: …`
snapshot showing both members `ALIVE`.

You can also run `run.ts` directly with explicit env vars:

```bash
NODE_ID=./.node-a-id CLUSTER_PORT=9101 \
  npx ts-node examples/cluster-multinode/run.ts

NODE_ID=./.node-b-id CLUSTER_PORT=9102 CLUSTER_SEEDS=127.0.0.1:9101 \
  npx ts-node examples/cluster-multinode/run.ts
```

## Demonstrating identity persistence

1. Start both nodes as above.
2. Wait for the `member:joined` log lines on both sides.
3. In terminal 2, hit `Ctrl+C` to stop node B.
4. Terminal 1 will eventually mark node B `SUSPECT` then `DEAD` (see the
   graceful-leave section in `docs/ARCHITECTURE.md` for the timing).
5. Run `start-node-b.sh` again. The `NODE_ID` file is unchanged, so node B
   reappears in node A's membership table under the **same** node id.

If you instead want a fresh identity, delete the `NODE_ID` file before
restarting:

```bash
rm examples/cluster-multinode/.node-b-id
./examples/cluster-multinode/start-node-b.sh
```

## Environment variables

| Variable            | Default                                  | Meaning |
|---------------------|------------------------------------------|---------|
| `NODE_ID`           | `./.node-id-<pid>`                       | Path to the file that persists this node's id across restarts. Read by `loadOrCreateNodeId()`. |
| `CLUSTER_PORT`      | `9101`                                   | TCP/WebSocket port to bind. |
| `CLUSTER_TRANSPORT` | `tcp`                                    | `tcp` or `websocket`. |
| `CLUSTER_SEEDS`     | `''` (empty — node acts as initial seed) | Comma-separated `host:port` list. Node A leaves this empty; node B sets it to node A's address. |
| `CLUSTER_ID`        | `multinode-demo`                         | Logical cluster name. Both nodes must agree. |

## Files

| File                | Purpose |
|---------------------|---------|
| `run.ts`            | The actual entry script. Reads env, creates one node, wires logging, handles SIGINT/SIGTERM. |
| `start-node-a.sh`   | Wrapper: launches the first node with seed-friendly defaults. |
| `start-node-b.sh`   | Wrapper: launches the second node and points it at node A. |
| `.node-a-id` / `.node-b-id` | Auto-created at first launch; do not commit. |
