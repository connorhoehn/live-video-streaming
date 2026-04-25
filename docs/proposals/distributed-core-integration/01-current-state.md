# 1. Current Coordination Surface

This chapter is a map of every place this project coordinates
cross-pod state today. The goal is to make the integration plan in
chapter 3 concrete — each primitive replacement in
`distributed-core` lands at a specific file:line.

All state is stored in a single shared Redis, accessed through a
thin wrapper at `src/services/redis-mesh-state.js`
(`RedisMeshState` class, single `createClient()` instance
injected via `app.js` as part of the `deps` object).

## 1.1 Channel ownership (TTL claim)

File: `src/services/channelOwnership.js`

| Line | Operation | Redis key | Shape |
|---|---|---|---|
| 31–32 | key template | `channel:owner:<arn>` | STRING = `nodeId`, TTL = `ttlSec` (30s default) |
| 38–48 | `claim(arn)` | SET + EX, auto-refresh timer | claim for this pod |
| 51–68 | `refresh(arn)` | EXPIRE at `ttl/2` interval | keep alive while producer is live |
| 71–86 | `release(arn)` | DEL only if still owned by self | producer close / pod shutdown |
| 92–107 | `resolve(arn)` | GET + TTL | 307-redirect routing in WHIP/WHEP |

**What it does.** WHIP POST claims the ARN for the pod that accepted
it. Any subsequent WHIP DELETE or WHEP POST on a different pod does a
`resolve()` and 307s to the owner. If the owner dies, the key expires
after 30s and the next WHIP attempt wins.

**Weak spots.**
- Failure to recover is 30-second best case; longer in practice because
  the second pod only tries when it receives traffic.
- No fencing — if network blips cause two pods to briefly both think
  they own an ARN, both will accept WHIP writes.
- Refresh is driven by a pod-local `setInterval`. A stuck event loop
  (which is exactly what happened during the recent ffmpeg zombie
  incident) silently lets the lease expire.

## 1.2 Node registry (heartbeat membership)

File: `src/services/redis-mesh-state.js`

| Line | Operation | Redis key | Shape |
|---|---|---|---|
| 279–293 | `updateNodeStatus(nodeData)` | `node:<nodeId>` | HASH: id, host, port, status, lastSeen ISO, rooms, participants |
| 296–328 | `getActiveNodes()` | scan `node:*` | filter `lastSeen < 30s` |
| 333–360 | `clearNodeState()` | DEL outbound pipes | startup cleanup |

File: `src/app.js` line 577–584 — every 5 seconds a pod overwrites its
own entry with live stats.

**What it does.** Pods advertise themselves to Redis at 5s cadence.
Readers filter by `lastSeen < 30s` to decide who is "alive." Dashboard
node cards, `/api/endpoints`, `/api/proxy/:nodeId/*`, and admin cleanup
all lean on this one list.

**Weak spots.**
- 30-second detection window is slow. A pod can be unreachable for 25s
  and still appear "alive" in the UI.
- There is no active probe — a pod that silently deadlocks but keeps
  its heartbeat alive (JS event loop heartbeat, not SFU health) will be
  treated as alive forever.
- "Lastseen ISO vs number" has already bitten us in
  `cleanup.js` — we had to normalize both forms.

## 1.3 Mesh / pipe producer registry

File: `src/services/redis-mesh-state.js`

| Line | Operation | Redis key | Shape |
|---|---|---|---|
| 59–76  | `storePipeTransport` | `pipe:<src>:<dst>` | HASH: transportId, ip, port, srtpParameters |
| 135–158 | `storePipeProducer` | `producer:<origId>:<target>` | HASH: pipeProducerId, sourceNode, targetNode, kind, roomId, participantId |
| 409–433 | `cleanupStaleNodePipes(nodeId)` | DEL inbound+outbound | on dead-pod detection |
| 459–489 | `getPipeProducersBySource(nodeId)` | scan `producer:*` | drives `/api/mesh/pipe/producers` |

File: `src/mesh/MeshPipeManager.js`
- 215–296 `fanOutProducer()` — POSTs `/api/mesh/pipe/produce` to peers.
- 315–323 `handleRemoteProduce()` — local piped producer bookkeeping.
- 109 lower-id side initiates handshake (deterministic deadlock avoidance).

**What it does.** When a producer appears on pod A, pod A registers
pipe transports to every other alive pod and fans the producer out so
the mesh stays eventually complete.

**Weak spots.**
- Pipe keys outlive the nodes they describe if cleanup is missed.
- The "lower-id initiates" rule is handwritten and deadlock avoidance
  re-derived from scratch. It is correct today but carries no
  invariants for future topologies (e.g. region-aware routing).
- No backpressure or placement — every producer goes to every peer,
  which is fine at N=3 but will not scale to N=30.

## 1.4 Recording ownership (pod-local MP4s)

File: `src/recording/RecordingManager.js` line 377–393, 421–433
- Recording records are pushed to `recordings:<arn>` LIST, each JSON
  object stamped with `nodeId: process.env.NODE_ID`.

File: `src/handlers/api/index.js` line 55–75, 90–109
- `findRecordingOwner()` scans the ARN's list, matches by segment URL,
  returns `{ nodeId, recordingId }`.
- GET `/api/recordings/*` fallthrough 307s to the owner pod when the
  file isn't on the local disk.

**What it does.** Recordings live on pod-local `/tmp/recordings`
emptyDir volumes (see `k8s/sfu.yaml`). The `nodeId` stamp plus the
307 redirect is the whole mechanism for making recordings reachable
from any pod.

**Weak spots.**
- If the stamped pod is dead, the UI sees a 307 to a dead pod and
  fails. There is no fallback discovery.
- The stamp is frozen at write time — if ownership should transfer
  (e.g. drain before restart), the list does not update.

## 1.5 Cleanup (manual)

File: `src/api/admin/cleanup.js`
- 25–55 `pruneStaleNodes()` — walks `node:*`, drops entries whose
  `lastSeen` is older than `staleAfterSec` (default 30s), then calls
  `cleanupStaleNodePipes()`.
- 57–111 `pruneOrphanRecordings()` — walks `recordings:*`, drops
  entries whose file doesn't exist locally *and* whose `nodeId` is
  the current pod.
- 118–162 HTTP endpoints (dry-run, nodes, recordings, all).

**What it does.** The dashboard's "Prune now" button calls these.
Today this is the only mechanism that removes stale state.

**Weak spots.**
- Manual. Operators must remember to run it.
- Only the *pod that receives the admin request* can garbage-collect
  its own orphan recordings, so recordings stamped by a dead pod never
  get cleaned up until another pod with the same `NODE_ID` comes up.

## 1.6 Channel metadata & stream keys

File: `src/services/channelStore.js`
- 84 `channel:<arn>` HASH — arn, name, streamKey, createdAt, ingestEndpoint, playbackUrl, webhookUrl, recordingConfiguration, thumbnailConfig.
- 85 `streamkey:<streamKey>` STRING → arn (reverse lookup).
- 137–143, 146–160 — delete & rotate maintain both keys atomically.

**What it does.** Channel persistence. This is actual durable data,
not coordination state. It should remain in Redis post-migration.

## 1.7 Pod discovery (admin UI ↔ pods)

File: `src/api/endpoints.js` line 14–63 — builds the node list for the
browser from `getActiveNodes()`.

File: `src/api/proxy.js` line 11–50 — `/api/proxy/:nodeId/*` routes
browser requests to the right pod by hostname+port lookup.

File: `src/core/WebServer.js` line 352–407 — weighted-least-connections
SFU selection for client-side routing.

**What it does.** Any dashboard feature that must reach a specific
pod (health, mesh-tab JSON, per-pod actions) uses this path.

## 1.8 What does *not* exist today

No distributed locks, no leader election, no consensus. The closest
thing is `MeshPipeManager.inflight` (in-memory per-pod dedup of pipe
handshake attempts) plus the "lower-id-initiates" rule. Anything that
"should only run on one pod at a time" (metrics aggregation, thumbnail
cleanup, backfill) either runs N times or doesn't exist at all. This
gap is load-bearing for chapter 3.

## 1.9 Dependencies

`package.json` line 30: `"redis": "^5.6.0"`. That is the only
distributed-state dependency in the project. No `redlock`, no `bull`,
no `nats`.

---

Next: [gap analysis](02-gap-analysis.md).
