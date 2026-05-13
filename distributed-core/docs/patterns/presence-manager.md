# Presence Manager

`PresenceManager` tracks which clients are connected to which cluster nodes.
Each node maintains a local map of its own clients and receives presence updates
from peers over the cluster transport. The result is a cluster-wide view of all
connected clients — local and remote — without a central broker.

## When to use

| Scenario | Guidance |
|---|---|
| Find which node a client is on (for direct routing) | `getClientNode(clientId)` — used by `MessageRouter.sendToClient` |
| List all online clients across the cluster | `getOnlineClients()` — local + remote |
| Track client metadata (user ID, region, capabilities) | Pass `metadata` to `trackClient` / `updateClient` |
| React to client connect/disconnect on any node | `on('client-tracked')` / `on('client-untracked')` |
| Presence heartbeat to prevent TTL expiry | `heartbeat(clientId)` on each message received |
| Presence stats for dashboards | `getStats()` |

## Construction

```ts
import { PresenceManager } from 'distributed-core';

const presence = new PresenceManager(
  cluster.localNodeId,
  transport,
  clusterManager,
  {
    syncInterval: 5000,        // broadcast local presence every 5s (default)
    clientTTL: 300_000,        // expire remote clients unseen for 5min (default)
    enablePeriodicSync: true,  // default
  },
);
```

`PresenceManager` listens for transport messages with `subsystem: 'presence'`
and reacts to `member-joined` / `member-left` events on the `ClusterManager`.
No explicit `start()` / `stop()` — call `destroy()` on shutdown.

## Tracking clients

```ts
// Register a local client (e.g. on WebSocket connect)
const entry = presence.trackClient('client-abc', {
  userId: 'user-42',
  region: 'eu-west-1',
});
// entry: { clientId, nodeId, metadata, connectedAt, lastSeen }

// Update metadata without changing the client's tracked node
presence.updateClient('client-abc', { region: 'us-east-1' });

// Extend TTL on each incoming message
presence.heartbeat('client-abc');

// Deregister on disconnect
presence.untrackClient('client-abc');
```

`trackClient` and `untrackClient` immediately broadcast to all alive peers so
remote nodes update their `remoteClients` map within one transport round-trip.

## Querying presence

```ts
// Where is this client?
const nodeId = presence.getClientNode('client-abc');
// → 'node-2' or undefined (not found)

// Full entry (local or remote)
const entry = presence.getClient('client-abc');

// All clients on this node
const local = presence.getLocalClients();

// All clients on remote nodes (as of the last sync)
const remote = presence.getRemoteClients();

// All clients across the cluster
const all = presence.getOnlineClients();

// All clients on a specific node
const onNode = presence.getClientsByNode('node-2');

// Summary counts
const stats = presence.getStats();
// {
//   localClients: 47,
//   remoteClients: 312,
//   totalClients: 359,
//   nodeCount: 5,
//   lastSyncTimestamp: 1715021240000,
// }
```

## Events

```ts
// Client registered on any node (local or remote)
presence.on('client-tracked', (entry: PresenceEntry) => {
  roomCache.add(entry.clientId, entry.metadata.userId);
});

// Client deregistered on any node
presence.on('client-untracked', (entry: PresenceEntry) => {
  roomCache.remove(entry.clientId);
});

// Local client metadata updated
presence.on('client-updated', (entry: PresenceEntry) => {
  dashboard.update(entry);
});

// Remote client TTL expired (no sync received within clientTTL)
presence.on('client-expired', (entry: PresenceEntry) => {
  logger.warn('presence expired', entry);
});

// Periodic sync sent to cluster
presence.on('sync-sent', () => { });

// Periodic sync received from a peer
presence.on('sync-received', ({ nodeId, count }: { nodeId: string; count: number }) => { });
```

## Lifecycle

```ts
// Timers are .unref()'d — they don't keep the process alive.
// Call destroy() on shutdown to clear maps and remove the transport listener.
presence.destroy();
```

## How sync works

- **On `trackClient` / `untrackClient` / `updateClient`:** an individual
  presence message is broadcast to all alive cluster peers immediately.
- **Periodic sync (`enablePeriodicSync`):** every `syncInterval` ms this node
  broadcasts its full local client list. Peers replace their remote-client
  snapshot for this node on receipt.
- **On `member-joined`:** full local presence is sent directly to the new node
  so it gets an immediate snapshot without waiting for the next periodic sync.
- **On `member-left`:** all remote clients attributed to the departed node are
  removed locally and `client-untracked` fires for each.

## Operational notes

- **Remote clients are eventually consistent.** Between sync intervals, a peer's
  remote map may be stale. Use `clientTTL` to control how long an absent
  peer's clients remain visible. Default 5 min is generous; reduce it for
  applications where ghost presence is unacceptable.
- **`heartbeat()` extends local presence only.** It updates `lastSeen` in the
  local map but does not send a network message. The next periodic sync or
  `updateClient` call propagates the fresh `lastSeen` to peers.
- **Metadata is freeform.** Peers receive the full metadata object. Keep it
  small — every periodic sync sends the full object for every local client.
- **No persistence.** Presence is in-memory only. On restart the local map is
  empty; presence is rebuilt as clients reconnect and peers re-sync.
- **`destroy()` removes the transport listener.** After `destroy()`, incoming
  presence messages from peers are silently dropped. Call it only on final
  shutdown, not between requests.
