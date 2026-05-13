# Anti-entropy with MerkleSyncer — transport wiring guide

`MerkleSyncer` is transport-agnostic. It compares Merkle trees between replicas
and repairs divergence, but it never touches a socket itself. Two equivalent
ways to supply the transport:

- **`MerkleTransport<K, V>` interface** (preferred for production). The library
  ships `HttpMerkleTransport` (client) + `HttpMerkleServer` (server adapter) as
  a reference HTTP/JSON wiring. Other transports (gRPC, in-cluster IPC) are a
  matter of implementing the same two-method interface.
- **`fetchSubtree` / `fetchValues` callbacks** (preferred for in-process tests).
  Same shapes as the interface, passed as constructor options.

```ts
interface MerkleTransport<K, V> {
  fetchSubtree(replica: NodeId, range: KeyRange<K>): Promise<MerkleSubtree<K>>;
  fetchValues(replica: NodeId, keys: readonly K[]): Promise<readonly KVEntry<K, V>[]>;
}
```

Pass exactly one form — passing both is rejected at construct.

This document shows the recommended pattern for wiring this to an HTTP
transport — the approach that scales from single-process tests to multi-node production.

---

## Why callbacks, not a built-in transport

Each deployment has different needs:

- **Tests / single process**: callbacks reach into the target replica's in-memory
  `KVStore` directly — zero network latency, fully deterministic.
- **Same cluster, TCP**: callbacks call a sidecar endpoint on the target node.
- **Cross-DC**: callbacks call a remote endpoint through a TLS-authenticated proxy.

Fixing the transport inside the library would force all of these to accept the same
wire format and auth model. The callback shape lets each deployment bring exactly
the transport it needs.

---

## Reference HTTP wiring — `HttpMerkleTransport` + `HttpMerkleServer`

The shipped reference impl handles the body of the snippets below. Drop it in
when your deployment runs over HTTP/JSON:

```ts
import {
  MerkleSyncer,
  HttpMerkleTransport,
  HttpMerkleServer,
} from 'distributed-core';
import { createServer } from 'http';

// === server side ===
const server = new HttpMerkleServer<string, MyValue>({
  localStore,
  compare: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
});
createServer(server.requestListener()).listen(4000);
// or wire `server.handleSubtree(range)` / `server.handleValues(keys)`
// into your existing HTTP framework directly.

// === client side ===
const syncer = new MerkleSyncer<string, MyValue>({
  partition,
  localNodeId: 'node-a',
  localStore,
  resolve: lwwResolver,
  intervalMs: 30_000,
  compare: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  transport: new HttpMerkleTransport({
    peerEndpoints: { 'node-b': 'http://node-b.internal:4000' },
    timeoutMs: 5_000,
    headers: { Authorization: `Bearer ${SHARED_SECRET}` },
  }),
});
await syncer.start();
```

`HttpMerkleTransport` accepts a `fetchImpl` override (for tests / instrumentation),
custom `subtreePath` / `valuesPath`, and a `timeoutMs`. Failures surface as
`MerkleTransportError` (with HTTP status) or `MerkleTransportTimeoutError`.

`HttpMerkleServer` enforces a default 1 MiB request body cap (`maxBodyBytes`)
and rejects non-POST methods + unknown paths with `405` / `404`.

---

## Hand-rolling the HTTP wiring (any framework)

If you don't want the shipped HTTP transport — for example, you're already
running Express/Fastify and prefer to mount the routes yourself — wire the two
callbacks directly:

### Server side — expose two endpoints per node

Add two routes to your existing HTTP server (or a dedicated internal sidecar):

```ts
import express from 'express';
import { MerkleTree } from 'distributed-core/cluster/antientropy/MerkleTree';

const app = express();
app.use(express.json());

// POST /antientropy/subtree
// Body: { range: KeyRange<K> }
// Response: MerkleSubtree<K>
app.post('/antientropy/subtree', async (req, res) => {
  const { range } = req.body as { range: KeyRange<string> };
  try {
    const tree = await MerkleTree.build({
      store: localKVStore,
      range,
      leafSize: 256,
      maxDepth: 16,
      compare: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
    });
    res.json(tree);
  } catch (err) {
    res.status(500).json({ error: String(err) });
  }
});

// POST /antientropy/values
// Body: { keys: K[] }
// Response: KVEntry<K, V>[]
app.post('/antientropy/values', async (req, res) => {
  const { keys } = req.body as { keys: string[] };
  const entries: { key: string; value: unknown }[] = [];
  for (const key of keys) {
    const value = await localKVStore.get(key);
    if (value !== undefined) entries.push({ key, value });
  }
  res.json(entries);
});
```

### Client side — implement the callbacks with `fetch`

```ts
import { MerkleSyncer } from 'distributed-core/cluster/antientropy/MerkleSyncer';

const nodeAddresses: Record<NodeId, string> = {
  'node-a': 'http://node-a.internal:4000',
  'node-b': 'http://node-b.internal:4000',
};

const syncer = new MerkleSyncer<string, MyValue>({
  partition,
  localNodeId: 'node-a',
  localStore,
  compare: (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  resolve: lwwResolver,
  intervalMs: 30_000,

  fetchSubtree: async (replica, range) => {
    const base = nodeAddresses[replica];
    const res = await fetch(`${base}/antientropy/subtree`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ range }),
    });
    if (!res.ok) throw new Error(`fetchSubtree ${replica}: HTTP ${res.status}`);
    return res.json();
  },

  fetchValues: async (replica, keys) => {
    const base = nodeAddresses[replica];
    const res = await fetch(`${base}/antientropy/values`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keys }),
    });
    if (!res.ok) throw new Error(`fetchValues ${replica}: HTTP ${res.status}`);
    return res.json();
  },
});

await syncer.start();
```

---

## In-process wiring (tests / single-process clusters)

For single-process tests, skip HTTP entirely and call the peer's store directly:

```ts
const syncers = new Map<NodeId, MerkleSyncer<string, MyValue>>();
const stores  = new Map<NodeId, KVStore<string, MyValue>>();

for (const nodeId of ['node-a', 'node-b', 'node-c']) {
  stores.set(nodeId, new MemoryKVStore({ compare: strCmp }));
}

for (const nodeId of ['node-a', 'node-b', 'node-c']) {
  const syncer = new MerkleSyncer<string, MyValue>({
    partition,
    localNodeId: nodeId,
    localStore: stores.get(nodeId)!,
    compare: strCmp,
    resolve: lwwResolver,
    intervalMs: 100,

    fetchSubtree: async (replica, range) =>
      MerkleTree.build({ store: stores.get(replica)!, range, leafSize: 256, maxDepth: 16, compare: strCmp }),

    fetchValues: async (replica, keys) => {
      const entries: KVEntry<string, MyValue>[] = [];
      for (const k of keys) {
        const v = await stores.get(replica)!.get(k);
        if (v !== undefined) entries.push({ key: k, value: v });
      }
      return entries;
    },
  });
  syncers.set(nodeId, syncer);
}
```

---

## Authentication

The anti-entropy endpoints are internal — they expose raw KV data for a partition.
Gate them behind your cluster's mutual-TLS or a shared bearer token:

```ts
app.post('/antientropy/*', (req, res, next) => {
  if (req.headers.authorization !== `Bearer ${INTERNAL_SECRET}`) {
    return res.status(401).end();
  }
  next();
});
```

---

## Contributing other transports

The reference HTTP transport ships in the library; gRPC, NATS, and other
wire formats are open. If you implement `MerkleTransport<K, V>` against a
different transport and there's at least one production consumer using it,
file a task on the distributed-core agent-hub to upstream it.
