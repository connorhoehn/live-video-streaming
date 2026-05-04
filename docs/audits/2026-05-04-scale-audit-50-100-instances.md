# Scaling Audit: 50-100 Instance Performance Analysis

**Date:** 2026-05-04  
**Auditor:** live-video-streaming agent (hub#510)  
**Scope:** Performance bottlenecks at 50-100 SFU instances + client-side load balancing requirements

---

## Executive Summary

**User impact:** Operators planning to scale to 50-100 instances need to understand critical bottlenecks in the current architecture and whether client-side load balancing is required for direct SFU routing.

**Bottom-line recommendations:**

1. **Redis is the primary scaling bottleneck** — single Redis instance handling coordination for 100 nodes will saturate CPU and network at ~30-40 instances with current usage patterns
2. **Client-side load balancing IS needed** — current coordinator-based routing adds unnecessary hop and single point of failure
3. **Mediasoup worker limits** — single worker per node caps at ~500 consumers; need multi-worker architecture
4. **Port exhaustion risk** — current 1000-port-per-instance allocation exhausts at ~65 instances on single host
5. **Distributed-core migration is strategic** — shifts from Redis SPOF to peer-to-peer gossip, eliminating central bottleneck

---

## 1. Architecture Overview (Current State)

### 1.1 Topology

```
Client → Coordinator (ClusterCoordinator.js) 
           ↓ (room assignment)
       SFU Node (1..N)
           ↓
       Redis (coordination state)
           ↓
       All other SFU nodes (mesh pipes)
```

**Critical observation:** Every WHIP/WHEP connection goes through:
1. HTTP request to coordinator for room assignment
2. Redirect/proxy to assigned SFU node
3. SFU reads/writes Redis for pipe coordination
4. SFU establishes WebRTC with client

This is **2 network hops + centralized coordinator** before media flows.

### 1.2 Per-Instance Resource Profile

From `src/app.js` analysis:

- **1 mediasoup worker per instance** (line 223)
- **RTC port range:** 1000 ports per instance (10000 + portOffset to 10999 + portOffset)
- **Redis connections:** 1 main + N pubsub duplicates (1 per ChatHub, PeerLoadGossip, etc.)
- **Polling intervals:**
  - Stats reporting: 30s (line 737)
  - Metrics publishing (distributed-core mode): 5s (line 414)
  - Recording/Thumbnail tick: 3s (lines 523, 537)

**Memory per instance (estimated):**
- Mediasoup worker: ~50-100MB baseline
- Node.js heap: ~50-150MB depending on active rooms
- Redis client buffers: ~5-10MB per connection

**Total per-instance baseline:** ~150-300MB

---

## 2. Identified Bottlenecks at 50-100 Instances

### 2.1 **CRITICAL: Redis Single Point of Failure**

**Current usage (from `src/services/redis-mesh-state.js`):**

27 files use Redis. Key operations per 30s interval per node:
- `updateNodeStatus()` — 1 HSET per node per 30s
- `storePipeTransport()` — M pipe writes per node (M = active cross-node consumers)
- `getPipeTransport()` — N pipe reads per node per consumer connect
- `validatePipeTransports()` — 1 KEYS scan + M DEL per node per 30s
- Chat pub/sub — continuous traffic, scales with message rate
- PeerLoadGossip — 1 SET per node per 5s (line 733 in app.js)

**Projected load at 100 instances:**

| Operation | Frequency | Rate at 100 nodes |
|---|---|---|
| Node status updates | 1/30s/node | 3.3 writes/s |
| Peer load gossip | 1/5s/node | 20 writes/s |
| Pipe transport lookups | ~10/s/node (estimate) | 1000 reads/s |
| KEYS scans (validatePipeTransports) | 1/30s/node | 3.3 scans/s |

**Problem:** A single Redis instance handling 1000+ ops/s + pub/sub fan-out is feasible but **CPU-bound**. At 100 nodes × average 3 chat messages/s/room × 10 rooms = 3000 pub/sub messages/s. Redis pub/sub does O(N) fan-out per message to N subscribers.

**Projected saturation:** 30-40 instances before Redis CPU saturates (assuming 4-core Redis, typical chat load).

**Mitigation paths:**

A. **Redis Cluster mode** — shard keys by room/channel, but requires app-level sharding logic (redis-mesh-state.js rewrite)
B. **Distributed-core migration (Phase 1+)** — eliminates Redis as coordination SPOF, uses gossip protocol
C. **Redis Sentinel + read replicas** — helps read scaling but not pub/sub or write bottleneck

**Recommendation:** Prioritize distributed-core Phase 1 completion (hub#121 smoke resolved, Phase 0 complete per constitution). Redis remains viable to ~30 instances; beyond that, distributed-core is **required, not optional**.

### 2.2 **Mediasoup Worker Single-Threading**

From `src/app.js` line 223: **1 worker per instance**.

Mediasoup workers are single-threaded C++ processes. From mediasoup docs:
- **Max ~500 consumers per worker** (soft limit, depends on codec/bitrate)
- **Max ~100 producers per worker** (practical limit before CPU-bound)

**At 50-100 instances with single worker:**
- 100 instances × 500 consumers = 50,000 total consumers across cluster ✅
- But **per-instance ceiling is 500 consumers**

**Problem:** A "hot" instance (popular room on that node) hits 500-consumer ceiling and **cannot scale vertically**. Must reject new consumers or implement multi-worker architecture.

**Current code inspection:**
- `RouterManager.js` has `workers` array (line 11) but `app.js` only passes `[this.dependencies.worker]` (line 318)
- No worker pool / round-robin logic in place

**Mitigation:** Implement multi-worker pool per instance:
- 4 workers per instance → 2000 consumers per instance
- Round-robin room assignment to workers
- ~200 LOC in `RouterManager.js` + `app.js`

**Estimated LOC:** ~250 (RouterManager multi-worker pool + app.js init)

### 2.3 **RTC Port Exhaustion**

From `src/app.js` lines 163-164:

```javascript
rtcMinPort: Math.max(10000 + portOffset, 10000),
rtcMaxPort: Math.min(10000 + portOffset + 999, 65535),
```

**Allocation:** 1000 ports per instance, starting at `10000 + (PORT - 3000) * 1000`.

**Port math:**
- Instance 1 (PORT=3001): 11000-11999
- Instance 2 (PORT=3002): 12000-12999
- ...
- Instance 56 (PORT=3056): 65000-65999 ← near kernel limit (65535)

**Problem:** After ~56 instances **on the same host**, port range exhausts. Formula assumes `PORT - 3000` offset, capping at 55 instances before hitting 65535.

**If running 100 instances:**
- Requires **at least 2 hosts** (50 instances each), OR
- Rewrite port allocation to use non-overlapping ranges per host

**Mitigation:** Environment variable `MEDIASOUP_RTC_PORT_BASE` to set per-host base:
- Host 1: `MEDIASOUP_RTC_PORT_BASE=10000` → instances use 10000-65535
- Host 2: `MEDIASOUP_RTC_PORT_BASE=10000` (same, different host IP)

**No code change needed** — deploy-time configuration. Document in scaling guide.

### 2.4 **Coordinator as SPOF and Latency Hop**

`ClusterCoordinator.js` (lines 16-29): Least-loaded node selection is **in-memory Map** on coordinator process.

**At 100 instances:**
- All WHIP POST requests → coordinator HTTP endpoint
- Coordinator scans `clusterNodes` Map (O(N) where N=100)
- Coordinator returns `{nodeId, host, port}`
- Client makes **second HTTP request** to assigned SFU

**Problems:**
1. **SPOF:** Coordinator crash = no new connections (existing media unaffected but new rooms blocked)
2. **Latency:** 2 RTT instead of 1 (client → coordinator → SFU instead of client → SFU)
3. **CPU:** Coordinator O(N) scan per connection request

**At 1000 concurrent new connections/minute across cluster:**
- 1000 / 60 = ~16 room assignments/s
- 16 × O(100) scans = 1600 loop iterations/s
- Negligible CPU but **unnecessary**

**Mitigation:** Client-side load balancing (see §3).

### 2.5 **Observability Gaps**

Current metrics (from `src/managers/MetricsManager.js` + `src/observability/cluster-metrics.js`):

- ✅ Per-node load (CPU, rooms, participants)
- ✅ dcore_* cluster membership metrics (if distributed-core active)
- ❌ **No per-worker load breakdown** (RouterManager tracks it internally but not exposed)
- ❌ **No Redis op latency histograms** (critical for diagnosing Redis saturation)
- ❌ **No mediasoup getStats() aggregates** (jitter, packet loss, RTT across cluster)

**At 50-100 instances:** Operator needs **cluster-wide dashboards** showing:
- Redis ops/s + p99 latency per operation type
- Mediasoup worker CPU % per instance
- Top-10 "hot" rooms by consumer count
- Pipe transport count (mesh density metric)

**Mitigation:** Extend `MetricsManager` or add Prometheus exporters. ~150-200 LOC.

### 2.6 **Network Bandwidth: Mesh Pipe Topology**

Mediasoup pipes use RTP forwarding. For a room with:
- 1 publisher on node A
- 50 viewers on node B
- 50 viewers on node C

**Pipe count:** 2 pipes (A→B, A→C). Each pipe carries **1 copy** of publisher's RTP stream.

**Bandwidth per pipe:** ~1-3 Mbps (depends on codec, bitrate).

**At 100 instances with full-mesh worst case:**
- 1 publisher, 99 other nodes have viewers → 99 pipes from source node
- 99 × 2 Mbps = **198 Mbps egress from source node**

**Problem:** Source node's NIC saturates at ~1 Gbps, caps at ~500 pipes = ~500 remote nodes. Not a problem at 100 instances, but worth noting for future scaling.

**Mitigation (future):** Hierarchical pipe topology or multicast (not in mediasoup core).

---

## 3. Client-Side Load Balancing: Do We Need It?

**Short answer: YES.**

### 3.1 Why the Coordinator Model Doesn't Scale UX-Wise

Current flow (from coordinator-based architecture):

1. Client calls `POST /api/rooms` → coordinator
2. Coordinator returns `{ nodeId: "sfu3", host: "10.0.1.3", port: 3003 }`
3. Client makes **second request** `POST http://10.0.1.3:3003/api/channels/:arn/participant-tokens`
4. Client connects WebRTC to `10.0.1.3:3003`

**Latency cost:** +1 RTT (coordinator query). For low-latency use case (Stages/WHIP), this is **user-visible**.

### 3.2 Client-Side LB Alternatives

#### Option A: DNS Round-Robin (Naive)

**Setup:** `stream.example.com` → A records for all 100 SFU IPs, TTL 60s.

**Pros:**
- Zero coordinator dependency
- Native browser DNS caching

**Cons:**
- No load awareness (blind round-robin)
- Sticky sessions broken on DNS rotation
- Health checks require external monitor

**Verdict:** Works for 5-10 instances. Breaks at 50+ due to no load awareness.

#### Option B: Client-Side Least-Loaded Selection (Recommended)

**Setup:**
1. Client fetches `GET /api/cluster/nodes` from **any SFU instance** (or static CDN JSON)
2. Response: `[{ nodeId, host, port, load, capacity }, ...]`
3. Client sorts by `load` ascending, picks top N, randomizes (Weighted Least Connections)
4. Client connects directly to chosen SFU

**Pros:**
- No coordinator SPOF
- Load-aware (real-time `load` metric from each node's 30s heartbeat)
- Client controls retry logic (if chosen node is down, try next in sorted list)

**Cons:**
- Requires `/api/cluster/nodes` endpoint on every SFU (or coordinator, but that reintroduces SPOF)
- Clients must implement selection logic (~50 LOC in JS/Swift/Kotlin)

**Implementation:**

1. Add `GET /api/cluster/nodes` endpoint reading from Redis `node:*` keys (already populated by `updateNodeStatus()`)
2. Update web-broadcast-shim + player-shim to call `/api/cluster/nodes` and pick least-loaded
3. Document algorithm for native mobile SDKs

**Estimated LOC:** ~80 (endpoint) + ~50 (client-side JS) + ~30 (docs)

**Verdict:** This is the recommended architecture for 50-100 instances. Eliminates coordinator hop and SPOF.

#### Option C: Distributed-Core Automatic Routing (Future)

Once distributed-core Phase 1 is complete, the **cluster itself** can handle routing:
- Client connects to **any SFU**
- That SFU checks `EntityRegistry` for room ownership
- If room is remote, SFU proxies WHIP SDP to owner node via `Cluster.pubsub`

**This is "transparent multi-node" from client POV** — client doesn't need to know cluster topology.

**Status:** Requires distributed-core Phase 2+ (not yet in constitution backlog). Estimate ~500 LOC.

**Verdict:** Aspirational. For 50-100 instances **today**, use Option B.

### 3.3 Recommendation

**Ship Option B (client-side least-loaded LB) before scaling to 50 instances.**

---

## 4. Deployment Topology Recommendations

### 4.1 Small Scale (10-30 instances)

**Topology:**
- 1 Redis instance (AWS ElastiCache r6g.large, 16 GB RAM)
- 10-30 SFU instances (EC2 c6i.2xlarge, 8 vCPU, 16 GB RAM)
- 1 coordinator (optional, can be embedded on 1 SFU)

**Limitations:**
- Redis becomes bottleneck at ~30 instances
- Single AZ (no multi-region yet)

### 4.2 Medium Scale (30-70 instances) — Distributed-Core Migration Required

**Topology:**
- **No Redis** (or Redis only for chat pub/sub, not coordination)
- 30-70 SFU instances (distributed-core Cluster active)
- Seed nodes: 3-5 well-known SFU IPs for cluster bootstrap

**Configuration:**
- `USE_DISTRIBUTED_CORE=true`
- `SEED_NODES=10.0.1.1:4100,10.0.1.2:4100,10.0.1.3:4100`
- Client-side load balancing (Option B from §3.2)

**Limitations:**
- Mediasoup single worker per instance caps at 500 consumers/instance

### 4.3 Large Scale (70-100+ instances) — Multi-Worker + Distributed-Core

**Topology:**
- Same as Medium Scale, but each SFU runs **4 mediasoup workers**
- `MEDIASOUP_WORKER_COUNT=4` (requires code change from §2.2)

**Per-instance capacity:**
- 4 workers × 500 consumers = 2000 consumers per instance
- 100 instances × 2000 = **200,000 concurrent viewers** (theoretical)

**Estimated cost (AWS):**
- 100 × c6i.2xlarge ($0.34/hr) = $34/hr = **$24,480/month**

---

## 5. Recommended Task Backlog (Prioritized)

| Pri | Task | Est. LOC | Blocks scaling to |
|---|---|---|---|
| **P1** | Implement `/api/cluster/nodes` endpoint + client-side LB in web-broadcast-shim | ~160 | 50+ instances |
| **P1** | Distributed-core Phase 1 completion (constitution backlog rank #6-8, all marked SHIPPED) | 0 (done) | 30+ instances (Redis SPOF) |
| **P2** | Multi-worker mediasoup pool (4 workers per instance) | ~250 | 70+ instances (worker ceiling) |
| **P2** | Redis operation latency metrics (Prometheus histogram) | ~120 | observability |
| **P3** | Cluster-wide dashboard (top rooms by consumer count, per-worker load) | ~200 | operator visibility |
| **P3** | Document multi-host RTC port allocation strategy | ~0 (docs) | 56+ instances on single host |

**Why P1 for client-side LB?** Coordinator SPOF is a **reliability risk** even at 10 instances. Should have been built from day 1.

---

## 6. What AWS IVS Does (For Comparison)

AWS IVS is a fully managed service. Their scaling architecture (inferred from public docs + pricing):

- **Channels are partitioned** across fleet (similar to our distributed-core room ownership)
- **Client connects directly to ingest edge** (no coordinator hop)
- **RTMP/WHIP ingests land on dedicated ingest fleet**, transcoded and forwarded to playback edge
- **HLS playback via CloudFront** (CDN, not SFU-direct)

**Key differences:**
- IVS does **not** use mediasoup (custom C++ WebRTC stack)
- IVS has **multi-region active-active** (we're single-region)
- IVS HLS is CDN-backed (infinite edge scale)

**For VNL migration:** We're replacing IVS's **Stages (WHIP/WHEP)** product, not broadcast (RTMP→HLS). Stages uses SFU topology like us. Our 50-100 instance target is comparable to a **single IVS Stages availability zone**.

---

## 7. Open Questions for Operator

1. **Target deployment topology:** Single region or multi-region? If multi-region, need geo-aware client-side LB (latency-based selection, not just load-based).

2. **Redis migration timeline:** Is distributed-core Phase 1 production-ready per operator assessment, or should we plan Redis Cluster sharding as interim step?

3. **Multi-worker priority:** Is hitting 500-consumer-per-instance ceiling a realistic concern, or are rooms typically smaller? (Determines priority of multi-worker task.)

4. **CDN for HLS:** Should HLS playback go through CloudFront / Fastly, or serve directly from SFU instances? (Affects bandwidth cost and HLS scaling strategy.)

---

## 8. Summary Recommendations

**Immediate (before 50 instances):**

✅ **Ship client-side load balancing** (`/api/cluster/nodes` + web-broadcast-shim update)  
✅ **Verify distributed-core Phase 0 stability** (constitution says complete, validate under load)  
✅ **Document RTC port allocation for multi-host deploys**

**Before 70 instances:**

✅ **Distributed-core Phase 1 in production** (eliminate Redis coordination SPOF)  
✅ **Redis operation metrics** (histogram of GET/SET/PUBSUB latencies)

**Before 100 instances:**

✅ **Multi-worker mediasoup pool** (4 workers per instance)  
✅ **Cluster-wide observability dashboard** (operator incident-loop tooling)

**Bottom line:** Current architecture can scale to **30 instances on Redis**, **50-70 instances with distributed-core Phase 1**, and **100+ instances with distributed-core + multi-worker**. Client-side load balancing is **required** for production reliability and latency.

---

## Appendix: Files Audited

- `src/app.js` (912 lines) — application bootstrap, mediasoup config, polling intervals
- `src/core/ClusterCoordinator.js` (380 lines) — coordinator load balancing logic
- `src/services/redis-mesh-state.js` (600+ lines) — Redis coordination usage patterns
- `src/managers/RouterManager.js` (150 lines read) — single-worker architecture
- `package.json` — dependency analysis (mediasoup, Redis, distributed-core)
- `.agent/CONSTITUTION.md` — Phase 0 distributed-core completion status
- `docs/audits/2026-04-30-strategic-refresh.md` — IVS parity context

## Appendix: Scaling Test Plan (Proposed hub task)

**Title:** Sustained-load test: 50 publishers × 100 viewers (5000 concurrent consumers)

**Acceptance:**
- 50 WHIP publishers across 10 SFU instances
- 100 WHEP viewers per publisher (distributed across instances)
- Test runs for 60 minutes
- Measure: Redis ops/s, mediasoup CPU %, packet loss %, WebRTC connection time p95
- Log: Any worker crashes, Redis timeouts, coordinator errors

**Estimated LOC:** ~300 (load test script + metrics aggregation)

**Priority:** P2 (validates this audit's projections)
