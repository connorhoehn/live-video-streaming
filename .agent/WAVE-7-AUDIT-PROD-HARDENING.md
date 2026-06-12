# Wave 7 — Production Hardening Audit

**Date:** 2026-06-12  
**Scope:** LVS SFU codebase — multi-tenancy, quotas/abuse, blast-radius, auth, recording pipeline, resource exhaustion  
**Methodology:** Read-only static analysis of source + k8s manifests. No cluster operations.

---

## TL;DR (top-3 gaps)

1. **P0 — Debug API endpoints are fully unauthenticated.** `GET /api/debug/state`, `/api/debug/cluster-membership`, `/api/debug/aggregate`, and `/diag` expose the full media-pipeline state (all room participants, transport IDs, per-ARN consumer counts, pipe-transport bytes) with zero auth. Any external client that can reach the SFU HTTP port gets a complete cluster map. File comment literally reads "no auth required."

2. **P0 — In-flight recordings are permanently lost on sudden pod termination.** The SIGTERM drain path (`src/cluster/lifecycle.js`) waits up to `DRAIN_TIMEOUT_MS` (default 20 s) for `RecordingManager.activeCount()` to drop to zero. If the pod is SIGKILL'd (OOM, node eviction, `kubectl delete pod --force`), all active ffmpeg children die, their trailing fragments are never uploaded, and there is no cross-pod hand-off mechanism. The per-pod `recording-upload-retry` queue is also in-process memory — it only survives a graceful drain, not a crash. Recordings in `hangout`/`broadcast` profile are multi-segment; only the orphaned segments on disk at kill time are irrecoverable.

3. **P0 — WHIP ingest has no drain guard.** WHEP correctly checks `lifecycle.isDraining()` and returns 503 immediately. WHIP (`src/api/channels/index.js`) does NOT. A pod that is mid-drain (preStop hook fired, SIGTERM not yet delivered) will continue accepting new publisher sessions that it will then drop seconds later with no recorded cleanup path.

---

## Per-gap findings

### 1. Multi-tenancy

| Sev | File:Line | What breaks | Effort |
|-----|-----------|-------------|--------|
| P1 | `src/middleware/quotaMiddleware.js:22–27` | `accountId` is resolved from `channel.accountId` (set at create-time) or `req.token.accountId` (JWT claim). JWT participant tokens (`src/auth/participantTokens.js`) **never populate `accountId`** — there is no such claim in `sign()`. The `req.token.accountId` fallback therefore never fires via the bearer path, so every WHEP/WHIP request falls through to `'default'` account. All customers share the same quota bucket. | Small — add `accountId` claim to `sign()` and wire it through `bearerAuth.js`. |
| P2 | `src/services/quotaEnforcer.js:454` | `getUsage()` calls `redis.client.keys('quota:viewers:*')` — an O(N) blocking Redis scan. With thousands of ARNs this blocks the Redis event loop for tens of ms. Used only by the admin endpoint, but still dangerous under load. | Small — replace with `SCAN`. |
| P2 | `src/cluster/ChannelRouter.js` (topology endpoint) | `GET /api/cluster/topology` is protected by `adminAuth`. However topology response includes `browserUrl` + `iceTcpAddress` for every pod, which reveals the internal pod IP layout to any operator with `ADMIN_TOKEN`. Low risk in current single-tenant setup; becomes a SSRF pivot surface in multi-tenant. | Doc/policy change only now; revisit for multi-tenant. |
| P2 | `src/auth/bearerAuth.js:28–29` | `ADMIN_TOKEN` wildcard (`arn === '*'`) is accepted for ANY ARN. If `ADMIN_TOKEN` leaks (env var in a log line, debug endpoint, container inspect), an attacker can publish/subscribe to any channel cluster-wide. Wildcard tokens should be scoped to admin-only paths, not the WHIP/WHEP data plane. | Medium — require separate scoped tokens for admin vs. data-plane. |

**Summary:** Quota multi-tenancy infrastructure exists (AccountLimitsService, per-account Redis hashes) but the load-bearing `accountId` claim is never populated in participant JWTs, so every request lands in the same `'default'` bucket.

---

### 2. Quotas and abuse

| Sev | File:Line | What breaks | Effort |
|-----|-----------|-------------|--------|
| P0 | `src/api/channels/index.js` (WHIP handler) | **WHIP does not check `lifecycle.isDraining()`**. New publisher sessions are admitted while the pod is draining. See TL;DR #3. | Tiny — add the same three-line guard that WHEP has at `src/api/channels/whep.js:262–267`. |
| P1 | `src/services/quotaEnforcer.js:8–11` | `MAX_INGEST_BITRATE` is defined in `DEFAULT_QUOTAS` (default 8500 kbps) but is **never checked or enforced anywhere** in the codebase. `grep` for `checkBitrate`, `ingestBitrate`, or `MAX_INGEST_BITRATE` outside the `quotaEnforcer.js` definition returns zero results. A runaway publisher can push unlimited bandwidth, saturating the pod's egress. | Medium — wire a `setMaxIncomingBitrate` call on the WHIP transport using the resolved per-account limit; or gate at the transport-create path. |
| P1 | `src/middleware/rateLimit.js:96–100` | Redis rate-limiter (`RedisRateLimiter`) has a non-atomic check-then-add race: `zCard` → allow/deny → `zAdd` are separate commands. Under concurrent burst from a single IP, both can read count < max and both add, allowing a ~2× overshoot. Documented in the source comment but not fixed. | Medium — replace with a Lua script (same pattern used in `quotaEnforcer.js`). |
| P1 | (none — architectural) | No per-channel concurrent publisher limit. A single ARN can receive multiple simultaneous WHIP connections (from multiple tabs or a re-connect race). The room model merges them into participants, but `findProducersForChannel()` picks only the first usable video+audio producer, so subsequent publishers burn mediasoup workers and quota without contributing media. | Medium — add a per-ARN publisher cap check in the WHIP claim path. |
| P2 | `src/services/quotaEnforcer.js:225–244` | `checkConcurrentStreams` uses a plain GET snapshot (not atomic). The atomic path (`tryIncrementViewers`) exists only for viewers (hub#1231 fix). The stream side still has the old two-step read-then-write race at scale. | Small — port streams to the same atomic Lua pattern. |
| P2 | (no storage quota) | No per-account or per-ARN recording storage quota. A single customer can trigger a recording for every channel, fill the pod's `emptyDir` (512 MiB limit from k8s manifest), and OOM the pod. | Medium — add `RECORDING_MAX_BYTES_PER_ARN` pre-check in `RecordingManager.startRecording`. |

---

### 3. Blast-radius

| Sev | File:Line | What breaks | Effort |
|-----|-----------|-------------|--------|
| P0 | `src/recording/RecordingManager.js` / `src/cluster/lifecycle.js` | **In-flight recordings lost on SIGKILL / OOM eviction.** The drain waits for `activeCount()` to drop but only under SIGTERM. Pod crash, OOM kill, or `--force` delete bypasses the drain entirely. There is no cross-pod recording hand-off; the Redis `recording-upload-retry` queue is only enqueued inside `_uploadSegment` on first failure — it is never seeded from the pod's in-memory `activeRecordings` map. Segments already on the `emptyDir` but not yet uploaded are orphaned. | Hard — requires a Redis-persisted "active recording sessions" registry that a new pod can scan and resume-or-mark-lost. |
| P1 | `src/cluster/singletons.js:34` / `src/workers/recording-gc.js` | If the `recording-gc` leader pod dies mid-sweep, the `singleton:recording-gc` lease expires after 15 s and another pod takes over. The checkpoint key (`recording-gc:checkpoint`) is Redis-backed so the new leader continues from the last checkpoint. The blast radius is ~15 s of missed GC work — acceptable. However: if Redis itself goes down, the `LeasedKVLock` falls back to `null` store (line 69: `_buildRedisStore` returns `null` on no Redis), and `SingletonManager.start()` logs "singletons disabled." All four singleton workers stop. Recording GC, channel reaper, metrics aggregator, and room-membership sweeper all cease until Redis recovers. No alert fires for this condition. | Small — add a Prometheus alert rule for `lvs_singleton_leader == 0` for more than 60 s on any group. |
| P1 | `src/cluster/ChannelRouter.js:89` | Per-channel lease TTL is 30 s (`DEFAULT_LEASE_TTL_MS`). If a pod dies without calling `releaseAll()` (crash, OOM, SIGKILL), peers must wait the full 30 s before they can reclaim the ARN. During this window, new WHIP/WHEP requests for that ARN get `{ owned: false, ownerNodeId: <dead-pod> }` and the proxy to the dead pod returns a 502. There is a `getOwnerNodeId` null path that returns 503 + Retry-After, but a 30 s outage per channel on pod crash is visible to users. | Medium — reduce `DEFAULT_LEASE_TTL_MS` from 30 s to 10 s (matching singleton TTL) + add heartbeatIntervalMs override parallel to the singletons fix. |
| P1 | `k8s/base/sfu.yaml:184–190` | The SFU pod has a **512 MiB memory limit** with a `cpu: 500m` limit (0.5 core). A single pod running N mediasoup workers (defaults to `os.cpus().length`) plus Node.js heap plus per-peer recording buffers will OOM at non-trivial concurrency. There is no `NODE_OPTIONS=--max-old-space-size` env var; Node defaults to ~1.5 GB heap, which silently exceeds the 512 MiB container limit. The kubelet will OOM-kill the pod without any application-level drain. | Medium — tune limits to match actual concurrency targets; add `NODE_OPTIONS` cap at ~75% of container limit; set `MEDIASOUP_WORKERS=2` for 0.5-core containers. |
| P2 | `src/cluster/RedisLeaseStore.js` / all singleton leases | All cluster coordination (singleton elections, channel ownership, room affinity, anti-stampede) share a single Redis instance at `REDIS_URL`. There is no Redis Sentinel or Cluster config in the k8s manifests. A Redis outage drops all cluster-awareness: placement degrades to local-only (fail-open), quotas fail-open, rate limits fall back to per-pod in-memory, and singleton workers stop. This is by design for dev but should be documented for prod. | Medium — document Redis HA requirements; add Sentinel/cluster support to `RedisMeshState`. |

---

### 4. Auth surface

| Sev | File:Line | What breaks | Effort |
|-----|-----------|-------------|--------|
| P0 | `src/api/debug/state.js:3` + `src/handlers/api/index.js:547–558` | **`GET /api/debug/state`, `/api/debug/cluster-membership`, `/api/debug/aggregate`, `/diag`, `/api/debug/ice-config` are all unauthenticated.** The source comment on `state.js` line 3 explicitly says "no auth required." These endpoints expose full transport state (participant IDs, consumer/producer IDs, ICE state, DTLS state, pipe-transport byte counters, ARN hashes, cluster membership). See TL;DR #1. | Tiny — wrap all four with `adminAuth` middleware. |
| P1 | `src/auth/bearerAuth.js:31–48` | **HS256 fallback is permanently wired.** If `JWT_SECRET` env var is set on any pod, all HS256 tokens are accepted alongside RS256. HS256 symmetric secrets that leak (e.g. from a log line, a mis-configured env var in a shared k8s secret) allow any attacker to mint arbitrary participant tokens. There is no migration deadline or deprecation gate. | Small — add an explicit deadline flag or warning counter; plan removal once gateway finishes RS256 migration. |
| P1 | `src/auth/keys.js:81–87` | Key rotation is in-memory only when `KEY_DIR` is read-only or absent. In production the `jwt-keys` secret volume is `optional: true` (k8s manifest line 215). If the secret is not mounted, every pod generates an independent ephemeral keypair at boot. After a rolling restart ALL previously issued tokens are invalid (each pod has a different kid). Token TTL of 1 h means users see auth failures for up to 1 h post-deploy. | Small — make `jwt-keys` required in prod, or implement cross-pod JWKS federation. |
| P1 | `src/auth/participantTokens.js` | No `jti` claim and no revocation store. A stolen participant token is valid for its full TTL (default 1 h) with no way to invalidate it. Common for SFU systems to accept this, but should be documented as a known gap. | Medium — add a Redis-backed token denylist checked on each verify (similar to existing `DenyList` for channels). |
| P2 | `src/middleware/cognito-auth.js:46` | `LVS_AUTH_BYPASS=true` + `NODE_ENV != production` bypasses Cognito auth entirely. If `NODE_ENV` is unset in staging/pre-prod k8s, and someone sets `LVS_AUTH_BYPASS=true`, the `/api/sessions` endpoint is open. | Tiny — also check that `LVS_AUTH_BYPASS` is explicitly absent from all non-dev k8s overlays. |
| P2 | `src/api/channels/index.js` (WHIP auth path) | `ADMIN_TOKEN` wildcard bypasses `requireRole` and per-ARN scoping for WHIP/WHEP. Intended for local dev but `ADMIN_TOKEN` is required to be set in prod for admin endpoints to work (`adminAuth.js:23` returns 500 if unset). So `ADMIN_TOKEN` IS set in prod, and anyone with it can publish to any channel. | Medium — gate the wildcard path behind `NODE_ENV !== 'production'` check, or scope a separate admin key with no data-plane rights. |

---

### 5. Recording pipeline correctness

| Sev | File:Line | What breaks | Effort |
|-----|-----------|-------------|--------|
| P0 | `src/cluster/lifecycle.js:148–167` + `src/recording/RecordingManager.js` | **Recording orphans on pod crash / OOM kill.** No cross-pod hand-off. The drain timeout (20 s default) is only respected under SIGTERM. The k8s `terminationGracePeriodSeconds` must be set higher than `DRAIN_TIMEOUT_MS + preStop hook duration`; it is not explicitly set (defaults to 30 s, which is barely enough). | Hard — see blast-radius item above. Also: set `terminationGracePeriodSeconds: 60` in the SFU StatefulSet and raise `DRAIN_TIMEOUT_MS` to 30 s. |
| P1 | `src/recording/recording-upload-retry.js:25` | The retry queue key `'recording-upload-retry'` is a single Redis LIST shared across all pods. Any pod can drain another pod's retry entries, but the `localPath` field in each entry is pod-local. If pod A enqueues a retry with `/recordings/arn/segment_001.mp4` and pod B dequeues it, pod B cannot open that path. The drain loop calls `backend.putFile(entry.localPath, ...)` which will `ENOENT` every time, burning all 5 retry attempts silently. | Medium — namespace the queue key by `nodeId` (`recording-upload-retry:<nodeId>`) OR switch to S3 multipart upload with a cross-pod manifest, OR rely on the `nodeId` field already in the entry to filter at drain time. |
| P1 | `src/storage/index.js:210–213` | `S3Backend.putStream()` reports `size: 0` always (stream size is not known without counting). `_metrics.incRecordingUploadBytes('s3', 0)` always records 0 bytes uploaded. Monitoring dashboards will show zero S3 upload bytes regardless of actual traffic, masking storage cost anomalies. | Small — count bytes in the stream or accept this limitation and remove the misleading metric increment. |
| P2 | `src/recording/RecordingManager.js:65–87` | Disk-space pre-check uses `fs.statfsSync` (Node 18.15+). On older Node or non-Linux (e.g. macOS CI runner), `_bytesFreeAt` returns `null` and the recording starts without any disk check. The k8s pod uses `emptyDir` with no `sizeLimit`, so the disk guard only fires if the host node is actually full, not when the container's ephemeral storage budget is exceeded. | Small — set `emptyDir.sizeLimit` in the SFU StatefulSet manifest to match `RECORDING_MIN_FREE_GB`. |
| P2 | `src/recording/RecordingRepair.js:37` | `intervalMs = 60000` (1 min) and `maxAttempts = 3`. With `BACKOFF_MS = [10s, 30s, 90s, 300s, 900s]`, a recording queued for repair will wait up to `10 + 30 + 90 = 130 s` before the 3rd attempt. If the recording is urgent (live event replay), there is no priority lane. | Low — document; add a `priority` field to the queue entry if needed. |

---

### 6. Resource exhaustion

| Sev | File:Line | What breaks | Effort |
|-----|-----------|-------------|--------|
| P0 | `k8s/base/sfu.yaml:188–190` | **Pod memory limit is 512 MiB** with no `NODE_OPTIONS=--max-old-space-size`. Node.js defaults to ~1.5 GB V8 heap. Under load (many participants, large recording buffers), the Node process will exceed 512 MiB and be OOM-killed before V8's GC kicks in. This triggers the recording-loss blast-radius. | Medium — set `NODE_OPTIONS: --max-old-space-size=400` (80% of limit) in the SFU container env; raise limit to 1–2 GiB in prod overlay. |
| P1 | `src/managers/WorkerPool.js:34–35` | `_maxProducersPerWorker = 200`, `_maxConsumersPerWorker = 800`. These defaults ship unset in the k8s env patch. With `os.cpus().length` workers on a 0.5-core pod (likely 1 worker), the cap is 200 producers × 1 worker = 200 WHIP sessions before `POD_AT_CAPACITY`. In production on a real EC2 host with many CPUs, all CPUs are allocated across multiple pods; the worker count will be the HOST CPU count, not the per-pod allocation, potentially creating many more workers than the pod's 512 MiB can support. | Medium — set `MEDIASOUP_WORKERS` explicitly in the k8s overlay (not rely on `os.cpus()`). |
| P1 | `src/api/channels/index.js` (WHIP middleware, ~line 800–844) | The pre-WHIP placement middleware does a synchronous `ChannelRouter.claim()` path which can take two Redis round-trips (lease acquire + entity registry). With 100 concurrent WHIP requests, this creates 200 Redis ops in a burst. The anti-stampede bucket (8 tokens / 10 s) limits placement redirects but not local claims. Claim serialization is per-ARN (Redis lease), so the burst hits at the Redis level. | Low — document; monitor `sfu_placement_decision_total` latency histogram in Grafana. |
| P2 | `src/services/quotaEnforcer.js:454` | `getUsage()` uses `redis.client.keys('quota:viewers:*')` — O(N) Redis blocking scan over all viewer keys. As channels scale, this single admin call can block Redis for seconds. The endpoint is admin-only but if called frequently (automated dashboards) it degrades the whole cluster. | Small — replace with `SCAN` + `cursor`. |
| P2 | `src/taps/TapManager.js:541,592` | `TapManager.restoreFromRedis()` and another method use `redis.client.keys('tap:*')` — same O(N) concern. Called on a timer every `TAP_RESTORE_INTERVAL_MS` (default 30 s) on every pod. | Small — replace with `SCAN`. |

---

## Prioritized backlog (10 items, ordered by P/effort)

| # | Item | Sev | File | Effort |
|---|------|-----|------|--------|
| 1 | Add `adminAuth` to all `/api/debug/*` and `/diag` routes | P0 | `src/handlers/api/index.js:547–566` | Tiny (1 line each) |
| 2 | Add `isDraining()` guard to WHIP ingest (mirrors WHEP) | P0 | `src/api/channels/index.js` WHIP handler | Tiny |
| 3 | Wire `accountId` into participant token claims + bearerAuth extraction | P1 | `src/auth/participantTokens.js`, `bearerAuth.js`, `quotaMiddleware.js` | Small |
| 4 | Enforce `MAX_INGEST_BITRATE` at transport create via `setMaxIncomingBitrate` per-account | P1 | `src/api/channels/index.js` WHIP transport path | Medium |
| 5 | Namespace `recording-upload-retry` queue by `nodeId` to prevent cross-pod path reads | P1 | `src/recording/recording-upload-retry.js:25` | Small |
| 6 | Reduce channel-owner lease TTL from 30 s → 10 s and set `heartbeatIntervalMs` override | P1 | `src/cluster/ChannelRouter.js:89` | Small |
| 7 | Set explicit `NODE_OPTIONS=--max-old-space-size=400` + raise k8s memory limit to 1 GiB in ec2 overlay | P0 | `k8s/base/sfu.yaml`, `k8s/overlays/ec2/` | Small |
| 8 | Replace O(N) `redis.client.keys(...)` calls with `SCAN` in `QuotaEnforcer.getUsage`, `TapManager.restoreFromRedis` | P2 | `src/services/quotaEnforcer.js:454`, `src/taps/TapManager.js:541,592` | Small |
| 9 | Deprecate/gate HS256 fallback in `bearerAuth.js` — add env flag `LVS_HS256_DISABLED` defaulting to true in prod | P1 | `src/auth/bearerAuth.js:31–48` | Small |
| 10 | Set `MEDIASOUP_WORKERS` explicitly in ec2 overlay + document recommended pod sizing per worker count | P1 | `k8s/overlays/ec2/sfu-env-patch.yaml`, `WorkerPool.js:93` | Small |

---

## Cross-cutting notes

- **Redis is a single point of failure** for: quota enforcement, rate limiting, singleton elections, channel ownership, room affinity, recording upload retry, recording repair, and the anti-stampede token bucket. All fail-open on Redis outage (by design). Redis HA (Sentinel or Cluster) is absent from k8s manifests. This is acceptable for a dev/staging setup but must be addressed before multi-tenant production traffic.
- **No NetworkPolicy** exists in any k8s overlay to restrict access to the SFU HTTP port. The debug endpoints are accessible to any pod in the cluster (and via the SFU Service if it is a LoadBalancer). Adding `adminAuth` to the debug routes is the immediate fix; a NetworkPolicy restricting port 3001 ingress to the ingress controller + peer SFU pods is the defence-in-depth layer.
- **Recording orphan on pod crash** (TL;DR #2) is the highest-complexity gap. Full resolution requires a Redis-persisted "active recordings registry" that survives pod death, analogous to how `recording-upload-retry` survives via Redis but currently has the cross-pod localPath bug (#5 above).

**Total findings: 26** (3 P0, 12 P1, 11 P2)
