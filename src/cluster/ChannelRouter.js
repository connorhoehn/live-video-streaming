'use strict';

const http = require('http');

/**
 * ChannelRouter — IVS-parity channel routing primitive.
 *
 * Wraps two dcore primitives:
 *   1. `ResourceRouter` (over `CrdtEntityRegistry`) — the canonical "who owns
 *      channel ARN X" entity registry. Already used by ChannelOwnershipRouter
 *      and the AutoReclaimPolicy / failure-detector wiring in ClusterAdapter.
 *   2. `LeasedKVLock` over `RedisLeaseStore` — a per-channel ownership lease,
 *      same pattern as SingletonManager. The lease guards the entity-registry
 *      claim so a brief Redis blip doesn't lose ownership to a stomping peer
 *      and the operator can verify ownership with `redis-cli get channel:owner:<arn>`.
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
 * Events (EventEmitter):
 *   - 'ownership.gained'   — `(arn)`  — we just became owner
 *   - 'ownership.lost'     — `(arn)`  — we lost the lease (Redis hiccup, etc.)
 *   - 'ownership.changed'  — `(arn, { prevOwnerNodeId, newOwnerNodeId })`
 *                            — entity registry observed a transfer between
 *                              peers (rebalance, failover, …)
 *
 * Lease lifecycle parallels SingletonManager: a `claim()` call attempts
 * `LeasedKVLock.start()`; on success we record the lock in the per-ARN map
 * and emit `'ownership.gained'`. On `onLeaseLost` we tear down the
 * router-side claim and emit `'ownership.lost'`. `release(arn)` and
 * `releaseAll()` invert the bring-up symmetrically.
 *
 * @see src/cluster/singletons.js for the matching SingletonManager pattern.
 * @see src/cluster/RedisLeaseStore.js for the LeaseStore implementation.
 */

const { EventEmitter } = require('events');
const { LeasedKVLock } = require('distributed-core/cluster/locks');
const RedisLeaseStore = require('./RedisLeaseStore');

const DEFAULT_LEASE_TTL_MS = 30000;
const RESOURCE_PREFIX = 'channels:';
// Namespace the lease key prefix away from `channel:*` because
// `src/services/channelStore.js:145` does `KEYS 'channel:*'` and the
// previous `channel:owner:*` prefix matched both patterns, causing the
// channel-list endpoint to try HGETALL on string-typed lease keys
// (WRONGTYPE error on the channels list).
const LEASE_KEY_PREFIX = 'lvs:lock:channel-owner:';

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
 * @property {string} nodeId
 * @property {string} status           - 'ALIVE' | 'SUSPECT' | 'DEAD' | …
 * @property {string} browserUrl
 * @property {string} iceTcpAddress
 * @property {number} ownedChannels
 */

/**
 * @typedef {object} TopologyResponse
 * @property {TopologyNode[]} nodes
 * @property {string} etag
 */

class ChannelRouter extends EventEmitter {
  /**
   * @param {object} deps
   * @param {object} deps.cluster          - dcore Cluster facade
   *                                         (`clusterAdapter.cluster`).
   * @param {object} [deps.leaseStore]     - pre-built LeaseStore; tests use this
   *                                         to inject an in-memory fake.
   * @param {object} [deps.redisClient]    - node-redis v4 client used to build
   *                                         the default RedisLeaseStore when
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

    if (deps.leaseStore) {
      this._leaseStore = deps.leaseStore;
    } else if (deps.redisClient) {
      this._leaseStore = new RedisLeaseStore({
        client: deps.redisClient,
        keyPrefix: LEASE_KEY_PREFIX,
      });
    } else {
      this._leaseStore = null;
    }

    /**
     * arn → { lock, claimedAt, leaseExpiresAt }
     * @type {Map<string, { lock: object, claimedAt: number, leaseExpiresAt: number }>}
     */
    this._claims = new Map();

    // Wire entity-registry observers so we can emit 'ownership.changed' when
    // a remote pod's claim flips through. ResourceRouter emits these for
    // both local and remote transitions; we filter on the 'channels:' prefix.
    if (this.router && typeof this.router.on === 'function') {
      this._onClaimed = (handle) => this._handleClaimedEvent(handle);
      this._onTransferred = (handle, prev) => this._handleTransferredEvent(handle, prev);
      this._onReleased = (handle) => this._handleReleasedEvent(handle);
      this.router.on('resource:claimed', this._onClaimed);
      this.router.on('resource:transferred', this._onTransferred);
      this.router.on('resource:released', this._onReleased);
    }
  }

  // ── public API ──────────────────────────────────────────────────────────

  /**
   * Attempt to become owner of `arn`. Idempotent — if we already own it,
   * returns immediately. If a remote pod owns it, returns `owned: false`
   * with the foreign owner's nodeId.
   *
   * @param {string} arn
   * @returns {Promise<{ owned: boolean, ownerNodeId: string | null }>}
   */
  async claim(arn) {
    if (!arn || typeof arn !== 'string') {
      throw new Error('ChannelRouter.claim: arn must be a non-empty string');
    }

    // Fast path: already own it.
    const resourceId = this._resourceId(arn);
    if (this.router && this.router.isLocal(resourceId)) {
      return { owned: true, ownerNodeId: this.nodeId };
    }

    // Step 1: acquire the Redis lease. If a peer holds a live lease we lose.
    let leaseAcquired = false;
    let lock = null;
    if (this._leaseStore) {
      lock = new LeasedKVLock({
        store: this._leaseStore,
        lockKey: arn,
        ttlMs: this.ttlMs,
        ownerId: `${this.nodeId}:${arn}`,
        onLeaseLost: () => this._handleLeaseLost(arn),
      });
      try {
        leaseAcquired = await lock.start();
      } catch (err) {
        this.logger.warn({ arn, err: err.message }, 'lease start failed');
        return { owned: false, ownerNodeId: await this.getOwnerNodeId(arn) };
      }
      if (!leaseAcquired) {
        // Lease contention — read who currently owns it via the entity registry.
        return { owned: false, ownerNodeId: await this.getOwnerNodeId(arn) };
      }
    }

    // Step 2: claim the entity-registry resource so peers observe ownership.
    let handle = null;
    try {
      handle = await this.router.claim(resourceId, {
        metadata: { nodeId: this.nodeId, claimedAt: Date.now() },
      });
    } catch (err) {
      // Already-owned-by-someone: rare race where the lease said free but
      // the registry says taken. Roll back the lease so we don't squat.
      if (lock) {
        try { await lock.stop(); } catch (_) { /* best-effort */ }
      }
      const ownerNodeId = await this.getOwnerNodeId(arn);
      if (ownerNodeId && ownerNodeId !== this.nodeId) {
        this.logger.debug({ arn, ownerNodeId, err: err.message }, 'claim conflict — entity owned by peer');
        return { owned: false, ownerNodeId };
      }
      this.logger.warn({ arn, err: err.message }, 'claim failed');
      return { owned: false, ownerNodeId: null };
    }

    const now = Date.now();
    this._claims.set(arn, {
      lock,
      claimedAt: now,
      leaseExpiresAt: now + this.ttlMs,
    });
    this.logger.info({ arn, version: handle.version }, 'ownership gained');
    this.emit('ownership.gained', arn);
    return { owned: true, ownerNodeId: this.nodeId };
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
  /**
   * v3.1 — reclaim a channel whose Redis lease lingers from a previous
   * incarnation of THIS pod. After a Tilt live-update / SIGKILL crash,
   * the lease persists ~30s while the new process has no in-memory
   * record. claim() returns owned:false + ownerNodeId:null because the
   * lease is held but the entity-registry is empty. The lease's
   * `owner` field encodes `${nodeId}:${arn}` — when that nodeId
   * matches ours, the lease is unambiguously OUR own zombie and safe
   * to force-release. Returns true if a stale lease was reclaimed.
   *
   * Multi-pod safety: a real peer with a DIFFERENT nodeId would have
   * a non-matching owner string, so releaseIfOwner's compare-and-del
   * is a no-op for them.
   */
  async _reclaimStaleSelfLease(arn) {
    if (!this._leaseStore) return false;
    const ownerId = `${this.nodeId}:${arn}`;
    try {
      // releaseIfOwner is the compare-and-DEL Lua: it only removes the
      // key when the stored `owner` matches our nodeId+arn. Safe to
      // run unconditionally.
      await this._leaseStore.releaseIfOwner(arn, ownerId);
      this.logger.info({ arn, ownerId }, 'reclaimed stale self-owned lease (previous incarnation)');
      return true;
    } catch (err) {
      this.logger.warn({ arn, err: err.message }, 'stale-lease reclaim failed');
      return false;
    }
  }

  async release(arn) {
    const resourceId = this._resourceId(arn);
    const entry = this._claims.get(arn);
    this._claims.delete(arn);

    // Always release the registry claim if we hold it (defensive against
    // map drift from a missed onLeaseLost).
    if (this.router && this.router.isLocal(resourceId)) {
      try { await this.router.release(resourceId); }
      catch (err) { this.logger.warn({ arn, err: err.message }, 'router.release failed'); }
    }
    if (entry && entry.lock) {
      try { await entry.lock.stop(); }
      catch (err) { this.logger.warn({ arn, err: err.message }, 'lease stop failed'); }
    }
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
    const arns = [...this._claims.keys()];
    // Run releases in parallel; each is independent.
    const results = await Promise.allSettled(arns.map((arn) => this.release(arn)));
    const failed = results.filter((r) => r.status === 'rejected').length;
    this.logger.info({ released: arns.length - failed, failed }, 'releaseAll complete');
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
    const leaseExpiresAtMs = localClaim
      ? localClaim.leaseExpiresAt
      : (handle.claimedAt || Date.now()) + this.ttlMs;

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
   * Build the cluster topology view — every alive/suspect member with its
   * browserUrl + iceTcpAddress + ownedChannel count.
   *
   * The response etag is a hash of the (nodeId, status, ownedChannels)
   * tuples so 304s on poll-based dashboards work for free.
   *
   * @returns {TopologyResponse}
   */
  getTopology() {
    const nodes = [];
    if (!this.clusterManager) return { nodes, etag: '' };

    const membership = this.clusterManager.getMembership();
    if (!membership) return { nodes, etag: '' };

    // Count owned channels per node from the entity registry — single pass.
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

    for (const [id, info] of membership) {
      const isLocal = id === this.nodeId;
      const tags = (info.metadata && info.metadata.tags) || {};
      const browserUrl = isLocal ? this.browserUrl : (tags.browserUrl || '');
      const iceTcpAddress = isLocal ? this.iceTcpAddress : (tags.iceTcpAddress || '');
      nodes.push({
        nodeId: id,
        status: info.status,
        browserUrl,
        iceTcpAddress,
        ownedChannels: ownedCounts.get(id) || 0,
      });
    }

    // ETag = stable hash of the (nodeId, status, owned) triples. Order by
    // nodeId so reorderings in the underlying Map don't churn the etag.
    nodes.sort((a, b) => a.nodeId.localeCompare(b.nodeId));
    const sig = nodes.map((n) => `${n.nodeId}|${n.status}|${n.ownedChannels}`).join(',');
    const etag = `"topo-${_djb2(sig)}"`;
    return { nodes, etag };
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
      const host = md.address
        || (process.env.POD_IP || process.env.HOST || 'localhost');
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
   * string as the inbound request, plus `X-Sfu-Proxied: 1` so the receiving
   * pod's ownership middleware doesn't bounce the hop back. The upstream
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
   * @param {string} arn
   * @param {object} req - Express request
   * @param {object} res - Express response
   * @returns {Promise<void>}
   */
  async proxyRequestToOwner(arn, req, res) {
    const startMs = Date.now();
    const ownerNodeId = await this.getOwnerNodeId(arn);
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
    const headers = { 'X-Sfu-Proxied': '1' };
    if (req.headers['content-type']) headers['Content-Type'] = req.headers['content-type'];
    if (req.headers['authorization']) headers['Authorization'] = req.headers['authorization'];
    if (req.headers['idempotency-key']) headers['Idempotency-Key'] = req.headers['idempotency-key'];
    if (req.headers['if-match']) headers['If-Match'] = req.headers['if-match'];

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
   * LeasedKVLock lost the heartbeat — tear down our local handle so we
   * stop claiming we own this channel, and let peers pick it up.
   */
  _handleLeaseLost(arn) {
    const entry = this._claims.get(arn);
    if (!entry) return;
    this._claims.delete(arn);
    this.logger.warn({ arn }, 'lease lost — releasing entity claim');
    // Best-effort: release the entity-registry handle so peers can claim it.
    const resourceId = this._resourceId(arn);
    if (this.router && this.router.isLocal(resourceId)) {
      Promise.resolve(this.router.release(resourceId))
        .catch((err) => this.logger.warn({ arn, err: err.message }, 'post-leaseLost release failed'));
    }
    this.emit('ownership.lost', arn);
  }

  _handleClaimedEvent(handle) {
    const rid = handle && (handle.resourceId || handle.entityId);
    if (!rid || !rid.startsWith(RESOURCE_PREFIX)) return;
    // Only emit 'ownership.changed' when a REMOTE pod claimed — local
    // claim() callers get a synchronous 'ownership.gained' from claim().
    if (handle.ownerNodeId && handle.ownerNodeId !== this.nodeId) {
      const arn = this._arnFromResourceId(rid);
      this.emit('ownership.changed', arn, {
        prevOwnerNodeId: null,
        newOwnerNodeId: handle.ownerNodeId,
      });
    }
  }

  _handleTransferredEvent(handle, prev) {
    const rid = handle && (handle.resourceId || handle.entityId);
    if (!rid || !rid.startsWith(RESOURCE_PREFIX)) return;
    const arn = this._arnFromResourceId(rid);
    const prevOwnerNodeId = (prev && (prev.ownerNodeId || prev.previousOwnerNodeId)) || null;
    this.emit('ownership.changed', arn, {
      prevOwnerNodeId,
      newOwnerNodeId: handle.ownerNodeId || null,
    });
  }

  _handleReleasedEvent(handle) {
    const rid = handle && (handle.resourceId || handle.entityId);
    if (!rid || !rid.startsWith(RESOURCE_PREFIX)) return;
    // If a REMOTE release fires for an ARN we still think we own, ignore —
    // the entity registry observed someone else releasing. If LOCAL release
    // fires for an ARN we hold, emit 'ownership.lost' as a defensive signal
    // (claim()/release() flows handle this synchronously, this catches
    // out-of-band registry rollbacks).
    if (handle.ownerNodeId !== this.nodeId) return;
    const arn = this._arnFromResourceId(rid);
    if (this._claims.has(arn)) {
      this._claims.delete(arn);
      this.emit('ownership.lost', arn);
    }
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
module.exports._constants = {
  RESOURCE_PREFIX,
  LEASE_KEY_PREFIX,
  DEFAULT_LEASE_TTL_MS,
};
