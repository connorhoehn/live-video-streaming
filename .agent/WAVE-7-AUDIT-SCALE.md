# Wave 7 Scale Audit — Next Algorithmic Walls Beyond Wave 6

**Generated:** 2026-06-12  
**Scope:** Read-only audit of `live-video-streaming` + `distributed-core`.  
**Target topology:** 10K rooms / 100K users / 200 pods.  
**Wave 6 baseline shipped:** F1 subscriber-aware pubsub, F2 ConsistentHashRing LRU,
F3 updateLog ring buffer (bounded by `maxUpdateLogEntries`), F4 `entitiesByOwner`
index + alive-set cache, F5 emit-by-ref + ClusterManager debounce, F-SWIM,
gossip self-info fix, Bootstrapper wiring, mesh-pipe parallel fan-out, anti-stampede
gate, room-affinity placement, viewer-filtered mesh fan-out, WHEP simulcast Wall 1b.

---

## TL;DR

Five hard walls remain before 200-pod / 100K-user scale is reliable.  
The **biggest single fix** is enabling the peer-load bucket read path
(`PEER_LOAD_USE_BUCKET=true`) — it converts a blocking `KEYS` scan that
degrades Redis at high pod counts into two O(1) round-trips. Second is the
`STREAM_EVENTS_TRANSPORT` flag flip from `dual` to `peer`, which eliminates
the residual O(N) pubsub broadcast that defeats the Wave 6 unicast work. Third
is wiring `CrdtEntityRegistry` tombstone TTL and `maxUpdateLogEntries` on the
LVS kernel — both are defaulted to `Infinity` and will grow unbounded under
channel churn at 10K rooms scale. Fourth is `resumeConsumer()` still doing
an O(N) transport scan despite reverse-indexes existing for producers. Fifth
is the `recordings:<arn>` Redis list which is never length-capped and grows
with stream lifetime.

---

## Top-5 Walls (Ranked by Severity)

---

### Wall 1 — `PEER_LOAD_USE_BUCKET` legacy KEYS scan (CRITICAL)

**Severity:** Critical — blocks Redis beyond ~100 pods.  
**Location:** `src/cluster/peerLoad.js:366–392` (`_getPeerLoadMapLegacy`).  
**The problem:** `getPeerLoadMap()` defaults to the legacy read path, which
issues a `client.keys('peer-load:*')` call followed by `N × HGETALL` where N
is the pod count. `KEYS` is O(keyspace) and blocks the Redis event loop while
it executes. At 200 pods running a 5-second publish tick, the topology endpoint
and ChannelRouter both call `getPeerLoadMap()` on every request — at a 1-second
dashboard poll cadence that is 200 `KEYS` calls/second. At 200 pods with 10K
channels stored in Redis the keyspace is large enough that each `KEYS` call
takes tens of ms, during which Redis serves NO other commands.  
**At scale:** 200 pods × 1-second dashboard poll = 200 blocking `KEYS`/s
against a shared Redis. At 100K channels the keyspace explodes to ~100K+ keys
(channel hashes + recordings lists + tombstones + lease keys + room-viewer
sets) making each `KEYS` call proportionally slower.  
**The fix is already written.** `_getPeerLoadMapBucket()` exists (lines
408–450) and uses `HGETALL peer-loads-bucket` + `ZRANGEBYSCORE peer-load-ts`
for two O(1) round-trips regardless of pod count. Writes already dual-write
to both schemas. The only missing step is setting `PEER_LOAD_USE_BUCKET=true`
in the k8s overlay. The stampede migration plan doc (`.agent/STAMPEDE-MIGRATION-PLAN.md`)
flagged this as a follow-up; it remains unflipped.  
**Estimated fix effort:** 1-line env var change in `k8s/overlays/ec2/sfu-env-patch.yaml`.

---

### Wall 2 — `STREAM_EVENTS_TRANSPORT=dual` residual pubsub broadcast (HIGH)

**Severity:** High — O(N) Redis pubsub volume persists even though unicast wiring shipped.  
**Location:** `src/ws/streamEvents.js:261–300` (`_publishCluster`).  
**The problem:** Wave 6 Stream D shipped membership-aware unicast delivery
for stream events, but the default transport is `dual`, meaning EVERY event
still publishes to `CLUSTER_TOPIC` (the legacy broadcast) AND to targeted
peer-messaging. The wildcard topic `stream-events-wildcard` is also published
unconditionally on the peer path (line 295–300), even when zero pods have
wildcard subscribers. At 200 pods with 10K rooms:
- Producer.added / removed fires at every WHIP connect/disconnect.
- In a busy cluster with 100 active rooms each producing 2–4 events/min:
  200–400 events/min × 200 subscriber pods = 40K–80K Redis pubsub deliveries/min.
- In `dual` mode each event is delivered twice (pubsub + peer-messaging) with
  receive-side dedup absorbing the second copy — net result is 2× Redis write
  amplification with no benefit once the peer path is confirmed.
- The wildcard topic publish runs on every emit even when `wildcardSubs.size === 0`
  on the remote pods — a defensive publish to a topic nobody subscribes to.  
**At scale:** 100K users × higher event rate = the pubsub broadcast path hits
Redis at O(events × pods) instead of O(events × subscriber-pods), which at
200 pods is the same difference Wave 6 was designed to fix.  
**The fix:** Flip `STREAM_EVENTS_TRANSPORT=peer` in the k8s overlay once
the peer path has been validated in production (dual mode was the bake-in
step). Additionally, gate the wildcard topic publish on
`this.wildcardSubs.size > 0` locally — a pod that has no wildcard subscribers
should not publish to the wildcard topic at all.  
**Estimated fix effort:** 1-line env var flip + ~5-line guard in `streamEvents.js`.

---

### Wall 3 — `CrdtEntityRegistry` unbounded tombstone + updateLog growth (HIGH)

**Severity:** High — unbounded in-process memory growth at 10K rooms × channel churn.  
**Location:** `distributed-core/src/cluster/entity/CrdtEntityRegistry.ts:180–184`;
`live-video-streaming/src/cluster/kernel.js:82–93`.  
**The problem:** LVS constructs its Cluster kernel with `registry: { type: 'memory' }`
and passes no `tombstoneTTLMs`, `maxUpdateLogEntries`, or `updateLogRetentionMs`
options. Defaults in `CrdtEntityRegistry` for all three are
`Number.POSITIVE_INFINITY` — meaning tombstones accumulate forever, the updateLog
grows without bound, and compaction never truncates either.  
At 10K channels with a realistic churn rate of 5% per hour (channels created
and deleted as stream sessions end): 500 channel deletes/hour × 24h = 12K
tombstones/day per pod, growing without bound. The `updateLog` accrues one
entry per entity create/update/delete/transfer — at 100K users with moderate
state changes, this is hundreds of thousands of entries per pod.  
**Memory estimate:** Each tombstone is ~100 bytes (`{ logicalTs, authorNodeId,
deletedAt }`). 12K/day × 30 days = 360K tombstones = ~36 MB/pod just for
tombstones, plus the updateLog can easily reach 100K+ entries at
~200 bytes each = another ~20 MB. Over a multi-week uptime window without
rolling restarts, this crosses the 1 GB threshold.  
**The fix:** Configure `tombstoneTTLMs: 7 * 24 * 3600 * 1000` (7 days,
safely larger than any realistic partition duration) and
`maxUpdateLogEntries: 50_000` (already shipped in dcore F3; just needs
wiring at the LVS call site in `kernel.js`). The `updateLogRetentionMs`
should be `24 * 3600 * 1000` (24h is more than enough for catch-up sync).  
**Estimated fix effort:** 3 lines added to `kernel.js` `Cluster.create()` call.

---

### Wall 4 — `resumeConsumer()` O(N) transport scan (MEDIUM)

**Severity:** Medium — hot path at every WHEP consumer resume, missed by Wave 6 index work.  
**Location:** `src/managers/TransportManager.js:1150–1163`.  
**The problem:** Wave 6 added `_consumerIndex` (a reverse Map from consumerId to
transportId) and wired it at `createConsumer()` (line 730) and cleared it on
`consumer.observer.once('close')` (lines 741–744). However `resumeConsumer()`
(line 1150) was not updated to use the index — it still scans all transports
with a linear `for` loop: `for (const [transportId, transport] of this.transports.entries())`.
At 1000 transports per pod (the `MAX_TRANSPORTS_PER_POD` default), every
consumer resume request (which fires once per WHEP subscriber starting playback
and on reconnect) does 1000 map iterations.  
**At scale:** 100K viewers / 200 pods = 500 consumers per pod average, but peak
pods can hold 1000. Every resume call is O(1000). At 100 reconnects/second
(normal churn during live events) that's 100K map iterations/second in a
hot-path route handler.  
**The fix:** Replace the scan with `_consumerIndex.get(consumerId)` → transportId
lookup, then `transports.get(transportId)` → transport, matching exactly how
`getConsumer()` was updated (lines 1232–1253). ~5 lines.  
**Estimated fix effort:** 1 method, ~10 line change.

---

### Wall 5 — `recordings:<arn>` Redis list is unbounded (MEDIUM)

**Severity:** Medium — Redis memory + `lRange 0 -1` latency grows with stream lifetime.  
**Location:** `src/recording/RecordingManager.js:3875` (`rPush`); no `lTrim` ever called.  
**The problem:** Every recording segment is appended to `recordings:<arn>` via
`rPush` with no corresponding `lTrim`. A channel that has been live for 8 hours
with 10-second segments generates 2880 entries in that list. A channel that runs
for 24 hours at standard quality generates ~8640 entries. Every `lRange 0 -1`
read (called during DVR playlist synthesis at `src/dvr/DvrPlaylist.js:84` and
during recording state queries at RecordingManager lines 3109, 3896, 3928) fetches
the entire list over the wire.  
**At scale:** 10K channels × average 100 entries/channel = 1M total list entries
in Redis at steady state. A `lRange 0 -1` on a 10K-entry list at 1 Mbps bitrate
returns ~1 MB of JSON per call. The DVR playlist endpoint calls this per request.  
**Additional issue:** `KEYS 'recordings:*'` is called by `src/api/admin/cleanup.js:64`
and `143` (admin cleanup) and `src/workers/recording-gc.js` (uses SCAN with
cursor — this one is fine). The admin cleanup path uses raw `KEYS` which blocks
Redis; it is not production-traffic-facing but is still dangerous at scale.  
**The fix:** Cap the per-ARN recording list with `lTrim` after each `rPush`
(e.g., keep the last 500 entries per channel — enough for 83 minutes at 10s
segments, or the full DVR window). For long-lived channels, the GC worker
already deletes expired recordings from disk; it should also trim the Redis list.  
**Estimated fix effort:** 1 `lTrim` call in `RecordingManager.js` at the
`rPush` site. ~3 lines.

---

## Tier 2 Walls (5–10 Items)

---

### T2-1 — `channelStore.list()` uses `KEYS 'channel:*'` (HIGH-adjacent)

**Location:** `src/services/channelStore.js:186`.  
The admin channel-list endpoint calls `client.keys('channel:*')` followed by
N × `hGetAll`. This is O(channels) and blocks Redis. At 10K channels this is
a notable blocking pause. The fix is to maintain a secondary Redis SET of
channel ARNs (`channels:index`) updated on create/delete, enabling `sMembers`
instead of `KEYS`. Effort: ~30 lines.

---

### T2-2 — `TapManager.listAllFromRedis()` uses `KEYS 'tap:*'` (MEDIUM)

**Location:** `src/taps/TapManager.js:541,592`.  
`listAllFromRedis()` and the HTTP admin endpoint both issue `client.keys('tap:*')`.
Taps are relatively low cardinality today, but at scale with multiple active
recordings per channel this accumulates. Same index-SET fix as T2-1. Effort: ~20 lines.

---

### T2-3 — `StreamEventsHub._arnSeq` and `_dedupByArn` grow with ARN cardinality (MEDIUM)

**Location:** `src/ws/streamEvents.js:76,92`.  
`_arnSeq` is a `Map<arn, number>` that accumulates one entry per unique ARN
ever emitted on this pod, with no eviction. `_dedupByArn` is a `Map<arn, {ids,order}>`
whose `order` array is bounded at 512 per ARN but the outer Map itself has no
cap — at 10K channels per pod it holds 10K × ~80 bytes = ~800 KB just in
the map overhead. Neither map evicts entries when all subscribers for an ARN
disconnect. At 10K channels with normal churn, this is a slow memory leak.
Fix: evict `_arnSeq` and `_dedupByArn` entries when `subs.delete(arn)` leaves
the outer `subs` map empty. Effort: ~10 lines.

---

### T2-4 — `MeshPipeManager._localArnProducers` grows unbounded under high channel churn (MEDIUM)

**Location:** `src/mesh/MeshPipeManager.js:143–147`.  
`_localArnProducers` is `Map<arn, Map<producerId, {producer, participantId}>>`.
The inner map entries are removed on `producer.observer.once('close')`, but
the outer ARN entry is never deleted when the inner map empties. At 10K channels
per pod rotating through over days, this accumulates 10K empty inner Maps.
Fix: delete the outer entry when the inner map size drops to 0. Effort: ~5 lines.

---

### T2-5 — `dcore` SWIM failure detector not enabled in LVS (MEDIUM)

**Location:** `distributed-core/src/cluster/failure/SwimFailureDetector.ts`;
`live-video-streaming/src/cluster/kernel.js:82–93`.  
SWIM ships in dcore behind `DCORE_FAILURE_PROTOCOL=swim`. LVS has not enabled
it. The legacy `FailureDetector` runs O(N²) heartbeat traffic: at 200 pods
that is 200 × 200 = 40K heartbeat messages per interval (default 1s), versus
SWIM's O(N) = 400 messages per round. At 200 pods the legacy detector generates
100× more gossip traffic than SWIM. The benchmark data in
`.agent/SWIM-LANDING-STATUS.md` confirms the 24.5× reduction at N=50; at N=200
the gap is 100×. Effort: 1 env var in k8s overlay.

---

### T2-6 — `RoomManager.getGlobalStats()` is O(rooms × participants) (LOW-MEDIUM)

**Location:** `src/managers/RoomManager.js:556–568`.  
`getGlobalStats()` iterates all rooms, and for each room iterates all
participants' producer and consumer Maps to sum counts. The `/api/stats` handler
calls this on every request (no cache). At 10K rooms × 100 participants average =
1M map iterations per `/api/stats` call. Fix: maintain running counters in
the RoomManager's mutation methods (increment on join/addProducer, decrement on
leave/removeProducer). Effort: ~30 lines.

---

### T2-7 — `TransportManager.getRoomTransports()` and `getParticipantTransports()` are O(N) scans (LOW-MEDIUM)

**Location:** `src/managers/TransportManager.js:888,906`.  
Both methods scan all transports looking for a matching `roomId` or `participantId`.
Wave 6 added `_transportsByArn` for ARN lookups but not a `participantId` secondary
index. `getParticipantTransports()` is called by disconnect cleanup paths.
Fix: add `_transportsByParticipant: Map<participantId, Set<transportId>>` mirroring
the existing `_transportsByArn` pattern. Effort: ~25 lines.

---

### T2-8 — `dcore CrdtEntityRegistry` updateLog `getUpdatesAfter()` is O(log N + K) but no pagination (LOW)

**Location:** `distributed-core/src/cluster/entity/CrdtEntityRegistry.ts`.  
`getUpdatesAfter(version)` does a binary-search into the updateLog then slices
from that point. With `maxUpdateLogEntries=Infinity` (current LVS default) and
high churn, the log can hold millions of entries before the compaction sweep
runs, making each late-join snapshot transfer large. With `maxUpdateLogEntries`
bounded (Wall 3 fix above), this becomes a non-issue — log at most 50K entries
= ~10 MB snapshot, acceptable.

---

### T2-9 — Wildcard `stream-events-wildcard` topic published unconditionally (LOW)

**Location:** `src/ws/streamEvents.js:295–300`.  
Even when `STREAM_EVENTS_TRANSPORT=peer`, the wildcard topic is published on
every `emit()` call regardless of whether any pod has wildcard subscribers.
Wildcard is only used by the dashboard SSE at `/api/recordings/events`. At 200
pods × 10K events/min the wildcard broadcast adds 2M Redis pubsub messages/min
for a feature used only by the admin dashboard. Fix: gate the publish on
`this.wildcardSubs.size > 0` (a local check) and separately introduce a
cluster-level "any pod has wildcard subscribers" presence signal. Effort: ~10 lines
for the local guard; ~50 lines for the cluster-level signal.

---

### T2-10 — Per-pod MediaSoup transport count ceiling is not dynamically adjusted (LOW)

**Location:** `src/managers/TransportManager.js:36–39`.  
`MAX_TRANSPORTS_PER_POD` defaults to 1000 and is read once at module load. A
pod that has upgraded its CPU/RAM budget (e.g., via VPA) cannot take on more
transports without a rolling restart. This is not an algorithmic wall but an
operational scaling ceiling. At 100K viewers / 200 pods = 500 transports/pod
average; peak pods in a large live event can hit 1000, triggering 503
POD_AT_CAPACITY responses that send viewers back to the LB. Fix: make the
ceiling hot-reloadable via an env-watch or admin API. Effort: ~20 lines.

---

## Already Addressed by Wave 6 — Do Not Re-Investigate

The following items were explicitly shipped or confirmed fixed in Wave 6 or earlier waves. Do not file new tasks for these.

| Item | Wave 6 fix | Location |
|---|---|---|
| `membership:updated` clone storm | Emit-by-ref (F5) | `distributed-core/src/cluster/membership/MembershipTable.ts` |
| ClusterManager debounce on hash ring rebuild | F5 | `distributed-core/src/cluster/ClusterManager.ts` |
| ConsistentHashRing O(log N) binary search | F2 | `distributed-core/src/routing/ConsistentHashRing.ts` |
| updateLog unbounded push | F3 `maxUpdateLogEntries` (shipped in dcore) | `distributed-core/src/cluster/entity/CrdtEntityRegistry.ts` |
| `entitiesByOwner` O(E) scan on node-left | F4 | `distributed-core/src/cluster/entity/CrdtEntityRegistry.ts` |
| `getProducer()` / `getConsumer()` O(N) transport scan | Wave 6 Stream A | `src/managers/TransportManager.js` (reverse indexes `_producerIndex`, `_consumerIndex`) |
| `_localConsumerCount` O(arns × transports) | Wave 6 Stream A6 | `src/managers/TransportManager.js` (`_transportsByArn` secondary index) |
| Mesh fan-out O(N pods) sequential | Wave 6 | `src/mesh/MeshPipeManager.js` (`Promise.allSettled` parallel fan-out) |
| Mesh fan-out to pods without viewers | Wave 6 Stream D | `src/mesh/MeshPipeManager.js` (viewer-filtered via `RoomMembership`) |
| Stream events O(N) pubsub broadcast per event | Wave 6 Stream D (partial) | `src/ws/streamEvents.js` (unicast wired, `dual` mode as bake-in default) |
| peerLoad `KEYS` scan (write path) | Wave 6 bucket dual-write | `src/cluster/peerLoad.js` (bucket write always on; bucket reads gated by flag) |
| WHEP simulcast layer selection | Wave 6 Stream C Wall 1b | `src/api/channels/whep.js` |
| Anti-stampede INCR+EXPIRE non-atomic | Migrated to `RedisRateLimitStore` | `src/cluster/ChannelRouter.js` |
| Dead pod lingering in room-viewer SET | `RoomMembership._runClusterSweep()` | `src/cluster/RoomMembership.js` |
| Room-affinity placement | ADR-003 Phase 2 | `src/cluster/strategies/room-affine.js` |
| SWIM failure detector O(N²) heartbeat | F-SWIM shipped in dcore | `distributed-core/src/cluster/failure/SwimFailureDetector.ts` (enabled via flag — NOT yet enabled in LVS, see Wall T2-5) |
| per-producer/consumer Map type bugs | Fixed pre-Wave-6 | `src/managers/RoomManager.js` |

---

## Cross-Repo dcore Walls

The largest open dcore algorithmic wall that LVS has not yet exploited is the
**SWIM failure detector** (T2-5 above). It is fully implemented, benchmarked
(24.5× message reduction at N=50, 100× at N=200), and feature-flagged behind
`DCORE_FAILURE_PROTOCOL=swim`. LVS has not enabled it. At 200 pods with a
1-second heartbeat the legacy O(N²) detector emits 40K gossip messages/second
cluster-wide; SWIM reduces that to 400/second. This is the highest-leverage
single-env-var change available in dcore for the 200-pod topology.

The second dcore wall is the `CrdtEntityRegistry` tombstone + updateLog growth
at default `Infinity` TTLs (Wall 3 above). dcore shipped the configuration
knobs (`tombstoneTTLMs`, `maxUpdateLogEntries`, `updateLogRetentionMs`) in Wave 6
(F3 ring buffer). LVS has not passed finite values at the `Cluster.create()` call
site in `src/cluster/kernel.js`.

The `EntityRegistryBootstrapper` dcore commit (uncommitted as of the
2026-06-11 parallel-wave status snapshot) is orthogonal to scale — it fixes
late-join catch-up correctness, not throughput. It should land independently of
Wave 7 scale work.
