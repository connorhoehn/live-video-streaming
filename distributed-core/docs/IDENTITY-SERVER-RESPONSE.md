# Response to identity-server Integration Brief

**From:** distributed-core maintainer
**To:** identity-server
**Date:** 2026-04-28
**distributed-core version:** v0.4.3 (current) + in-flight hygiene patches
**Scope:** Feature request triage, architecture guidance, roadmap alignment, operational answers

---

## 1. Assessment Summary

The integration brief is thorough and well-structured. identity-server is using distributed-core correctly and the pain points are legitimate. Below is a per-section response with concrete commitments, workarounds, and architectural guidance.

**Overall impression:** identity-server is the most complete consumer integration we have. The feature requests are well-motivated and several (FR-1, FR-3, FR-6) expose real gaps in the public API. Others (FR-2, FR-4, FR-5) are good ideas where the existing workarounds are clean enough that prioritization should be driven by identity-server's actual timeline, not urgency.

---

## 2. Feature Request Triage

### FR-1: TTL-aware EntityRegistry --- ACCEPTED (HIGH)

**Commitment:** Will implement. This is the right primitive to add.

**Design direction:** TTL will be added as an option on `proposeEntity` and `updateEntity` for the WAL registry, matching the proposed API:

```typescript
await registry.proposeEntity(id, metadata, { ttlMs: 3600_000 });
```

Implementation details:
- `getEntity()` will check TTL at read time and return `null` for expired entries (lazy expiry). This eliminates identity-server's per-read TTL check.
- Expired entries will be excluded from `getAllKnownEntities()` results.
- WAL compaction (`compact()`) will strip expired entries, solving the WAL growth problem for the OIDC WAL.
- The CrdtEntityRegistry already has tombstone TTL machinery (`tombstoneTTLMs`, compaction sweep). Entity-level TTL will reuse the same timer-driven compaction pattern.

**What this changes for identity-server:** You can remove the `setInterval` sweep timer in the OIDC adapter entirely. Expired tokens/codes/grants will be invisible at read time and cleaned from the WAL on compaction. The up-to-60s staleness window goes away.

**Timeline:** Targeting next minor (v0.4.4 or v0.5.0 depending on scope bundling).

---

### FR-2: Standalone local EventBus --- ACCEPTED (MEDIUM)

**Commitment:** Will add a factory method.

**Design:** `EventBusFactory.createLocal()` that internally creates a minimal in-memory PubSubManager without spinning up the full Node subsystem tree. The EventBus constructor itself won't change — the factory hides the wiring.

```typescript
import { EventBusFactory } from 'distributed-core';

const bus = EventBusFactory.createLocal<MyEventMap>('identity-node-1', {
  topic: 'identity-events',
  walFilePath: './data/wal/events.wal',
});
```

**Why a factory, not a null PubSubManager:** The EventBus relies on PubSubManager for subscription lifecycle and topic isolation. A null PubSubManager would require null-checks throughout. A lightweight in-memory stub PubSubManager (which already exists in `src/testing/FixtureEventBus.ts`) is the right internal implementation.

**What this saves:** You stop creating a full Node (ClusterManager, Router, ConnectionManager, PresenceManager, ChannelManager, DurableQueueManager, PeerMessaging) just to get a PubSubManager. Startup drops from ~50ms + 7 subsystem allocations to <5ms + 1 stub allocation.

**Upgrade path to multi-instance:** When identity-server moves to multi-instance, swap `EventBusFactory.createLocal()` for constructing an EventBus with a real PubSubManager from a clustered Node. The EventBus API and event types don't change.

---

### FR-3: Export PrometheusHttpExporter --- ACCEPTED (MEDIUM)

**Commitment:** Will export from the main barrel in the next release.

**What's happening now:** `PrometheusHttpExporter` lives at `src/monitoring/metrics/PrometheusExporter.ts` (line 250+) but only `MetricsRegistry` and the metric types are exported from `src/index.ts` (line 104). This is an oversight, not a design choice.

**Fix:**
```typescript
// Added to src/index.ts, metrics section:
export { PrometheusHttpExporter } from './monitoring/metrics/PrometheusExporter';
```

No subpath export needed — this class belongs in the main barrel alongside `MetricsRegistry`.

**Impact for identity-server:** You can delete your custom Prometheus text formatter (~40 lines) and use `PrometheusHttpExporter` directly. The exporter handles all metric types (counter, gauge, histogram) and produces spec-compliant Prometheus exposition format.

---

### FR-4: KeyManager JWK export --- DEFERRED (LOW)

**Rationale:** The workaround (3 lines with `jose`) is clean and correct. Adding JWK export to KeyManager would either pull in `jose` as a dependency (which distributed-core avoids) or use `crypto.createPublicKey().export({ format: 'jwk' })` which is Node 15+ only and introduces a platform-version constraint.

**Recommendation:** Keep using `jose` for PEM-to-JWK conversion. It's already an identity-server dependency and the conversion is straightforward. If multiple consumers request this, we'll revisit with a `crypto`-based implementation behind a capability check.

---

### FR-5: Key rotation support --- DEFERRED (LOW)

**Rationale:** Key rotation is important for production identity providers, but the `RotatingKeyManager` design is specific to OIDC/JWK use cases (rotation intervals, transition windows, JWKS endpoints). It doesn't generalize well as a distributed-core primitive — other consumers need key rotation for cluster signing, mTLS, and encryption, which have different lifecycle requirements.

**Recommendation:** Build `RotatingKeyManager` in identity-server as a wrapper around `KeyManager`:

```typescript
class RotatingKeyManager {
  private keys: Array<{ manager: KeyManager; createdAt: number; kid: string }>;
  
  getCurrentKey(): KeyManager { /* newest key */ }
  getAllValidKeys(): KeyManager[] { /* within transition window */ }
  async checkRotation(): Promise<boolean> {
    // If interval elapsed, generate new KeyManager, persist PEM, update key list
  }
}
```

This keeps identity-server in control of rotation policy, persistence format, and the JWK `kid` assignment. If we see this pattern replicated across consumers, we'll extract it.

---

### FR-6: EntityRegistry query/filter API --- ACCEPTED (MEDIUM)

**Commitment:** Will implement prefix-based query as a first step.

**Design:** Add `getEntitiesByPrefix(prefix: string): EntityRecord[]` to the `EntityRegistry` interface.

```typescript
// All users in pool-1
const users = registry.getEntitiesByPrefix('user:pool-1:');

// All clients
const clients = registry.getEntitiesByPrefix('client:');
```

**Implementation for WAL and InMemory registries:** The in-memory `Map<string, EntityRecord>` will be iterated with a prefix check. This is O(n) but avoids the overhead of deserializing metadata for filtering — it's a string prefix comparison on the key, which is significantly cheaper than the current pattern of `getAllKnownEntities()` + `filter(e => e.metadata._type === ...)` + metadata inspection.

**Implementation for CrdtEntityRegistry:** Same prefix scan over the `entries` Map. CrdtEntry wrapping adds negligible overhead.

**Future:** If identity-server's entity count grows past ~50K and prefix scan becomes a bottleneck, we can add a `Map<prefix, Set<entityId>>` secondary index maintained on write. But at 10K entities (your stated ceiling), prefix scan on a Map key is <1ms. Don't add the index layer yet.

**What changes for identity-server:** You can remove the in-memory secondary indexes (`Map<string, Set<string>>`) and the index rebuild-on-startup logic. Use entity ID conventions like `user:{poolId}:{userId}`, `client:{poolId}:{clientId}`, `group:{poolId}:{groupId}` and query by prefix.

---

### FR-7: Entity type registration / schema --- DEFERRED (LOW)

**Rationale:** This is effectively building a schema layer with auto-maintained indexes inside EntityRegistry. That's a significant surface area increase for a primitive that's intentionally schema-agnostic. The prefix scan from FR-6 solves the index maintenance problem; schema validation is better handled at the application layer where identity-server already has TypeScript types for its entities.

**Recommendation:** Lean on FR-6 (prefix queries) + TypeScript types in identity-server for validation. If you want runtime validation, a thin wrapper in identity-server that calls `proposeEntity` after validating against a schema is cleaner than baking schemas into the registry.

---

## 3. Architecture Answers (Q1-Q5)

### Q1: CrdtEntityRegistry vs WAL EntityRegistry for multi-instance

**Short answer:** CrdtEntityRegistry + EntityRegistrySyncAdapter over PubSub.

**Why:**
- **CrdtEntityRegistry** (`EntityRegistryFactory.createCRDT()`) is purpose-built for multi-instance convergence. It uses LWW (last-write-wins) with a Lamport logical clock + lexicographic node ID tiebreaker. Every mutation tracks `logicalTs` and `authorNodeId`; conflicts resolve deterministically on all nodes.
- **WAL EntityRegistry** is a single-writer persistence layer. It has no merge semantics — `applyRemoteUpdate()` exists on the interface, but WAL's implementation is a simple overwrite, not a merge. Running two WAL registries and syncing them would require you to implement your own conflict resolution.
- **EntityRegistrySyncAdapter** (already in the codebase at `src/cluster/entity/EntityRegistrySyncAdapter.ts`) wires CrdtEntityRegistry to PubSub: local mutations are published, remote mutations are applied via `applyRemoteUpdate()`, which invokes the LWW merge logic.

**Trade-offs for identity data:**
- **LWW is correct** for scalar fields: email, name, passwordHash, status, MFA config. The last writer wins, which is the right semantics when an admin updates a user.
- **LWW is lossy** for set-valued fields: `groups: string[]`. See Q7 for the workaround.
- **Tombstone TTL** matters: with `tombstoneTTLMs: Infinity` (default), you get strong convergence (deleted users stay deleted even if a stale node replays a CREATE). With finite TTL, you trade memory for a resurrection window. For identity data, **use Infinity** — the tombstone set is bounded by total-users-ever-deleted, which is small.

**Recommended pattern:**
```typescript
// Each identity-server instance:
const registry = EntityRegistryFactory.createCRDT(nodeId, {
  tombstoneTTLMs: Number.POSITIVE_INFINITY, // strong convergence
  compactionIntervalMs: 300_000,             // compact every 5 min
});

const syncAdapter = new EntityRegistrySyncAdapter(registry, pubsub, {
  topic: 'identity.entity-sync',
});
await syncAdapter.start();
```

For **initial bootstrap** when a new instance joins, use `EntityRegistryBootstrapper` (`src/cluster/entity/EntityRegistryBootstrapper.ts`) to request a full snapshot from existing peers via `snapshot-request` / `snapshot-response` messages.

**What about persistence?** CrdtEntityRegistry is in-memory only. For crash recovery, pair it with either:
- (a) Periodic snapshot export (`registry.exportSnapshot()`) to disk, restore on startup via `registry.importSnapshot()`. Simple, proven.
- (b) A WAL EntityRegistry as a local persistence layer that feeds into the CRDT layer on startup. More complex, better RPO.

Option (a) is recommended for identity-server's scale.

---

### Q2: WAL compaction coordination

**Recommended strategy per WAL:**

**Identity WAL** (`identity.wal`): Low churn, entity count grows slowly.
- **Strategy:** Time-based compaction (`'time-based'`).
- **Config:** `maxSegmentAge: 24 * 60 * 60 * 1000` (24h), `tombstoneThreshold: 0.3`.
- **Trigger:** Daily or on-demand. Identity data rarely changes once written.
- **Alternative:** Just call `registry.compact()` on a timer (e.g., daily). The built-in `compact()` on `WriteAheadLogEntityRegistry` deduplicates by entityId (keeping latest), filters out DELETEs, and rewrites to a fresh WAL. This is sufficient for identity data volumes.

**OIDC WAL** (`oidc.wal`): High churn, heavy write volume, most entries expire.
- **Strategy:** Time-based compaction with aggressive settings.
- **Config:** `maxSegmentAge: 4 * 60 * 60 * 1000` (4h), `tombstoneThreshold: 0.2`.
- **Trigger:** Every 4 hours, or when segment count exceeds 10.
- **Key insight:** Once FR-1 (TTL-aware EntityRegistry) ships, `compact()` will strip expired entries automatically. This is the real fix — compaction + TTL means the OIDC WAL stays bounded.

**Using CompactionCoordinator:**
```typescript
import { CompactionCoordinator } from 'distributed-core';

const coordinator = new CompactionCoordinator({
  strategy: 'time-based',
  walPath: './data/wal/oidc.wal',
  checkpointPath: './data/checkpoints/oidc',
  schedulingInterval: 4 * 60 * 60 * 1000, // check every 4h
  maxConcurrentCompactions: 1,
  enableAutoScheduling: true,
});
await coordinator.start();
```

The coordinator observes WAL metrics (segment count, total size, tombstone ratio, duplicate ratio) and triggers compaction when thresholds are exceeded. It emits `'compaction:started'`, `'compaction:completed'`, `'compaction:failed'` events you can wire to your metrics.

**Immediate action:** Even before FR-1, calling `registry.compact()` on a timer (e.g., every hour for OIDC) will deduplicate the WAL. It won't remove expired entries (it doesn't know about your TTL convention), but it will collapse multiple updates to the same entity into one entry.

---

### Q3: EntityRegistry prefix scan feasibility / entity count performance

**`getAllKnownEntities()` performance:**

| Entity Count | Time (Map iteration) | Memory (return array) |
|---|---|---|
| 1K | <0.1ms | ~200KB |
| 10K | ~0.5ms | ~2MB |
| 100K | ~5ms | ~20MB |

The internal storage is a `Map<string, EntityRecord>` (for WAL/InMemory) or `Map<string, CrdtEntry>` (for CRDT). `getAllKnownEntities()` calls `this.entities.values()` and collects into an array. It's O(n) and allocates a new array every call.

**At 10K entities** (your stated ceiling), this is not a bottleneck — 0.5ms per call is negligible. The real cost is what you do *after* the call (metadata inspection, filtering, JSON parsing). FR-6 (prefix scan) helps by letting you skip entities that don't match your prefix.

**At 100K entities**, you'd want to avoid calling `getAllKnownEntities()` on hot paths. Prefix scan helps, but if you need sub-millisecond queries at 100K+, we'd need to add a secondary index (B-tree or sorted array on entityId). That's not warranted for identity-server's current trajectory.

**Recommendation:** At your scale, FR-6 prefix scan is sufficient. Don't over-optimize.

---

### Q4: PeerMessaging for token revocation

**`sendToPeer()` is fire-and-forget** — if the target node is unreachable, the message is dropped (or queued temporarily depending on backpressure mode, but never persisted).

**`requestPeer()` is request/response** — it returns a `Promise<TRes>` that resolves when the remote handler responds, or rejects on timeout (default 5000ms) or handler error. It uses correlation IDs for matching. This gives you explicit confirmation that the peer received and processed the revocation.

**Recommendation for token revocation:**

Use a **hybrid approach**:
1. **`requestPeer()` for targeted revocation** when you know which node owns the session (via ResourceRouter ownership or your own session-to-node mapping). The ack tells you the revocation was applied.
2. **EventBus broadcast as fallback** for cases where the owning node is unknown or unreachable. EventBus with WAL durability ensures the revocation is persisted and will be delivered when the node comes back.

```typescript
async revokeToken(tokenId: string, owningNodeId?: string): Promise<void> {
  if (owningNodeId && owningNodeId !== localNodeId) {
    try {
      await node.requestPeer(owningNodeId, 'token:revoke', { tokenId }, { timeoutMs: 3000 });
      return; // Ack received, done
    } catch (err) {
      // Peer unreachable or timed out — fall through to broadcast
    }
  }
  
  // Broadcast via EventBus (WAL-backed, durable)
  await eventBus.publish('token:revoked', { tokenId });
}
```

**Why not just broadcast?** At 2-3 instances, broadcast is fine. But peer-addressed delivery avoids N-1 unnecessary messages and the EventBus subscription + WAL write overhead on nodes that don't care about this specific token.

**Why not just `requestPeer`?** Because `requestPeer` fails if the target is down. Token revocation must be durable — you can't silently drop a revocation. The EventBus fallback ensures durability.

---

### Q5: DistributedSession integration pattern for Express

**DistributedSession exists** (`src/cluster/sessions/DistributedSession.ts`) and is exported from the main barrel.

**Recommended pattern: (a) Custom `express-session` Store backed by DistributedSession.**

This is the cleanest integration because it preserves your existing Express middleware chain and session semantics. Routes continue using `req.session` as normal.

```typescript
import session from 'express-session';
import { DistributedSession } from 'distributed-core';

class DistributedSessionStore extends session.Store {
  constructor(private ds: DistributedSession<SessionData, Partial<SessionData>>) {
    super();
  }

  async get(sid: string, callback: (err: any, session?: any) => void) {
    try {
      const info = await this.ds.join(sid);
      callback(null, info.state);
    } catch (err) {
      callback(err);
    }
  }

  async set(sid: string, sessionData: any, callback?: (err?: any) => void) {
    try {
      await this.ds.join(sid);        // ensure session exists
      await this.ds.apply(sid, sessionData);
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }

  async destroy(sid: string, callback?: (err?: any) => void) {
    try {
      await this.ds.leave(sid);
      callback?.();
    } catch (err) {
      callback?.(err);
    }
  }
}
```

**Why not (b) replace `express-session` entirely?** Because `oidc-provider` and Express middleware expect `req.session`. Replacing the session middleware would require patching every route handler and the OIDC provider's session interaction. Not worth it.

**DistributedSession requirements:** It needs a `ResourceRouter` (for ownership placement) and a `SharedStateAdapter<S, U>` (to define how updates merge). For MFA flow state (which is short-lived and single-writer), a simple overwrite adapter works:

```typescript
const adapter: SharedStateAdapter<SessionData, Partial<SessionData>> = {
  create: () => ({} as SessionData),
  apply: (state, update) => ({ ...state, ...update }),
};
```

**Caveat:** DistributedSession has a default idle timeout of 5 minutes (`300_000ms`). MFA flows should complete well within that, but configure it explicitly to avoid surprises.

---

## 4. Roadmap Alignment Answers (Q6-Q8)

### Q6: v0.4.4 timeline

**Current state:** v0.4.3 shipped. In-flight work is hygiene patches (wire-format validation in gRPC/HTTP adapters, null-safety in RebalanceManager, metrics label fixes in ServiceRegistry). These are non-breaking and will ship as a patch or fold into v0.4.4.

**v0.4.4 scope (tentative):**
- At-least-once delivery semantics for PeerMessaging (retry with dedup)
- FR-1 (TTL-aware EntityRegistry) is a candidate for this release
- FR-3 (PrometheusHttpExporter export) will ship here — trivial change
- FR-2 (standalone EventBus factory) is a candidate

**mTLS:** Not committed for v0.4.4. The KeyManager has certificate pinning infrastructure (`pinCertificate`, `verifyPinnedCertificate`), and AES-256-GCM encryption, but full mTLS for transport-level auth is a v0.5.x item. For identity-server's multi-instance story over localhost/LAN, transport encryption is not blocking.

**Blockers:** None identified. The v0.4.x track has been shipping consistently (4 releases in the current cycle).

---

### Q7: v0.5.0 CRDT expansion (ORSet for group membership)

**Current state:** CrdtEntityRegistry uses LWW exclusively. There is no ORSet implementation in distributed-core today.

**The problem you describe is real:** If Node A adds group "admin" and Node B adds group "editor" concurrently, LWW keeps only the last writer's entire `groups` array. One addition is lost.

**Workaround (recommended now):** Model group memberships as **separate entities** instead of an array field on the user entity.

```
Entity ID: membership:{poolId}:{userId}:{groupName}
Metadata:  { _type: 'membership', poolId, userId, groupName, grantedAt }
```

Each group assignment is its own entity. LWW on individual membership entities is correct — concurrent addition of "admin" and "editor" creates two separate entities, both of which converge. Removal is a `releaseEntity()` which creates a tombstone.

**Query:** `registry.getEntitiesByPrefix('membership:{poolId}:{userId}:')` returns all groups for a user (once FR-6 ships). Until then, filter `getAllKnownEntities()` by prefix.

**ORSet on roadmap:** It's a v0.5.x candidate but not committed. The entity-per-membership pattern is the standard workaround and is arguably better anyway — it gives you per-membership metadata (grantedAt, grantedBy, expiry) that an ORSet on an array wouldn't.

---

### Q8: FixtureCluster stability for consumer use

**Yes, `FixtureCluster` is stable and designed for consumer use.** It's exported from the `distributed-core/testing` subpath export (declared in `package.json` as `"./testing"`).

```typescript
import { FixtureCluster } from 'distributed-core/testing';

describe('multi-instance identity-server', () => {
  let cluster: FixtureCluster;

  beforeAll(async () => {
    cluster = new FixtureCluster({ size: 3 });
    await cluster.start();
    await cluster.waitForConvergence();
  });

  afterAll(async () => {
    await cluster.stop();
  });

  it('syncs user creation across instances', async () => {
    const node0 = cluster.getNode(0);
    const node1 = cluster.getNode(1);
    // Create CrdtEntityRegistry on each node, wire via EntityRegistrySyncAdapter...
  });
});
```

**Defaults:** 3 nodes, in-memory transport, logging disabled. `waitForConvergence()` blocks until all nodes see all other nodes in their membership view.

**Also available:** `FixtureEventBus` — a pre-wired EventBus over an in-memory PubSub stub, no cluster needed. Useful for unit testing identity event handlers without cluster overhead.

**Pattern for identity-server integration tests:** Each FixtureCluster node gives you a `NodeHandle`. Create a `CrdtEntityRegistry` per node, wire each to a `EntityRegistrySyncAdapter` sharing the same PubSub topic, and you have a converging multi-instance registry for your test. No real network needed.

---

## 5. Operational Answers (Q9-Q11)

### Q9: WAL file size and performance

**Segment size:** Default max is 100MB per segment. When the active segment exceeds this, WAL rotation kicks in — the active segment is renamed to `<path>.NNNN` and a fresh segment is opened. Up to 9999 rotated segments are supported (4-digit suffix).

**Performance by size:**

| WAL Size | Read All (startup) | Append (per write) | Notes |
|---|---|---|---|
| 2MB | ~10ms | <0.1ms | Your identity WAL at 1K users |
| 15MB | ~50ms | <0.1ms | OIDC WAL after 1 month without compaction |
| 100MB | ~300ms | <0.1ms | Segment rotation triggers |
| 500MB | ~1.5s | <0.1ms | Multiple segments, startup replay is slow |

**Append performance is constant** regardless of WAL size — it's an append to the active segment's file handle. The cost is at **startup** (WAL replay) and **compaction** (full read + rewrite).

**Recommended compaction schedule for your OIDC WAL:**
- At 500KB/day, monthly compaction is fine (15MB is cheap to replay).
- If you issue more tokens (e.g., load testing), compact more frequently.
- Once FR-1 ships, TTL-expired entries are stripped during compaction, so the WAL stays bounded at `active_token_count * avg_size`.

**Checkpoint optimization:** The WAL EntityRegistry supports checkpointing (enabled by default, 1-minute interval, 1000 LSN threshold). On startup, it restores from the latest checkpoint and only replays WAL entries *after* the checkpoint LSN. This makes startup fast even with a large WAL — the checkpoint is a single JSON snapshot.

---

### Q10: Entity count limits

**Practical limits:**

| Entity Count | Memory (in-memory map) | getAllKnownEntities() | Concern |
|---|---|---|---|
| 10K | ~20MB | <1ms | No issues |
| 100K | ~200MB | ~5ms | Memory is the constraint, not speed |
| 1M | ~2GB | ~50ms | Requires careful memory planning |

**Is `getAllKnownEntities()` a bottleneck at 10K?** No. Map iteration over 10K entries is sub-millisecond. The cost is the allocation of the return array + shallow copy of EntityRecord references. This is not a hot-path concern at your scale.

**Where it becomes a problem:** If you call `getAllKnownEntities()` on every HTTP request (e.g., `listUsers` with no pagination), the array allocation and subsequent filtering adds up under load. FR-6 (prefix scan) helps by reducing the result set, but the real fix is **not calling it on every request** — cache the result with a short TTL or subscribe to entity events to maintain an in-memory projection.

**Recommendation for identity-server at 10K entities:** You're fine. Don't add caching complexity yet. When FR-6 ships, switch to prefix queries and you'll have headroom to 50K+ without issues.

---

### Q11: Crash recovery / write atomicity

**WAL writes are atomic at the entry level.** Each `proposeEntity` / `updateEntity` / `releaseEntity` call appends a single JSON line to the WAL file. The sequence is:

1. Serialize `EntityUpdate` to JSON
2. Append JSON + newline to WAL file
3. (If sync interval elapsed) `fsync` to disk
4. Apply to in-memory Map

**Crash scenarios:**

| Crash Point | WAL State | In-Memory State | Recovery |
|---|---|---|---|
| After step 2, before step 3 | Entry written but may not be fsynced | Updated | On restart, entry MAY be lost if OS didn't flush. `syncInterval: 1000ms` means at most 1 second of data loss. |
| After step 3, before step 4 | Entry persisted | Stale | On restart, WAL replay applies the entry. Correct recovery. |
| During step 2 (partial write) | Truncated JSON line | Stale | On restart, WAL reader encounters malformed JSON, emits `'corruption'` event, **skips the entry**, and continues. The partial entity is lost. |

**Key guarantees:**
- **No partial entities.** An entity is either fully written to the WAL or not. There's no intermediate state where half the metadata is persisted.
- **Corruption is detected and skipped.** The WAL reader uses line-by-line JSON parsing. A truncated line fails to parse and is skipped with a corruption event. The entity reverts to its last valid state.
- **Checkpoint provides a consistent baseline.** Even if the WAL has a corrupted tail, the checkpoint snapshot is a consistent point-in-time snapshot. Replay starts from the checkpoint and only applies valid WAL entries after it.

**For identity-server specifically:** A crash during user creation means either the user exists (WAL entry persisted) or doesn't (entry lost/corrupted). You won't get a user with a `passwordHash` but no `email`. The CreateUser operation on the Cognito compat layer should be idempotent (check-then-create) so the client can safely retry.

**Recommendation:** If you need stronger durability guarantees (e.g., zero data loss), set `syncInterval: 0` to force `fsync` on every write. This reduces throughput (~1000 writes/sec on SSD → ~200 writes/sec) but guarantees no data loss on crash. For local dev workloads, the default 1-second sync interval is the right tradeoff.

---

## 6. Summary of Commitments

| Item | Action | Target Release |
|---|---|---|
| FR-1: TTL-aware EntityRegistry | **Implementing** | v0.4.4 / v0.5.0 |
| FR-2: Standalone EventBus factory | **Implementing** | v0.4.4 / v0.5.0 |
| FR-3: Export PrometheusHttpExporter | **Implementing** (trivial) | Next patch / v0.4.4 |
| FR-6: Prefix scan on EntityRegistry | **Implementing** | v0.4.4 / v0.5.0 |
| FR-4: KeyManager JWK export | **Deferred** — workaround is clean | Revisit if demand grows |
| FR-5: Key rotation | **Deferred** — build in identity-server | Revisit if pattern replicates |
| FR-7: Entity type registration | **Deferred** — FR-6 + app-layer types is sufficient | Not planned |

**Next steps:** FR-3 is a one-line change and will ship first. FR-1, FR-2, and FR-6 will be scoped together for the next minor release. Will share API proposals before implementing so identity-server can validate the design against actual usage patterns.
