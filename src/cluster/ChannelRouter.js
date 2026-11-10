'use strict';

const http = require('http');

/**
 * ChannelRouter — IVS-parity channel routing primitive.
 *
 * Wraps two dcore primitives:
 *   1. `ResourceRouter` (over `CrdtEntityRegistry`) — the canonical "who owns
 *      channel ARN X" entity registry. Already used by ChannelOwnershipRouter
 *      and the AutoReclaimPolicy / failure-detector wiring in ClusterAdapter.
 *   2. distributed-core's `FencedLease` (via `FencedLeaseStore`) — a
 *      per-channel ownership lease with a monotonic fencing token. The lease
 *      guards the entity-registry claim: this pod answers `owned: true` only
 *      while it holds a LIVE lease, and every ownership-guarded write (local
 *      producer creation, mesh pipe produce on peers) carries the token so a
 *      stale owner's writes are rejected (`checkWrite`, `isCurrentToken`).
 *      Operators can read the owner with
 *      `redis-cli get lvs:lock:channel-owner:<arn>` and the token counter
 *      at `…:<arn>:fence`. (lane V1, replaces the unfenced LeasedKVLock +
 *      hand-rolled RedisLeaseStore.)
 *
 * Public consumers:
 *   - `GET /api/route/:arn`     — returns the WHIP/WHEP/WS URLs + ICE TCP
 *     address for the owning pod, so a gateway can 307 the client straight
 *     to the right pod without going through the SFU.
 *   - `GET /api/cluster/topology` — returns the alive-membership view with
 *     each pod's browserUrl + iceTcpAddress + ownedChannel count so
 *     orchestration tooling can render a placement diagram.
 *   - SFU internals — `claim(arn)` from the channel-create path so a new
 *     channel binds to its initial pod; `releaseAll()` from preStop so
 *     peers re-route immediately on rolling restart.
 *
 * Per-channel metadata propagation: each pod stamps its `browserUrl` and
 * `iceTcpAddress` into `cluster.localMetadata.tags` at boot. Those tags ride
 * the gossip envelope (`NodeInfo.metadata.tags`) so the owner-resolution path
 * can format URLs without an extra HTTP probe — `resolveRoute(arn)` reads
 * them straight off the membership table.
 *
 * Lease lifecycle: `claim()` acquires a FencedLease (single-flight per arn
 * inside this process); on success the lease + its fencing token are
 * recorded in the per-ARN map. When the lease fences (renewal refused or
 * late, Redis gone) we drop the claim, release the registry handle and emit
 * `ownershipLost` — the lease never revives; the next claim() takes a new
 * lease with a larger token. `release(arn)` and `releaseAll()` invert the
 * bring-up symmetrically.
 *
 * @see src/cluster/FencedLeaseStore.js for the lease store.
 */

const { EventEmitter } = require('events');
const { RedisRateLimitStore } = require('distributed-core');
const FencedLeaseStore = require('./FencedLeaseStore');
const { composeLoadScore, pickLeastLoadedPeer } = require('./placement');
const buildPlacementRegistry = require('./strategies/registry');
const { ownerString: roomOwnerString } = require('./strategies/room-affine');
const {
  MAX_PLACEMENT_HOPS,
  REDIRECT_MARGIN,
  PLACEMENT_HOP_HEADER,
} = require('../utils/constants');
const interPodHop = require('./interPodHop');

// Anti-stampede claim-window: cap concurrent placement redirects to a
// single target per 10s window. Above this, the local pod claims (which
// serializes via the lease race). See _checkClaimWindow.
const MAX_INFLIGHT_CLAIMS = 8;

/**
 * Adapter: bridge node-redis v4 named-arg `eval` signature to the
 * ioredis positional-arg signature that `RedisRateLimitStore` expects.
 *
 * node-redis v4:  client.eval(script, { keys, arguments })
 * ioredis / dcore: client.eval(script, numKeys, ...args)
 *
 * Pattern mirrors `src/services/quotaEnforcer.js:153-163`.
 *
 * @param {object} nodeRedisClient  node-redis v4 client instance
 * @returns {{ eval: Function, del: Function }}
 */
function makeRateLimitClient(nodeRedisClient) {
  return {
    eval(script, numKeys, ...args) {
      const keys = args.slice(0, numKeys);
      const arguments_ = args.slice(numKeys).map(String);
      return nodeRedisClient.eval(script, { keys, arguments: arguments_ });
    },
    del(key) {
      return nodeRedisClient.del(key);
    },
  };
}

// Score units to subtract from `selfScore` per current room-mate
// (capped at 8 mates). ~1.5× CHANNEL_WEIGHT — meaningful pull but
// yields to genuine CPU/bandwidth pressure via REDIRECT_MARGIN.
const AFFINITY_BONUS = 7500;

const DEFAULT_LEASE_TTL_MS = 30000;
const RESOURCE_PREFIX = 'channels:';
// Namespace the lease key prefix away from `channel:*` because
// `src/services/channelStore.js:145` does `KEYS 'channel:*'` and the
// previous `channel:owner:*` prefix matched both patterns, causing the
// channel-list endpoint to try HGETALL on string-typed lease keys
// (WRONGTYPE error on the channels list).
const LEASE_KEY_PREFIX = 'lvs:lock:channel-owner:';
// ADR-003 Phase 2 — room-affinity lease prefix. Same Redis client,
// different namespace from the channel-owner lease. See ADR-003 Redis
// schema and src/cluster/strategies/room-affine.js for the owner-string
// encoding (`<nodeId>|<roomId>`).
const ROOM_LEASE_KEY_PREFIX = 'lvs:lock:room-owner:';

/**
 * @typedef {object} RouteResponse
 * @property {string} arn
 * @property {string} ownerNodeId
 * @property {string} whipUrl
 * @property {string} whepUrl
 * @property {string} wsUrl
 * @property {string} iceTcpAddress
 * @property {string} claimedAt        - ISO8601
 * @property {string} leaseExpiresAt   - ISO8601
 * @property {string} etag             - `<nodeId>:<entityVersion>`
 */

/**
 * @typedef {object} TopologyNode
 * @property {string} id               - alias for nodeId (new shape)
 * @property {string} nodeId
 * @property {string} role             - 'sfu' default; surfaced from gossip
 *                                       metadata.tags.role when present.
 * @property {string} status           - 'ALIVE' | 'SUSPECT' | 'DEAD' | …
 * @property {string} browserUrl
 * @property {string} iceTcpAddress
 * @property {number} ownedChannels    - channels for which this node is the
 *                                       entity-registry owner.
 * @property {number} activeChannels   - channels with >0 local consumer
 *                                       transports on this node.
 * @property {number} localConsumers   - total consumer transports on this node.
 * @property {number} localProducers   - total local-origin producers on this
 *                                       node.
 * @property {number} pipedProducers   - total piped-in producers on this node.
 * @property {number} pipeCount        - number of cross-pod pipe transports.
 * @property {number} egressBps        - from peerLoadGossip; 0 when unavailable.
 * @property {number} cpuPct           - from peerLoadGossip; 0 when unavailable.
 */

/**
 * @typedef {object} TopologyArnEntry
 * @property {string} arnHash          - sha256(arn).slice(0, 8) — the raw arn
 *                                       is intentionally NOT exposed through
 *                                       the topology API.
 * @property {Object.<string, number>} localConsumersByNode
 *                                     - nodeId → consumer-transport count.
 *                                       Populated only for the responding
 *                                       pod until cross-pod per-arn gossip
 *                                       is wired (placeholder for C2's
 *                                       `sfu_session_consumers_per_pod`
 *                                       gauge).
 */

/**
 * @typedef {object} TopologyResponse
 * @property {TopologyNode[]} nodes
 * @property {TopologyArnEntry[]} perArn
 *                                     - top-K most-active arns observed on
 *                                       this pod (K = 100). Sorted by local
 *                                       consumer count, descending.
 * @property {string} etag
 */

class ChannelRouter extends EventEmitter {
  /**
   * @param {object} deps
   * @param {object} deps.cluster          - dcore Cluster facade
   *                                         (`clusterAdapter.cluster`).
   * @param {object} [deps.leaseStore]     - pre-built FencedLeaseStore; tests use this
   *                                         to inject an in-memory fake.
   * @param {object} [deps.redisClient]    - node-redis v4 client used to build
   *                                         the default FencedLeaseStore when
   *                                         `leaseStore` is not provided.
   * @param {string} deps.nodeId           - local node identifier (matches
   *                                         clusterManager.localNodeId).
   * @param {string} [deps.browserUrl]     - this pod's externally-reachable
   *                                         HTTP origin (`http://host:port`).
   *                                         From `LVS_BROWSER_URL`.
   * @param {string} [deps.iceTcpAddress]  - this pod's externally-reachable
   *                                         ICE TCP `host:port`. From
   *                                         `LVS_BROWSER_ICE_TCP`.
   * @param {number} [deps.ttlMs=30000]    - per-channel lease TTL.
   * @param {object} [deps.logger]         - pino-shaped logger; defaults to
   *                                         child of the shared `log` module
   *                                         with `subsystem: 'channel-router'`.
   * @param {object} [deps.peerLoadGossip] - PeerLoadGossip instance. Optional:
   *                                         when present, getTopology()
   *                                         enriches each node with
   *                                         egressBps/cpuPct/localConsumers/
   *                                         localProducers/pipedProducers/
   *                                         pipeCount/activeChannels read
   *                                         from the gossip cache (cached
   *                                         5s to keep the endpoint <100ms).
   * @param {object} [deps.roomManager]    - RoomManager. Optional: when
   *                                         present, getTopology()'s perArn
   *                                         block enumerates locally-active
   *                                         rooms.
   * @param {object} [deps.transportManager] - TransportManager. Optional:
   *                                         when present, getTopology()'s
   *                                         perArn block counts local
   *                                         consumer transports per arn and
   *                                         the local node's own fields are
   *                                         computed live (rather than
   *                                         waiting for the next gossip
   *                                         tick).
   * @param {string} [deps.role='sfu']     - this pod's advertised role. Used
   *                                         as the `role` field for the
   *                                         local node when gossip metadata
   *                                         doesn't carry one.
   */
  constructor(deps = {}) {
    super();
    if (!deps.cluster) throw new Error('ChannelRouter requires a cluster');
    if (!deps.nodeId) throw new Error('ChannelRouter requires a nodeId');

    this.cluster = deps.cluster;
    this.router = deps.cluster.router;
    this.clusterManager = deps.cluster.clusterManager;
    this.nodeId = deps.nodeId;
    this.browserUrl = deps.browserUrl || '';
    this.iceTcpAddress = deps.iceTcpAddress || '';
    this.ttlMs = deps.ttlMs || DEFAULT_LEASE_TTL_MS;
    this.logger = deps.logger
      || require('../log').child({ subsystem: 'channel-router' });

    // Optional enrichment deps for getTopology(). All four may be wired
    // post-construction via `setEnrichmentDeps(...)` — peerLoadGossip is
    // built after ChannelRouter in src/app.js, so the constructor stays
    // backwards-compatible (existing tests pass `{ cluster, nodeId, ... }`
    // only).
    this.peerLoadGossip = deps.peerLoadGossip || null;
    this.roomManager = deps.roomManager || null;
    this.transportManager = deps.transportManager || null;
    this.role = deps.role || 'sfu';

    // 5s cache for the topology response. The expensive piece is
    // peerLoadGossip.getPeerLoadMap() which does a Redis KEYS scan +
    // per-key hGetAll (O(pods) round-trips). At a 1s dashboard poll
    // cadence with a 5s cache, Redis sees one fan-out per 5s rather
    // than per request, keeping endpoint latency <100ms even at >100
    // pods. The cache key is (etag) — if ownership churn invalidates
    // the etag we rebuild from fresh data on the next call.
    this._topologyCache = null;
    this._topologyCacheTtlMs = 5000;

    // Fenced channel-owner lease store. Tests inject `deps.leaseStore`
    // (a FencedLeaseStore over an in-memory Redis port); production builds
    // one over the node-redis client.
    if (deps.leaseStore) {
      this._leaseStore = deps.leaseStore;
    } else if (deps.redisClient) {
      this._leaseStore = new FencedLeaseStore({
        client: deps.redisClient,
        keyPrefix: LEASE_KEY_PREFIX,
        leaseMs: this.ttlMs,
        logger: this.logger,
      });
    } else {
      this._leaseStore = null;
    }

    // (no _redisClient field — anti-stampede path uses _claimWindowStore)

    /**
     * arn → { lease, token, owner, claimedAt }. `lease`/`token` are null
     * only when no lease store is configured (single-node dev rigs).
     * @type {Map<string, { lease: object|null, token: number|null, owner: string|null, claimedAt: number }>}
     */
    this._claims = new Map();
    // arn → in-flight claim promise (single-flight per arn in this process).
    this._claiming = new Map();
    // arn → token of a lease that FENCED while this pod held it. Until this
    // pod claims the channel again (new lease, larger token) or releases it,
    // checkWrite() refuses every write for the arn: a fenced owner must not
    // keep acting just because its claim entry is gone.
    this._fencedClaims = new Map();

    // ── ADR-003 Phase 2 — room-affinity lease + strategy pipeline ─────
    // Second FencedLeaseStore instance uses the SAME redis client with a
    // different key prefix (per Phase-2 audit agent 2). Either passed
    // explicitly via deps.roomLeaseStore (tests), or auto-constructed
    // from deps.redisClient. When null, room-affine strategy is dropped
    // from the pipeline and the registry runs load-aware only.
    if (deps.roomLeaseStore) {
      this._roomLeaseStore = deps.roomLeaseStore;
    } else if (deps.redisClient) {
      this._roomLeaseStore = new FencedLeaseStore({
        client: deps.redisClient,
        keyPrefix: ROOM_LEASE_KEY_PREFIX,
        leaseMs: this.ttlMs,
        logger: this.logger,
      });
    } else {
      this._roomLeaseStore = null;
    }

    // Anti-stampede token-bucket (ADR-003 Phase 2 / hub#68 migration).
    // Accepts an explicit `deps.claimWindowStore` so tests can inject
    // `InMemoryRateLimitStore` without a real Redis client. In production,
    // auto-constructed from deps.redisClient via the node-redis v4 →
    // ioredis positional-arg adapter (makeRateLimitClient).
    //
    // Bucket semantics that match the old INCR+EXPIRE window:
    //   capacity      = MAX_INFLIGHT_CLAIMS = 8
    //   refillRate    = 8 / 10 = 0.8 tokens/s  (8 tokens per 10s window)
    //   maxBurstSeconds = 10  (so maxTokens = min(8, 0.8*10) = 8)
    //   keyPrefix     = 'lvs:rl:claim-window'  (new namespace; old
    //                   'placement-claim-window:*' INCR keys expire
    //                   naturally during rolling deploy — no collision)
    if (deps.claimWindowStore) {
      this._claimWindowStore = deps.claimWindowStore;
    } else if (deps.redisClient) {
      this._claimWindowStore = new RedisRateLimitStore({
        client: makeRateLimitClient(deps.redisClient),
        capacity: MAX_INFLIGHT_CLAIMS,
        refillRate: MAX_INFLIGHT_CLAIMS / 10,
        maxBurstSeconds: 10,
        keyPrefix: 'lvs:rl:claim-window',
      });
    } else {
      this._claimWindowStore = null;
    }

    /**
     * arn → { lease, claimedAt } — the room-affinity lease this pod
     * holds. Distinct from `_claims` which tracks the channel-owner
     * lease; the two coexist for the same arn during steady state but
     * are released independently (Phase-2 audit agent 4 / 10).
     * @type {Map<string, { lease: object, claimedAt: number }>}
     */
    this._roomClaims = new Map();

    // Strategy registry. Built once at construction with the baked-in
    // default pipeline ['room-affine', 'load-aware']. Pipeline is
    // read-only after construction (no register() runtime mutation).
    this._placementRegistry = buildPlacementRegistry({
      roomLeaseStore: this._roomLeaseStore,
      affinityBonus: deps.affinityBonus != null ? deps.affinityBonus : AFFINITY_BONUS,
      redirectMargin: REDIRECT_MARGIN,
      logger: this.logger,
      metricsHooks: deps.placementMetricsHooks || {
        onDecision: ({ outcome, durationMs, arn }) => {
          try {
            const cm = require('../observability/cluster-metrics');
            if (typeof cm.observePlacementDecision === 'function') {
              cm.observePlacementDecision({ nodeId: this.nodeId, outcome, durationMs });
            }
          } catch (_) { /* metrics best-effort */ }
        },
      },
    });
  }

  // ── public API ──────────────────────────────────────────────────────────

  /**
   * Attempt to become owner of `arn`. Idempotent — if we already own it,
   * returns immediately. If a remote pod owns it, returns `owned: false`
   * with the foreign owner's nodeId.
   *
   * Placement-aware redirect (D1 / hub#1365): when LVS_PLACEMENT_AWARE_CLAIM
   * is on AND `hopCount === 0`, the method consults peerLoadGossip BEFORE
   * racing the Redis lease. If a peer is materially less loaded (delta >
   * REDIRECT_MARGIN), we return `{ owned: false, redirect: <bestNodeId> }`
   * so the WHIP handler proxies the SDP exchange to that peer rather than
   * squatting locally. On `hopCount >= 1` the placement step is skipped
   * to prevent redirect loops between disagreeing pods.
   *
   * @param {string} arn
   * @param {object} [opts]
   * @param {number} [opts.hopCount=0] - count of prior placement hops this
   *                                     claim has been through. Wired by
   *                                     the WHIP handler from the
   *                                     `X-Sfu-Placement-Hop` request
   *                                     header.
   * @param {object} [opts.req]        - inbound Express request (optional).
   *                                     Currently unused; reserved for the
   *                                     admission_pickoff branch (D2) so
   *                                     the helper can read req-scoped
   *                                     admission-gate state.
   * @returns {Promise<{ owned: boolean, ownerNodeId: string | null, redirect?: string }>}
   */
  /**
   * Resolve the owner for a not-acquired claim attempt. In a single
   * process, two CONCURRENT claims for the same arn race — the loser
   * looks up the owner and finds… this same node (the winner). Treating
   * that as "peer owns it" sends the request into proxyRequestToOwner
   * (self), which refuses with 500. Self-owner is ALWAYS owned:true.
   */
  async _resolveNonOwned(arn) {
    // Our own live lease is the only thing that makes this pod the owner.
    const mine = this._liveClaim(arn);
    if (mine) {
      return { owned: true, ownerNodeId: this.nodeId, fencingToken: mine.token };
    }
    let ownerNodeId = await this.getOwnerNodeId(arn);
    if (ownerNodeId === this.nodeId && this._leaseStore) {
      // The registry still names us but we hold no live lease (it fenced,
      // or a peer won the lease race). Acting on the registry here is the
      // split-brain the fenced lease exists to prevent: drop the stale
      // registry handle and point at whoever holds the lease.
      const resourceId = this._resourceId(arn);
      if (this.router && this.router.isLocal(resourceId)) {
        try { await this.router.release(resourceId); } catch (_) { /* best-effort */ }
      }
      ownerNodeId = await this._leaseOwnerNodeId(arn);
      if (ownerNodeId === this.nodeId) ownerNodeId = null;
      this.logger.warn({ arn, leaseOwner: ownerNodeId }, 'registry names self without a live lease — not owner');
      return { owned: false, ownerNodeId };
    }
    if (ownerNodeId === this.nodeId) {
      // No lease store (single-node dev rig): the registry is the authority.
      this.logger.info({ arn }, 'owner resolution: self — treating as owned');
      return { owned: true, ownerNodeId: this.nodeId, fencingToken: null };
    }
    if (!ownerNodeId && this._leaseStore) {
      // Registry has not caught up yet — the lease names the owner.
      const leaseOwner = await this._leaseOwnerNodeId(arn);
      if (leaseOwner && leaseOwner !== this.nodeId) ownerNodeId = leaseOwner;
    }
    return { owned: false, ownerNodeId };
  }

  /**
   * Single-flight per arn: concurrent claims in this process share one
   * attempt, so two WHIPs racing for the same new channel can never make
   * this pod contend with itself for its own lease.
   */
  async claim(arn, opts = {}) {
    if (!arn || typeof arn !== 'string') {
      throw new Error('ChannelRouter.claim: arn must be a non-empty string');
    }
    const inflight = this._claiming.get(arn);
    if (inflight) return inflight;
    const attempt = this._claimOnce(arn, opts)
      .finally(() => { if (this._claiming.get(arn) === attempt) this._claiming.delete(arn); });
    this._claiming.set(arn, attempt);
    return attempt;
  }

  async _claimOnce(arn, { hopCount = 0, req } = {}) {
    const resourceId = this._resourceId(arn);

    // Fast path: already own it — with a live lease when leases are on.
    const mine = this._liveClaim(arn);
    if (mine) {
      return { owned: true, ownerNodeId: this.nodeId, fencingToken: mine.token };
    }
    if (!this._leaseStore && this.router && this.router.isLocal(resourceId)) {
      return { owned: true, ownerNodeId: this.nodeId, fencingToken: null };
    }

    // Placement-aware redirect (D1). Defensive throughout: any failure in
    // the placement step is treated as "abstain and claim locally," not as
    // a 5xx — placement is an optimization, not a correctness primitive.
    //
    // hop-cap: incoming request with hopCount >= MAX_PLACEMENT_HOPS means
    // we've already been bounced once; force a local claim and tick the
    // loop-avoided counter so operators see when the algorithm is unstable.
    if (hopCount >= MAX_PLACEMENT_HOPS) {
      this._incPlacementMetric('loopAvoided');
      this.logger.info(
        { arn, hopCount, cap: MAX_PLACEMENT_HOPS },
        'placement: hop cap reached — forcing local claim'
      );
    } else if (hopCount === 0) {
      try {
        const redirect = await this._maybePlacementRedirect(arn);
        if (redirect) {
          return redirect; // { owned:false, ownerNodeId:null, redirect:<peer> }
        }
      } catch (err) {
        // Never let placement throw — fall through to legacy path.
        this.logger.warn(
          { arn, err: err && err.message },
          'placement consult failed — falling through to local claim'
        );
      }
    }
    void req;

    // Step 1: acquire the fenced lease. If a peer holds a live lease we lose.
    const owner = this._leaseOwner(arn);
    let acquired = null;
    if (this._leaseStore) {
      try {
        acquired = await this._acquireChannelLease(arn, owner);
      } catch (err) {
        this.logger.warn({ arn, err: err.message }, 'lease acquire failed');
        return this._resolveNonOwned(arn);
      }
      if (!acquired) {
        // Lease contention — either a peer holds it, or our own previous
        // incarnation died with the lease still in Redis (Tilt live-update
        // / SIGKILL). Distinguish by peeking at the current owner:
        //   - non-null ownerNodeId → real peer; back off, let WHIP proxy
        //   - null ownerNodeId → lease held but nobody else claims it → if
        //     the stored owner is OUR owner string it is our own zombie;
        //     releaseIfOwner is a compare-and-DEL that only succeeds when
        //     the stored owner matches our nodeId+arn, so it's a no-op for
        //     any other pod and safe to call. The zombie's fencing token is
        //     still spent: our re-acquire gets a strictly larger one.
        const contested = await this._resolveNonOwned(arn);
        if (contested.owned || contested.ownerNodeId) {
          return contested;
        }
        try {
          await this._leaseStore.releaseIfOwner(arn, owner);
          this.logger.info({ arn }, 'reclaimed stale self-owned lease (previous incarnation)');
        } catch (err) {
          this.logger.warn({ arn, err: err.message }, 'stale-lease reclaim failed');
          return { owned: false, ownerNodeId: null };
        }
        try {
          acquired = await this._acquireChannelLease(arn, owner);
        } catch (err) {
          this.logger.warn({ arn, err: err.message }, 'lease acquire retry failed after self-reclaim');
          return { owned: false, ownerNodeId: null };
        }
        if (!acquired) {
          // Lost the freed lease to a peer.
          return this._resolveNonOwned(arn);
        }
      }
    }

    // Step 2: claim the entity-registry resource so peers observe ownership.
    let handle = null;
    try {
      if (this.router && this.router.isLocal(resourceId)) {
        // A handle left from an earlier (now fenced) tenure — keep it; the
        // new lease and its larger token are what make it ours again.
        const all = typeof this.router.getAllResources === 'function' ? this.router.getAllResources() : [];
        handle = all.find((h) => (h.resourceId || h.entityId) === resourceId) || { version: 0 };
      } else {
        handle = await this.router.claim(resourceId, {
          metadata: { nodeId: this.nodeId, claimedAt: Date.now(), fencingToken: acquired ? acquired.token : null },
        });
      }
    } catch (err) {
      // Already-owned-by-someone: the lease said free but the registry
      // still names a peer (a dead owner's handle not yet orphaned). The
      // lease is the authority — but we cannot serve until the registry
      // agrees, so roll back the lease so we don't squat.
      if (acquired) {
        try { await acquired.lease.release(); } catch (_) { /* best-effort */ }
      }
      const ownerNodeId = await this.getOwnerNodeId(arn);
      if (ownerNodeId && ownerNodeId !== this.nodeId) {
        this.logger.debug({ arn, ownerNodeId, err: err.message }, 'claim conflict — entity owned by peer');
        return { owned: false, ownerNodeId };
      }
      this.logger.warn({ arn, err: err.message }, 'claim failed');
      return { owned: false, ownerNodeId: null };
    }

    if (acquired && !acquired.lease.isLive()) {
      // Fenced while the registry claim was in flight: not ours.
      return this._resolveNonOwned(arn);
    }

    const now = Date.now();
    this._fencedClaims.delete(arn);
    this._claims.set(arn, {
      lease: acquired ? acquired.lease : null,
      token: acquired ? acquired.token : null,
      owner: acquired ? owner : null,
      claimedAt: now,
    });
    this.logger.info({ arn, version: handle.version, fencingToken: acquired ? acquired.token : null }, 'ownership gained');
    this.emit('ownershipGained', { arn, fencingToken: acquired ? acquired.token : null });

    // ADR-003 Phase 2 — also acquire the room-affinity lease so future
    // peers for this arn are directed here. Best-effort; failures here
    // don't roll back the channel claim. Fire-and-forget so the WHIP
    // response isn't delayed on the second Redis round-trip.
    void this._acquireRoomLease(arn);

    return { owned: true, ownerNodeId: this.nodeId, fencingToken: acquired ? acquired.token : null };
  }

  // ── fencing ──────────────────────────────────────────────────────────────

  /** Lease owner string for `arn` (stable per nodeId so a restart can reclaim its zombie). */
  _leaseOwner(arn) {
    return `${this.nodeId}:${arn}`;
  }

  async _acquireChannelLease(arn, owner) {
    let acquired = null;
    acquired = await this._leaseStore.acquire(arn, {
      owner,
      leaseMs: this.ttlMs,
      onFence: (event) => this._handleLeaseLost(arn, acquired && acquired.lease, event),
    });
    return acquired;
  }

  async _leaseOwnerNodeId(arn) {
    if (!this._leaseStore) return null;
    try {
      const row = await this._leaseStore.read(arn);
      if (!row || typeof row.owner !== 'string') return null;
      const suffix = `:${arn}`;
      return row.owner.endsWith(suffix) ? row.owner.slice(0, -suffix.length) : null;
    } catch (_) {
      return null;
    }
  }

  /**
   * Who holds the channel lease for `arn`, per Redis. Unlike
   * `_leaseOwnerNodeId` this THROWS when ownership cannot be determined
   * (no lease store, Redis error), so callers that delete on absence (the
   * channel reaper, admin prune) can fail safe instead of reading an error
   * as "unowned".
   *
   * @param {string} arn
   * @returns {Promise<{ owner: string, nodeId: string|null, expiresAt: number }|null>}
   *   null when no live lease exists.
   */
  async readLeaseOwner(arn) {
    if (!this._leaseStore) throw new Error('ChannelRouter.readLeaseOwner: no lease store configured');
    const row = await this._leaseStore.read(arn);
    if (!row) return null;
    const suffix = `:${arn}`;
    const nodeId = row.owner.endsWith(suffix) ? row.owner.slice(0, -suffix.length) : null;
    return { owner: row.owner, nodeId, expiresAt: row.expiresAt };
  }

  /** The claim entry for `arn` when this pod holds a live lease on it, else null. */
  _liveClaim(arn) {
    const entry = this._claims.get(arn);
    if (!entry) return null;
    if (!entry.lease) return this._leaseStore ? null : entry;
    if (entry.lease.isLive()) return entry;
    // isLive() fences a lease whose deadline passed; the onFence handler
    // has (synchronously) dropped the entry.
    return null;
  }

  /**
   * The fencing token this pod holds for `arn`, or null when it is not the
   * live owner (or leases are off).
   */
  fencingToken(arn) {
    const entry = this._liveClaim(arn);
    return entry ? entry.token : null;
  }

  /**
   * Gate for an ownership-guarded write on THIS pod (router/producer
   * creation, mesh fan-out). Refuses when this pod held the channel and its
   * lease has since fenced, or when the caller presents a token that is not
   * the one this pod's live lease carries.
   *
   * @param {string} arn
   * @param {number|null} [token] token the caller obtained from claim()
   * @returns {{ ok: boolean, token: number|null, reason: string }}
   */
  checkWrite(arn, token = null) {
    if (!this._leaseStore) return { ok: true, token: null, reason: 'unfenced' };
    const entry = this._liveClaim(arn);
    if (!entry) {
      if (this._fencedClaims.has(arn)) {
        return { ok: false, token: null, reason: 'fenced' };
      }
      if (token != null) return { ok: false, token: null, reason: 'lease-lost' };
      const resourceId = this._resourceId(arn);
      if (this.router && this.router.isLocal(resourceId)) {
        return { ok: false, token: null, reason: 'no-live-lease' };
      }
      return { ok: true, token: null, reason: 'not-owner' };
    }
    if (token != null && Number(token) !== entry.token) {
      return { ok: false, token: entry.token, reason: 'stale-token' };
    }
    return { ok: true, token: entry.token, reason: 'live' };
  }

  /**
   * Peer-side check: is `token` the newest fencing token Redis has handed
   * out for `arn`? A stale owner's token is strictly smaller. True when
   * leases are off (nothing to compare against).
   */
  async isCurrentToken(arn, token) {
    if (!this._leaseStore) return true;
    return this._leaseStore.isCurrentToken(arn, token);
  }

  /**
   * Read-only owner lookup. Returns `null` if no current owner.
   *
   * @param {string} arn
   * @returns {Promise<string | null>}
   */
  async getOwnerNodeId(arn) {
    if (!this.router) return null;
    const resourceId = this._resourceId(arn);
    try {
      const target = await this.router.route(resourceId);
      return target ? target.nodeId : null;
    } catch (err) {
      this.logger.warn({ arn, err: err.message }, 'getOwnerNodeId failed');
      return null;
    }
  }

  /**
   * Release ownership of `arn`. No-op if we don't own it.
   *
   * @param {string} arn
   * @returns {Promise<void>}
   */
  async release(arn) {
    const resourceId = this._resourceId(arn);
    const entry = this._claims.get(arn);
    this._claims.delete(arn);
    this._fencedClaims.delete(arn);

    // Always release the registry claim if we hold it (defensive against
    // map drift from a missed onLeaseLost).
    if (this.router && this.router.isLocal(resourceId)) {
      try { await this.router.release(resourceId); }
      catch (err) { this.logger.warn({ arn, err: err.message }, 'router.release failed'); }
    }
    if (entry && entry.lease) {
      // Compare-and-delete: only removes the key while it still names us.
      try { await entry.lease.release(); }
      catch (err) { this.logger.warn({ arn, err: err.message }, 'lease release failed'); }
    }
    // ADR-003 Phase 2 — also release the room-affinity lease. Run last
    // so the channel-owner release happens first (matches the order in
    // releaseAll's parallel sweep).
    await this._releaseRoomLease(arn);

    this.logger.info({ arn }, 'ownership released');
  }

  /**
   * Release all locally-owned channels. Drives the preStop drain so peers
   * pick up immediately on rolling restart instead of waiting for the
   * dcore FailureDetector deadTimeout (~6s).
   *
   * @returns {Promise<void>}
   */
  async releaseAll() {
    // Phase 2 — sweep BOTH channel claims and any orphan room-claims
    // that don't have a corresponding channel claim. `release(arn)`
    // releases both, so the second sweep is only for the rare case
    // where a room lease was acquired without a still-active channel
    // claim (e.g. mid-lease-loss recovery). Run in parallel; each is
    // independent.
    const channelArns = [...this._claims.keys()];
    const orphanRoomArns = [...this._roomClaims.keys()].filter((a) => !this._claims.has(a));

    const [chResults, roomResults] = await Promise.all([
      Promise.allSettled(channelArns.map((arn) => this.release(arn))),
      Promise.allSettled(orphanRoomArns.map((arn) => this._releaseRoomLease(arn))),
    ]);
    const chFailed = chResults.filter((r) => r.status === 'rejected').length;
    const roomFailed = roomResults.filter((r) => r.status === 'rejected').length;
    this.logger.info(
      {
        releasedChannels: channelArns.length - chFailed,
        releasedRooms: orphanRoomArns.length - roomFailed,
        failedChannels: chFailed,
        failedRooms: roomFailed,
      },
      'releaseAll complete',
    );
  }

  /**
   * Build the full RouteResponse for `arn` by combining entity-registry
   * ownership with the membership table's gossip metadata.
   *
   * Returns null when:
   *   - the entity registry has no owner for `arn`, OR
   *   - the owner is not in the alive membership table (likely a stale
   *     handle from a node that already left the cluster).
   *
   * @param {string} arn
   * @returns {RouteResponse | null}
   */
  resolveRoute(arn) {
    if (!this.router || !this.clusterManager) return null;
    const resourceId = this._resourceId(arn);

    // Read ownership synchronously from the registry — `route()` is async
    // but the underlying entity store is in-memory; the all-resources view
    // is sync and the same data source.
    const all = typeof this.router.getAllResources === 'function'
      ? this.router.getAllResources() : [];
    const handle = all.find((h) => (h.resourceId || h.entityId) === resourceId);
    if (!handle) return null;

    const ownerNodeId = handle.ownerNodeId;
    if (!ownerNodeId) return null;

    // Look up the owner's browserUrl + iceTcpAddress from the membership
    // metadata.tags. Local node has its own values from the constructor.
    let browserUrl = '';
    let iceTcpAddress = '';
    if (ownerNodeId === this.nodeId) {
      browserUrl = this.browserUrl;
      iceTcpAddress = this.iceTcpAddress;
    } else {
      const membership = this.clusterManager.getMembership();
      const entry = membership && membership.get && membership.get(ownerNodeId);
      const tags = entry && entry.metadata && entry.metadata.tags ? entry.metadata.tags : {};
      browserUrl = tags.browserUrl || '';
      iceTcpAddress = tags.iceTcpAddress || '';
    }
    if (!browserUrl) {
      // Peer membership hasn't carried metadata.tags through yet — fail
      // closed; caller returns 503 so the client retries vs. dialing junk.
      return null;
    }

    const encoded = encodeURIComponent(arn);
    const wsUrl = browserUrl.replace(/^http(s?):/, 'ws$1:')
                            + `/api/channels/${encoded}/ws`;
    const localClaim = this._claims.get(arn);
    const claimedAtMs = localClaim ? localClaim.claimedAt : handle.claimedAt;
    const leaseExpiresAtMs = localClaim && localClaim.lease
      ? Date.now() + localClaim.lease.remainingMs()
      : (localClaim ? localClaim.claimedAt : (handle.claimedAt || Date.now())) + this.ttlMs;

    return {
      arn,
      ownerNodeId,
      whipUrl: `${browserUrl}/api/channels/${encoded}/whip`,
      whepUrl: `${browserUrl}/api/channels/${encoded}/whep`,
      wsUrl,
      iceTcpAddress,
      claimedAt: new Date(claimedAtMs).toISOString(),
      leaseExpiresAt: new Date(leaseExpiresAtMs).toISOString(),
      etag: `${ownerNodeId}:${handle.version}`,
    };
  }

  /**
   * Post-construction injection for the enrichment deps. peerLoadGossip is
   * built AFTER ChannelRouter in src/app.js (it depends on channelRedis +
   * the local nodeId, both of which are available at construction time
   * but historically wired later); roomManager + transportManager are
   * built earlier and could be passed via the constructor, but exposing
   * a single attach point keeps the wiring obvious from one site.
   *
   * Calling this with `{}` or `null` deps is a no-op for that field — used
   * by tests to swap in fakes without rebuilding the router.
   *
   * @param {object} deps
   * @param {object} [deps.peerLoadGossip]
   * @param {object} [deps.roomManager]
   * @param {object} [deps.transportManager]
   */
  setEnrichmentDeps(deps = {}) {
    if (deps.peerLoadGossip !== undefined) this.peerLoadGossip = deps.peerLoadGossip;
    if (deps.roomManager !== undefined) this.roomManager = deps.roomManager;
    if (deps.transportManager !== undefined) this.transportManager = deps.transportManager;
    // Drop any cached topology so the next call rebuilds against the new
    // data sources.
    this._topologyCache = null;
  }

  /**
   * Build the cluster topology view — every alive/suspect member with its
   * URL, ownership count, and load-summary breakdown, plus the top-K most-
   * active arns on this pod.
   *
   * Data sources:
   *   - Membership (id, status, browserUrl, iceTcpAddress, role) → local
   *     cluster-state cache, sync read off `clusterManager.getMembership()`.
   *   - ownedChannels → local cluster-state cache via
   *     `router.getAllResources()`. Sync.
   *   - egressBps/cpuPct/localConsumers/localProducers/pipedProducers/
   *     pipeCount/activeChannels → peerLoadGossip Redis hash. Each pod
   *     publishes its own load every 5s; readers cache the cluster-wide
   *     map for 5s so a polling dashboard sees one Redis fan-out per
   *     window rather than per request.
   *   - perArn → in-process iteration over local roomManager +
   *     transportManager. The cross-pod per-arn picture lands when C2's
   *     `sfu_session_consumers_per_pod` gauge is gossiped (see
   *     `TopologyArnEntry.localConsumersByNode` docstring).
   *
   * The response etag is a hash of the (nodeId, status, ownedChannels,
   * localConsumers) tuples so 304s on poll-based dashboards work for free
   * and also turn over when the load picture shifts (not just ownership).
   *
   * @returns {Promise<TopologyResponse>}
   */
  async getTopology() {
    // 5s cache hit — return the prior payload verbatim. Latency in this
    // path is dominated by the Redis KEYS scan in peerLoadGossip; without
    // a cache a dashboard polling at 1s saturates Redis for no signal
    // (gossip refresh interval is 5s, so anything finer is wasted work).
    const now = Date.now();
    if (this._topologyCache && (now - this._topologyCache.builtAt) < this._topologyCacheTtlMs) {
      return this._topologyCache.payload;
    }

    const emptyPayload = { nodes: [], perArn: [], etag: '' };
    if (!this.clusterManager) {
      this._topologyCache = { builtAt: now, payload: emptyPayload };
      return emptyPayload;
    }

    const membership = this.clusterManager.getMembership();
    if (!membership) {
      this._topologyCache = { builtAt: now, payload: emptyPayload };
      return emptyPayload;
    }

    // Owned-channel count per node — single pass over the entity registry.
    const ownedCounts = new Map();
    if (this.router && typeof this.router.getAllResources === 'function') {
      for (const handle of this.router.getAllResources()) {
        const rid = handle.resourceId || handle.entityId;
        if (!rid || !rid.startsWith(RESOURCE_PREFIX)) continue;
        const id = handle.ownerNodeId;
        if (!id) continue;
        ownedCounts.set(id, (ownedCounts.get(id) || 0) + 1);
      }
    }

    // Pull the cluster-wide load map from the peerLoadGossip Redis cache.
    // Empty map when gossip isn't wired (tests, dev-mode without Redis)
    // — load fields fall back to 0 in that case.
    let peerLoadMap = new Map();
    if (this.peerLoadGossip && typeof this.peerLoadGossip.getPeerLoadMap === 'function') {
      try {
        peerLoadMap = await this.peerLoadGossip.getPeerLoadMap();
      } catch (err) {
        this.logger.warn({ err: err.message }, 'getTopology: peerLoadGossip read failed');
        peerLoadMap = new Map();
      }
    }

    // Local-side fast path for THIS node: compute live counts directly
    // from roomManager + transportManager. peerLoadGossip publishes every
    // 5s so its data lags reality by up to one tick — for the local node
    // we have authoritative live numbers and should prefer them so the
    // operator sees a coherent picture (especially during scale-out
    // when peers join faster than the gossip window).
    const localLive = this._collectLocalNodeCounts();

    const nodes = [];
    for (const [id, info] of membership) {
      const isLocal = id === this.nodeId;
      const tags = (info.metadata && info.metadata.tags) || {};
      const browserUrl = isLocal ? this.browserUrl : (tags.browserUrl || '');
      const iceTcpAddress = isLocal ? this.iceTcpAddress : (tags.iceTcpAddress || '');
      const role = isLocal
        ? (tags.role || this.role || 'sfu')
        : (tags.role || 'sfu');
      const peerLoad = peerLoadMap.get(id) || null;
      const useLive = isLocal && localLive;
      nodes.push({
        id,
        nodeId: id,
        role,
        status: info.status,
        browserUrl,
        iceTcpAddress,
        ownedChannels: ownedCounts.get(id) || 0,
        activeChannels: useLive ? localLive.activeChannels : (peerLoad ? peerLoad.activeChannels : 0),
        localConsumers: useLive ? localLive.localConsumers : (peerLoad ? peerLoad.localConsumers : 0),
        localProducers: useLive ? localLive.localProducers : (peerLoad ? peerLoad.localProducers : 0),
        pipedProducers: useLive ? localLive.pipedProducers : (peerLoad ? peerLoad.pipedProducers : 0),
        pipeCount: useLive ? localLive.pipeCount : (peerLoad ? peerLoad.pipeCount : 0),
        egressBps: peerLoad ? peerLoad.egressBps : 0,
        cpuPct: peerLoad ? peerLoad.cpuPct : 0,
      });
    }

    // Stable ordering for the etag — sort by nodeId so map-iteration
    // reshuffling can't churn the hash.
    nodes.sort((a, b) => a.nodeId.localeCompare(b.nodeId));

    const perArn = this._collectLocalPerArn();

    // ETag covers ownership + the load surface so dashboards see a 304
    // only when nothing operationally interesting has changed. Including
    // localConsumers makes a viewer landing on a quiet channel visible to
    // the polling dashboard within the next 5s cache window.
    const sig = nodes.map((n) =>
      `${n.nodeId}|${n.status}|${n.ownedChannels}|${n.localConsumers}|${n.localProducers}|${n.pipeCount}`
    ).join(',');
    const etag = `"topo-${_djb2(sig)}"`;

    const payload = { nodes, perArn, etag };
    this._topologyCache = { builtAt: now, payload };
    return payload;
  }

  /**
   * Local-only live count of {localConsumers, localProducers, pipedProducers,
   * pipeCount, activeChannels}. Returns null when the room/transport
   * managers aren't wired (tests with a bare cluster) so the caller falls
   * back to the peerLoadGossip cache for the local node too. Same
   * iteration shape as peerLoad.js:defaultLoadSampler — kept in lock-step
   * so the live and gossip numbers don't disagree in steady state.
   */
  _collectLocalNodeCounts() {
    const tm = this.transportManager;
    if (!tm || !tm.transports || typeof tm.transports.values !== 'function') return null;
    let localConsumers = 0;
    let localProducers = 0;
    let pipeCount = 0;
    const consumerRooms = new Set();
    try {
      for (const entry of tm.transports.values()) {
        if (!entry) continue;
        const t = entry.transport;
        if (!t || !t.appData) continue;
        if (t.appData.consumers && typeof t.appData.consumers.size === 'number') {
          localConsumers += t.appData.consumers.size;
          if (entry.type === 'consumer' && entry.roomId && t.appData.consumers.size > 0) {
            consumerRooms.add(entry.roomId);
          }
        }
        if (t.appData.producers && typeof t.appData.producers.size === 'number') {
          localProducers += t.appData.producers.size;
        }
      }
      if (typeof tm.getPipeTransportCount === 'function') {
        const pc = tm.getPipeTransportCount();
        if (Number.isFinite(pc)) pipeCount = pc;
      } else if (tm.pipeTransports && typeof tm.pipeTransports.size === 'number') {
        pipeCount = tm.pipeTransports.size;
      }
    } catch (err) {
      this.logger.warn({ err: err.message }, 'local node count failed');
      return null;
    }
    return {
      localConsumers,
      localProducers,
      // pipedProducers is owned by MeshPipeManager — kept at 0 in the
      // live path because this router doesn't hold a handle to it; the
      // peerLoadGossip cache populates the correct value within one tick.
      pipedProducers: 0,
      pipeCount,
      activeChannels: consumerRooms.size,
    };
  }

  /**
   * Build the top-K perArn breakdown from the local transport map.
   *
   * - K = 100 (bounded payload size; an SFU pod with >100 simultaneously-
   *   active rooms is well past its design point and the top-100 is the
   *   interesting slice).
   * - `arnHash` from src/observability/metrics.js — sha256(arn).slice(0,8)
   *   so the raw arn never escapes through this admin surface.
   * - localConsumersByNode is keyed by `this.nodeId` only — cross-pod
   *   per-arn data lands when C2's gauge is gossiped.
   */
  _collectLocalPerArn() {
    const tm = this.transportManager;
    if (!tm || !tm.transports || typeof tm.transports.values !== 'function') return [];

    let arnHashFn = null;
    try { arnHashFn = require('../observability/metrics').arnHash; } catch (_) { /* test rigs */ }

    const perArnCounts = new Map(); // arn → consumer count
    try {
      for (const entry of tm.transports.values()) {
        if (!entry || entry.type !== 'consumer' || !entry.roomId) continue;
        const t = entry.transport;
        if (!t || !t.appData || !t.appData.consumers
            || typeof t.appData.consumers.size !== 'number') continue;
        const c = t.appData.consumers.size;
        if (c <= 0) continue;
        perArnCounts.set(entry.roomId, (perArnCounts.get(entry.roomId) || 0) + c);
      }
    } catch (err) {
      this.logger.warn({ err: err.message }, 'perArn collection failed');
      return [];
    }

    if (perArnCounts.size === 0) return [];

    // Top-K by consumer count, then by arn ascending for stable ordering
    // on ties (so the etag doesn't churn on a 5-vs-5 reorder).
    const sorted = [...perArnCounts.entries()]
      .sort((a, b) => (b[1] - a[1]) || a[0].localeCompare(b[0]))
      .slice(0, 100);

    const localId = this.nodeId;
    return sorted.map(([arn, count]) => ({
      arnHash: arnHashFn ? arnHashFn(arn) : 'unknown',
      localConsumersByNode: { [localId]: count },
    }));
  }

  /**
   * Resolve the HTTP API host:port for the pod that owns `arn`. Returns null
   * when no owner is known or the owner is no longer in the alive membership
   * view. Uses `metadata.address` (gossip-stamped POD_IP) + the local pod's
   * HTTP API port — same shape as `ClusterAdapter.getAliveNodes()` so the
   * proxy hop hits the SAME `/api/channels/...` mount that handles local
   * requests.
   *
   * Defensive: returns null on any membership-table read failure so callers
   * can fall through to a 5xx without bubbling.
   *
   * @param {string} ownerNodeId
   * @returns {{ host: string, port: number } | null}
   */
  getOwnerHttpAddress(ownerNodeId) {
    if (!ownerNodeId || !this.clusterManager) return null;
    try {
      const membership = this.clusterManager.getMembership();
      if (!membership || typeof membership.get !== 'function') return null;
      const info = membership.get(ownerNodeId);
      if (!info) return null;
      // ALIVE / SUSPECT both eligible — a SUSPECT owner may still serve the
      // request and is preferable to failing the publish/subscribe.
      if (info.status !== 'ALIVE' && info.status !== 'SUSPECT') return null;
      const md = info.metadata || {};
      // Only this pod may fall back to its own address. A peer whose
      // metadata has no address yet is unreachable — falling back to the
      // local IP would make the proxy target this pod itself. Callers answer
      // 503 + Retry-After on null.
      const isLocal = ownerNodeId === this.nodeId;
      const host = md.address
        || (isLocal ? (process.env.POD_IP || process.env.HOST || 'localhost') : null);
      // metadata.port is the gossip TCP port — NOT addressable over HTTP.
      // Use the local pod's HTTP API port (every pod uses the same value
      // in our deployment topology). Documented in cluster-adapter.js:275.
      const port = parseInt(process.env.PORT, 10) || 3001;
      if (!host) return null;
      return { host, port };
    } catch (err) {
      this.logger.warn({ ownerNodeId, err: err.message }, 'getOwnerHttpAddress failed');
      return null;
    }
  }

  /**
   * Transparently proxy an Express req/res to the channel's owner pod.
   *
   * Wire format: a plain HTTP request to `http://{ownerHost}:{ownerPort}{path}`
   * carrying the SAME method, body, content-type, authorization and query
   * string as the inbound request, plus `X-Sfu-Proxied: 1` (signed with
   * `X-Sfu-Hop-Signature`, see interPodHop.js) so the receiving pod's
   * ownership middleware doesn't bounce the hop back. The upstream
   * response (status + headers + body) is streamed back to the original
   * client unchanged — the browser sees ONE successful response and never
   * learns the cluster routed the request internally.
   *
   * Contract for callers (hub#2159 / SERVER-CORE handoff):
   *   - Caller has already established this pod is NOT the owner (via
   *     `claim()` or `getOwnerNodeId()`).
   *   - Caller passes the inbound `req` (with body materialized as
   *     `req.body` — Express text/json middleware handles this) and the
   *     outbound `res`.
   *   - This method resolves once the response has been fully sent. It
   *     does NOT throw — any failure to reach the owner is surfaced as
   *     a 502/503/504 status on `res`.
   *
   * Placement-aware redirect (D1) callers pass `overrideTarget` to forward
   * the inbound to a peer chosen by the placement algorithm rather than the
   * current entity-registry owner. `extraHeaders` is merged into the
   * outbound request — used to stamp `X-Sfu-Placement-Hop` so the receiving
   * pod sees the running hop count and skips its own placement consult.
   *
   * @param {string} arn
   * @param {object} req - Express request
   * @param {object} res - Express response
   * @param {object} [opts]
   * @param {string} [opts.overrideTarget]   - nodeId to forward to,
   *                                            bypassing getOwnerNodeId().
   *                                            Used for placement redirect.
   * @param {Object<string,string>} [opts.extraHeaders] - additional headers
   *                                            stamped on the outbound
   *                                            request (case-insensitive
   *                                            wire-side; spelled as-is).
   * @returns {Promise<void>}
   */
  async proxyRequestToOwner(arn, req, res, { overrideTarget, extraHeaders } = {}) {
    const startMs = Date.now();
    // Placement redirect bypasses the ownership lookup: the target is
    // explicitly the peer the load-aware placement algorithm chose, not
    // necessarily the channel's current entity-registry owner. The receiving
    // pod's own claim() (driven by the hop-stamped header) decides whether
    // to accept ownership or fall through to its own local claim.
    const ownerNodeId = overrideTarget || (await this.getOwnerNodeId(arn));
    if (!ownerNodeId) {
      this.logger.warn({ arn }, 'channel-forward: no owner — returning 503');
      this._incForwardMetric('whip', 'error', req);
      if (!res.headersSent) {
        res.status(503)
          .set('Retry-After', '1')
          .type('application/json')
          .send(JSON.stringify({ error: 'channel has no owner yet — retry', retryAfter: 1 }));
      }
      return;
    }
    if (ownerNodeId === this.nodeId) {
      // Caller's bug — we ARE the owner, shouldn't be here. Don't loop;
      // surface 500 so the caller can see the misuse in logs.
      this.logger.warn({ arn }, 'channel-forward: asked to proxy a channel we own — refusing');
      if (!res.headersSent) {
        res.status(500).type('text/plain').send('internal routing error');
      }
      return;
    }
    const addr = this.getOwnerHttpAddress(ownerNodeId);
    if (!addr) {
      this.logger.warn({ arn, ownerNodeId }, 'channel-forward: owner not in membership — returning 503');
      this._incForwardMetric(this._kindFromReq(req), 'error', req);
      if (!res.headersSent) {
        res.status(503)
          .set('Retry-After', '1')
          .type('application/json')
          .send(JSON.stringify({ error: 'owner unreachable — retry', retryAfter: 1 }));
      }
      return;
    }

    const kind = this._kindFromReq(req);
    const originalUrl = req.originalUrl || req.url || '';
    const path = originalUrl || `/api/channels/${encodeURIComponent(arn)}/${kind}`;
    // Placement-redirect proxies (overrideTarget set) intentionally do NOT
    // stamp X-Sfu-Proxied: 1 — that header tells the receiver "skip
    // claim() and serve locally," which is wrong for a placement
    // redirect: the receiver IS the intended owner and needs to run
    // claim() (with the bumped X-Sfu-Placement-Hop forcing the hop-cap
    // short-circuit so it skips the placement consult and goes straight
    // to the lease race). Regular owner-proxy hops keep stamping the
    // header — the receiver already owns the channel and handles locally.
    const headers = {};
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    if (req.headers['authorization']) headers['Authorization'] = req.headers['authorization'];
    if (req.headers['idempotency-key']) headers['Idempotency-Key'] = req.headers['idempotency-key'];
    if (req.headers['if-match']) headers['If-Match'] = req.headers['if-match'];
    // Caller-supplied headers (placement-hop stamp etc). Merged last so a
    // caller can intentionally override a forwarded request header — e.g.
    // bump X-Sfu-Placement-Hop without the caller re-forwarding it from
    // req.headers.
    let placementHop = 0;
    if (extraHeaders && typeof extraHeaders === 'object') {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (v == null) continue;
        // The placement hop is stamped (and signed) below.
        if (k.toLowerCase() === PLACEMENT_HOP_HEADER.toLowerCase()) {
          placementHop = parseInt(v, 10) || 0;
          continue;
        }
        headers[k] = String(v);
      }
    }
    // SEC-7: the receiver honours X-Sfu-Proxied / X-Sfu-Placement-Hop only
    // when they carry a valid signature from a peer (src/cluster/interPodHop.js).
    Object.assign(headers, interPodHop.signHeaders({
      method: req.method,
      path,
      proxied: !overrideTarget,
      placementHop,
      senderNodeId: this.nodeId,
    }));

    const log = this.logger;
    log.info({ arn, ownerNodeId, host: addr.host, port: addr.port, path, method: req.method },
      'channel-forward: proxying to owner');

    return new Promise((resolve) => {
      let settled = false;
      const settle = (statusForMetric) => {
        if (settled) return;
        settled = true;
        const durationMs = Date.now() - startMs;
        log.info({ arn, ownerNodeId, durationMs, status: statusForMetric },
          'channel-forward: proxy complete');
        this._incForwardMetric(kind, statusForMetric === 'success' ? 'success' : 'error', req);
        resolve();
      };

      let upstream;
      try {
        upstream = http.request({
          host: addr.host,
          port: addr.port,
          path,
          method: req.method,
          headers,
          timeout: 15000,
        }, (up) => {
          // Mirror status + headers verbatim. The owner pod's `Location`
          // header (WHIP/WHEP POST) points at ITS transportId — the FE
          // uses that for subsequent PATCH/DELETE, hitting the same pod.
          if (!res.headersSent) {
            res.status(up.statusCode || 502);
            for (const [k, v] of Object.entries(up.headers)) {
              if (k === 'connection' || k === 'transfer-encoding') continue;
              try { res.setHeader(k, v); } catch (_) { /* invalid header — skip */ }
            }
          }
          up.on('end', () => settle(up.statusCode && up.statusCode < 500 ? 'success' : 'error'));
          up.on('error', () => settle('error'));
          up.pipe(res);
        });
      } catch (err) {
        log.error({ arn, ownerNodeId, err: err.message }, 'channel-forward: http.request threw');
        if (!res.headersSent) res.status(502).type('text/plain').send('proxy setup failed');
        return settle('error');
      }

      upstream.on('timeout', () => {
        log.warn({ arn, ownerNodeId }, 'channel-forward: upstream timeout');
        try { upstream.destroy(); } catch (_) {}
        if (!res.headersSent) res.status(504).type('text/plain').send('upstream timeout');
        settle('error');
      });
      upstream.on('error', (e) => {
        log.error({ arn, ownerNodeId, err: e.message }, 'channel-forward: upstream error');
        if (!res.headersSent) res.status(502).type('text/plain').send(e.message);
        settle('error');
      });

      // Body forwarding. The WHIP/WHEP body is SDP text materialized as
      // a string by Express `text` middleware; PATCH bodies are
      // trickle-ICE SDP fragments (also string). JSON / Buffer paths
      // (admin endpoints) are forwarded as-is. GET / HEAD have no body.
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        let payload = null;
        if (typeof req.body === 'string') payload = req.body;
        else if (Buffer.isBuffer(req.body)) payload = req.body;
        else if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
          payload = JSON.stringify(req.body);
          if (!headers['Content-Type']) {
            try { upstream.setHeader && upstream.setHeader('Content-Type', 'application/json'); } catch (_) {}
          }
        }
        if (payload != null) {
          try { upstream.write(payload); } catch (_) { /* error handler fires */ }
        }
      }
      try { upstream.end(); } catch (_) { /* error handler fires */ }
    });
  }

  // ── internals ────────────────────────────────────────────────────────────

  _resourceId(arn) {
    return `${RESOURCE_PREFIX}${arn}`;
  }

  _arnFromResourceId(resourceId) {
    return resourceId.startsWith(RESOURCE_PREFIX)
      ? resourceId.slice(RESOURCE_PREFIX.length)
      : null;
  }

  /**
   * The fenced lease stopped being live (renewal refused or late, Redis
   * gone, deadline passed). It never revives: drop our claim so every
   * ownership-guarded write on this pod refuses from now on, release the
   * registry handle so peers can claim, and tell listeners (MeshPipeManager
   * stops fanning this channel out). `released` is our own release() and
   * is handled there.
   */
  _handleLeaseLost(arn, lease, event) {
    const entry = this._claims.get(arn);
    if (!entry || !lease || entry.lease !== lease) return;
    if (event && event.reason === 'released') return;
    this._claims.delete(arn);
    this._fencedClaims.set(arn, entry.token);
    this.logger.warn({ arn, fencingToken: entry.token, reason: event && event.reason },
      'lease fenced — releasing entity claim');
    try {
      this.emit('ownershipLost', { arn, fencingToken: entry.token, reason: event ? event.reason : 'fenced' });
    } catch (err) {
      this.logger.warn({ arn, err: err.message }, 'ownershipLost listener threw');
    }
    // Best-effort: release the entity-registry handle so peers can claim it.
    const resourceId = this._resourceId(arn);
    if (this.router && this.router.isLocal(resourceId)) {
      Promise.resolve(this.router.release(resourceId))
        .catch((err) => this.logger.warn({ arn, err: err.message }, 'post-leaseLost release failed'));
    }
    // A fenced owner must not keep attracting the room's peers.
    void this._releaseRoomLease(arn);
  }

  // Map an inbound Express request to the proxy "kind" label used in metrics.
  // WHIP POST → 'whip', WHEP POST/PATCH/DELETE → 'whep'. Other paths fall
  // back to 'whip' (effectively undefined; callers always know).
  _kindFromReq(req) {
    const url = (req && (req.originalUrl || req.url)) || '';
    if (/\/whep(\/|$|\?)/.test(url)) return 'whep';
    return 'whip';
  }

  // Increment the channel_forward_proxied_total counter. Defensive: prom-client
  // may not be available in the test rigs that exercise ChannelRouter standalone,
  // so we lazy-require the metrics module and ignore any throw. Status:
  // 'success' for a 2xx/3xx/4xx upstream response (proxy hop itself worked,
  // the application-layer outcome is still the owner's), 'error' for 5xx or
  // transport failure.
  _incForwardMetric(kind, status, _req) {
    try {
      const m = require('../observability/cluster-metrics');
      if (m && typeof m.incChannelForwardProxied === 'function') {
        m.incChannelForwardProxied(kind, status);
      }
    } catch (_) { /* metrics unavailable — ignore */ }
  }

  // Tick a placement metric. Lazy-required for the same reason as
  // _incForwardMetric. action: 'redirected' | 'loopAvoided' | 'skew'.
  _incPlacementMetric(action, opts = {}) {
    try {
      const m = require('../observability/cluster-metrics');
      if (!m) return;
      if (action === 'redirected' && typeof m.incChannelClaimRedirected === 'function') {
        m.incChannelClaimRedirected(opts.reason || 'placement');
      } else if (action === 'loopAvoided' && typeof m.incChannelClaimRedirectLoopAvoided === 'function') {
        m.incChannelClaimRedirectLoopAvoided();
      } else if (action === 'skew' && typeof m.setChannelClaimPlacementSkew === 'function') {
        m.setChannelClaimPlacementSkew(opts.skew);
      }
    } catch (_) { /* metrics unavailable — ignore */ }
  }

  /**
   * Placement consult — returns a redirect result `{owned:false,
   * redirect:<peer>}` when peerLoadGossip says a peer is materially less
   * loaded than us, or null to fall through to the legacy lease-race path.
   *
   * Defensive paths (D1 §5):
   *   - peerLoadGossip not wired → null (cold cluster / dev rig)
   *   - empty peer map → null (single-pod cluster)
   *   - no peer passes freshness + headroom filters → null (stale data)
   *   - chosen peer is self → null (we ARE the best candidate)
   *   - (selfScore - bestScore) / selfScore <= REDIRECT_MARGIN → null
   *     (near-equal — don't thrash)
   *   - selfScore is 0 (no published sample yet) → null (we can't
   *     compute a delta yet; let the legacy path own it)
   */
  async _maybePlacementRedirect(arn) {
    // Phase 2 (ADR-003) — the inline single-strategy load-comparison was
    // moved into src/cluster/strategies/load-aware.js. This wrapper now
    // builds the ctx and runs the strategy pipeline. When the pipeline
    // is empty (no env or `LVS_PLACEMENT_PIPELINE=''`), enabled=false
    // and we short-circuit to legacy behaviour (null = no redirect).
    if (!this._placementRegistry || !this._placementRegistry.enabled) return null;

    let peerLoadMap = null;
    if (this.peerLoadGossip && typeof this.peerLoadGossip.getPeerLoadMap === 'function') {
      try {
        peerLoadMap = await this.peerLoadGossip.getPeerLoadMap();
      } catch (err) {
        this.logger.warn({ arn, err: err && err.message }, 'placement: peer-load read failed');
      }
    }
    let membership = null;
    if (this.clusterManager && typeof this.clusterManager.getMembership === 'function') {
      try { membership = this.clusterManager.getMembership(); } catch (_) {}
    }
    // roomMateCount: best-effort count of participants for this arn on
    // this pod. Drives the load-aware affinity bonus so existing rooms
    // resist being asked to give up traffic when a less-loaded peer
    // exists. Zero for the room's first WHIP (no participants yet).
    let roomMateCount = 0;
    if (this.roomManager && typeof this.roomManager.getRoom === 'function') {
      try {
        const room = this.roomManager.getRoom(arn);
        if (room && room.participants && typeof room.participants.size === 'number') {
          roomMateCount = room.participants.size;
        }
      } catch (_) {}
    }

    const ctx = {
      arn,
      peerLoadMap,
      membership,
      selfNodeId: this.nodeId,
      roomMateCount,
      // load-aware uses this as a "ghost roommate" so a pod that just
      // acquired the room lease (but hasn't yet seen any WHIP) resists
      // being asked to give it up to a slightly-less-loaded peer. The
      // _roomClaims Map IS the room-affinity ownership registry.
      ownsRoomLocally: this._roomClaims.has(arn),
      channelMeta: null,
    };

    let result;
    try {
      result = await this._placementRegistry.runPlacementPipeline(ctx);
    } catch (err) {
      this.logger.warn({ arn, err: err && err.message }, 'placement pipeline threw — abstaining');
      return null;
    }

    if (result && result.redirect != null && result.redirect !== this.nodeId) {
      // Anti-stampede gate (ADR-003, audit agent 5). Without this, 100
      // concurrent WHIPs for new channels all read the same stale peer-
      // load snapshot and stampede to the perceived least-loaded pod.
      // Per-target Redis INCR with a 10s window caps in-flight claims
      // at MAX_INFLIGHT_CLAIMS; when exceeded we abstain and let the
      // local pod handle the claim itself (which serializes via the
      // lease race). Best-effort: any Redis error falls through and
      // allows the redirect, preserving liveness.
      const stampedeAllowed = await this._checkClaimWindow(result.redirect);
      if (!stampedeAllowed) {
        this.logger.warn(
          { arn, suppressedRedirect: result.redirect, reason: result.reason },
          'placement: anti-stampede counter saturated — claiming locally'
        );
        this._incPlacementMetric('redirected', { reason: 'stampede_suppressed' });
        return null;
      }
      this._incPlacementMetric('redirected', { reason: result.reason || 'placement' });
      this.logger.info(
        { arn, redirect: result.redirect, reason: result.reason, trace: result.strategyTrace },
        'placement: redirecting via strategy pipeline'
      );
      return { owned: false, ownerNodeId: null, redirect: result.redirect };
    }
    return null;
  }

  /**
   * Anti-stampede check (ADR-003 Phase 2 / hub#68). Single atomic Lua
   * EVAL via dcore RedisRateLimitStore — replaces the non-atomic
   * INCR + EXPIRE pair. Token-bucket (8 tokens / 10s window); take(1)
   * per redirect candidate. Returns true (allow) when no store is
   * configured or on any Redis error, preserving fail-open liveness.
   *
   * @param {string} targetNodeId
   * @returns {Promise<boolean>} true to allow the redirect
   */
  async _checkClaimWindow(targetNodeId) {
    if (!this._claimWindowStore || !targetNodeId) return true;
    try {
      const result = await this._claimWindowStore.take(targetNodeId);
      return result.allowed;
    } catch (err) {
      // Fail-open: prefer doing the redirect over blocking the user.
      this.logger.debug({ targetNodeId, err: err && err.message },
        'anti-stampede counter check failed — allowing redirect');
      return true;
    }
  }

  /**
   * Acquire the room-affinity lease for `arn` after a successful local
   * claim. Best-effort: lease-start failures are logged but never fail
   * the channel claim. The room lease is the read-side index used by
   * the room-affine strategy to redirect future peers — its absence
   * just means later peers fall through to load-aware and may land on
   * any pod, producing extra cross-pod fan-out. The channel-owner
   * lease still serves traffic correctly.
   *
   * @param {string} arn
   * @returns {Promise<void>}
   */
  async _acquireRoomLease(arn) {
    if (!this._roomLeaseStore) {
      this.logger.info({ arn, reason: 'no-room-lease-store' }, 'room-affinity lease skipped');
      return;
    }
    if (this._roomClaims.has(arn)) {
      this.logger.info({ arn, reason: 'already-held' }, 'room-affinity lease skipped');
      return;
    }
    const ownerStr = roomOwnerString(this.nodeId, arn);
    try {
      let acquired = null;
      acquired = await this._roomLeaseStore.acquire(arn, {
        owner: ownerStr,
        leaseMs: this.ttlMs,
        onFence: (event) => this._handleRoomLeaseLost(arn, acquired && acquired.lease, event),
      });
      if (acquired && acquired.lease.isLive()) {
        this._roomClaims.set(arn, { lease: acquired.lease, claimedAt: Date.now() });
        this._updateRoomAffinityRegistrySize();
        this.logger.info({ arn, ownerStr }, 'room-affinity lease acquired');
      } else {
        // Another pod owns the room-affinity entry (re-home in flight,
        // or our channel-claim won a stale lease race).
        this.logger.info({ arn, ownerStr }, 'room-affinity lease not acquired (peer owns it)');
      }
    } catch (err) {
      this.logger.warn({ arn, err: err && err.message, stack: err && err.stack }, 'room-affinity lease start failed');
    }
  }

  /**
   * Push the local _roomClaims.size to the Prometheus gauge. Called after
   * any mutation so the SLI dashboard reflects current state without
   * polling. Best-effort — metrics-import failure is non-fatal.
   */
  _updateRoomAffinityRegistrySize() {
    try {
      const cm = require('../observability/cluster-metrics');
      if (typeof cm.setRoomAffinityRegistrySize === 'function') {
        cm.setRoomAffinityRegistrySize(this._roomClaims.size);
      }
    } catch (_) {}
  }

  /**
   * NARROW handler for room-lease loss (Phase-2 audit agent 10). Drops
   * the local _roomClaims entry and logs. Does NOT close the local
   * mediasoup router and does NOT release the channel-owner lease —
   * the channel can keep serving traffic; we just relinquish the right
   * to be the affinity target for new peers of this room.
   *
   * @param {string} arn
   * @returns {void}
   */
  _handleRoomLeaseLost(arn, lease, event) {
    const entry = this._roomClaims.get(arn);
    if (!entry || (lease && entry.lease !== lease)) return;
    if (event && event.reason === 'released') return;
    this._roomClaims.delete(arn);
    this._updateRoomAffinityRegistrySize();
    this.logger.warn({ arn }, 'room-affinity lease lost — relinquishing affinity ownership');
  }

  /**
   * Release the room-affinity lease for `arn`. Called from `release()`
   * and `releaseAll()`. No-op when not held.
   *
   * @param {string} arn
   * @returns {Promise<void>}
   */
  async _releaseRoomLease(arn) {
    const entry = this._roomClaims.get(arn);
    if (!entry) return;
    this._roomClaims.delete(arn);
    this._updateRoomAffinityRegistrySize();
    if (entry.lease) {
      try { await entry.lease.release(); }
      catch (err) { this.logger.warn({ arn, err: err.message }, 'room-affinity lease release failed'); }
    }
  }
}

// Compact 32-bit string hash — used for the topology ETag.
// Not crypto, just dedup; collisions across distinct topologies are rare
// enough at cluster scale that an extra round-trip on the rare conflict
// is cheaper than running SHA-256 on every poll.
function _djb2(str) {
  let h = 5381;
  for (let i = 0; i < str.length; i++) {
    h = ((h << 5) + h + str.charCodeAt(i)) | 0;
  }
  return (h >>> 0).toString(16);
}

module.exports = ChannelRouter;
module.exports.ChannelRouter = ChannelRouter;
// @private — RESOURCE_PREFIX, LEASE_KEY_PREFIX, DEFAULT_LEASE_TTL_MS are
// internal to ChannelRouter and not part of its public API.
