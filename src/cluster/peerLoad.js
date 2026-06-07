const log = require('../log').child({ subsystem: 'peer-load' });
/**
 * Peer-load Gossip (TD-20)
 *
 * Pre-wiring for the upstream `distributed-core` `RebalancePolicy`. Each pod
 * publishes a tiny load summary to Redis every `intervalMs`; any pod can read
 * the cluster-wide map to decide whether it is over- or under-loaded relative
 * to the mean.
 *
 * No kernel dependency. We do **not** import `distributed-core` from here —
 * this module only stands up the Redis-backed `peerLoadProvider` data source
 * so phase-3 wiring can plug it into `RebalancePolicy({ peerLoadProvider })`
 * without further plumbing changes.
 *
 * ── Storage schema ────────────────────────────────────────────────────────
 *
 * Legacy (per-pod HASH + TTL, reads via `KEYS peer-load:*`):
 *
 *     peer-load:<nodeId>  →  HASH { egressBps, ..., ts }
 *
 * The legacy reader does `KEYS peer-load:*` + N×HGETALL — that's a blocking
 * call in Redis and scales linearly with the cluster (50 pods × 5s tick =
 * 10 ops/sec; 5000 pods = 1k ops/sec just for the snapshot).
 *
 * Bucket (atomic single-key HASH + freshness ZSET, opt-in via
 * `PEER_LOAD_USE_BUCKET=true`):
 *
 *     peer-loads-bucket   →  HASH { <nodeId>: JSON-encoded-payload }
 *     peer-load-ts        →  ZSET { <nodeId> score=<lastWriteMs> }
 *
 * Reads are O(1) network: one `HGETALL peer-loads-bucket` plus one
 * `ZRANGEBYSCORE peer-load-ts -inf <now-staleAfterMs>` to filter stale
 * entries. Per-pod TTL eviction is replaced by a periodic prune of the
 * ZSET tail (`ZRANGEBYSCORE`/`ZREM`/`HDEL`), done by every writer every
 * `PRUNE_EVERY_N_TICKS` ticks — bounded and KEYS-free.
 *
 * Migration posture (current commit):
 *
 *   - Writes ALWAYS dual-write to both schemas. That way the bucket warms
 *     up as soon as the new code rolls out, and flipping the flag has zero
 *     cold-start.
 *   - Reads honour the flag: bucket when on, legacy when off (default).
 *   - A follow-up commit removes the legacy write path once every pod has
 *     the new code AND the read flag is flipped cluster-wide.
 *
 * Cardinality note: `peer-loads-bucket` is a single HASH with N fields
 * (N = live pod count). Memory is bounded by cluster size, not by time.
 *
 * Read first: `docs/proposals/distributed-core-integration/TECH-DEBT.md`
 * §TD-20.
 */

'use strict';

const os = require('os');

const KEY_PREFIX = 'peer-load:';
const BUCKET_KEY = 'peer-loads-bucket';
const TS_ZSET_KEY = 'peer-load-ts';

// Flag — when true, getPeerLoadMap reads from the new bucket. Writes always
// dual-write regardless of the flag so the bucket is warm by the time
// operators flip it.
function bucketReadsEnabled() {
  const v = process.env.PEER_LOAD_USE_BUCKET;
  return v === 'true' || v === '1' || v === 'yes';
}

// Bounded prune cadence — every Nth publish tick the writer trims stale
// entries out of the bucket + ZSET. 12 ticks × default 5s = ~60s between
// prunes; with a 30s staleAfterMs that's two-stale-windows of headroom
// without spamming Redis on every tick.
const PRUNE_EVERY_N_TICKS = 12;

class PeerLoadGossip {
  /**
   * @param {object} opts
   * @param {object} [opts.redisMesh] - RedisMeshState-like object exposing
   *   `{ connected, client }`. When absent or disconnected, start/stop become
   *   no-ops so callers don't have to special-case Redis-less boot paths.
   * @param {string} opts.nodeId - this pod's stable node identifier.
   * @param {number} [opts.intervalMs=5000] - sample/publish cadence.
   * @param {number} [opts.staleAfterMs=30000] - readers ignore entries whose
   *   `ts` is older than this; matches the existing 30s "alive" window.
   */
  constructor({ redisMesh, nodeId, intervalMs = 5000, staleAfterMs = 30000 } = {}) {
    if (!nodeId) {
      throw new TypeError('PeerLoadGossip: nodeId is required');
    }
    this.redisMesh = redisMesh || null;
    this.nodeId = nodeId;
    this.intervalMs = intervalMs;
    this.staleAfterMs = staleAfterMs;
    this.timer = null;
    this._key = `${KEY_PREFIX}${nodeId}`;
    // TTL = 3 × stale window so a key always survives at least one missed
    // tick before Redis evicts it. Reader's `ts`-based filter is the source
    // of truth for "is this entry recent enough".
    this._ttlSeconds = Math.max(1, Math.ceil((staleAfterMs / 1000) * 3));
    // Tick counter for the bounded bucket prune. Every writer trims the
    // bucket every PRUNE_EVERY_N_TICKS publishes — KEYS-free, bounded by
    // cluster size.
    this._tickCount = 0;
  }

  _isReady() {
    return Boolean(this.redisMesh && this.redisMesh.connected && this.redisMesh.client);
  }

  /**
   * Begin periodic publication. `loadSampler()` is called every `intervalMs`
   * and must return a `{ egressBps, channelCount, cpuPct }` object (sync or
   * async). Sampler errors are logged and swallowed — gossip must never take
   * the data plane down.
   *
   * No-op when Redis isn't wired (mirrors the rest of the app's Redis-less
   * dev path).
   */
  start(loadSampler) {
    if (typeof loadSampler !== 'function') {
      throw new TypeError('PeerLoadGossip.start: loadSampler must be a function');
    }
    if (!this._isReady()) return;
    if (this.timer) return; // already running

    const tick = async () => {
      try {
        const sample = await loadSampler();
        await this._publish(sample);
      } catch (err) {
        // Swallow — surfacing this as console.warn keeps it visible without
        // crashing the SFU loop. Same posture as startStatsReporting.
        log.warn({ err: err && err.message }, 'sample/publish failed');
      }
    };

    this.timer = setInterval(tick, this.intervalMs);
    if (typeof this.timer.unref === 'function') this.timer.unref();
    // Fire one sample immediately so a fresh pod is visible to peers without
    // waiting `intervalMs`. Errors are isolated by `tick()`.
    tick();
  }

  async _publish(sample) {
    if (!this._isReady()) return;
    const safe = sample && typeof sample === 'object' ? sample : {};
    const now = Date.now();
    const payload = {
      egressBps: String(Number(safe.egressBps) || 0),
      channelCount: String(Number(safe.channelCount) || 0),
      sessionCount: String(Number(safe.sessionCount) || 0),
      cpuPct: String(Number(safe.cpuPct) || 0),
      // Topology-enrichment fields (hub#topology-enrich): surfaced through
      // /api/cluster/topology so an operator can answer "which pod is
      // carrying the most viewers / bitrate for this channel?" from one
      // HTTP call rather than scraping Prometheus per-pod. Optional in the
      // sampler — defaults to 0 when the sampler doesn't compute them
      // (old pods in a mixed-version cluster keep publishing the original
      // 4 fields; readers tolerate missing keys).
      localConsumers: String(Number(safe.localConsumers) || 0),
      localProducers: String(Number(safe.localProducers) || 0),
      pipedProducers: String(Number(safe.pipedProducers) || 0),
      pipeCount: String(Number(safe.pipeCount) || 0),
      activeChannels: String(Number(safe.activeChannels) || 0),
      ts: String(now)
    };
    const client = this.redisMesh.client;

    // ── Legacy per-pod HASH write (kept during dual-write rollout) ────────
    await client.hSet(this._key, payload);
    // Best-effort TTL refresh; if `expire` fails we still have the live
    // `ts` filter on the read side.
    try { await client.expire(this._key, this._ttlSeconds); } catch (_) { /* noop */ }

    // ── Bucket write (new schema, always-on dual-write) ───────────────────
    //
    // Single-key HSET + ZADD instead of one-key-per-pod with TTL.
    //  - HSET peer-loads-bucket <nodeId> <JSON-encoded-payload>
    //  - ZADD peer-load-ts <ts> <nodeId>
    //
    // The JSON encoding keeps the read side to a single HGETALL — no
    // multi-field nesting at the redis-protocol level.
    try {
      const json = JSON.stringify(payload);
      await client.hSet(BUCKET_KEY, this.nodeId, json);
    } catch (err) {
      log.warn({ err: err && err.message }, 'bucket hSet failed');
    }
    try {
      // Both `score, member` and `{score, value}` are tolerated by node-redis
      // v4/v5; the positional form matches the surface used by the legacy
      // mock-redis in test/peer-load.test.js.
      await client.zAdd(TS_ZSET_KEY, { score: now, value: this.nodeId });
    } catch (err) {
      log.warn({ err: err && err.message }, 'bucket zAdd failed');
    }

    // Periodic bounded prune. Every Nth writer-tick we trim entries whose
    // freshness ZSET score is older than the stale window. This replaces
    // the per-key TTL eviction that the legacy schema relied on.
    this._tickCount = (this._tickCount + 1) | 0;
    if (this._tickCount % PRUNE_EVERY_N_TICKS === 0) {
      // Don't await — prune is best-effort housekeeping; we don't want
      // a slow ZRANGEBYSCORE to delay the next sample.
      this._pruneBucket(now).catch((err) => {
        log.warn({ err: err && err.message }, 'bucket prune failed');
      });
    }
  }

  /**
   * Bounded prune of the bucket schema.
   *
   * `ZRANGEBYSCORE peer-load-ts -inf <now-staleAfterMs>` returns the IDs of
   * pods that haven't published within the stale window. We then `HDEL`
   * those IDs out of the bucket HASH and `ZREM` them from the ZSET. No
   * SCAN, no KEYS — just sorted-set range + targeted deletes. Bounded by
   * the count of stale entries, not by cluster size.
   *
   * @param {number} now
   */
  async _pruneBucket(now) {
    if (!this._isReady()) return;
    const client = this.redisMesh.client;
    const cutoff = now - this.staleAfterMs;
    let stale = [];
    try {
      // Tolerate both classic (-inf / +inf strings) and numeric callers —
      // node-redis v4/v5 accept either. The cutoff is exclusive on the
      // upper bound so a pod whose ts === cutoff is still considered live.
      const got = await client.zRangeByScore(TS_ZSET_KEY, '-inf', `(${cutoff}`);
      if (Array.isArray(got)) stale = got;
    } catch (err) {
      log.warn({ err: err && err.message }, 'bucket prune zRangeByScore failed');
      return;
    }
    if (!stale.length) return;
    try {
      // node-redis hDel accepts (key, field) or (key, [fields]); pass an
      // array so a single round trip handles all stale entries.
      await client.hDel(BUCKET_KEY, stale);
    } catch (err) {
      log.warn({ err: err && err.message, count: stale.length }, 'bucket prune hDel failed');
    }
    try {
      await client.zRem(TS_ZSET_KEY, stale);
    } catch (err) {
      log.warn({ err: err && err.message, count: stale.length }, 'bucket prune zRem failed');
    }
  }

  /**
   * Stop the publish interval and remove this pod's key. Idempotent. Safe to
   * call from `shutdown()` even when start() was a no-op.
   */
  async stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (!this._isReady()) return;
    const client = this.redisMesh.client;
    // Legacy per-pod key cleanup.
    try {
      await client.del(this._key);
    } catch (err) {
      log.warn({ err: err && err.message }, 'failed to delete own key on stop');
    }
    // Bucket cleanup — yank ourselves out of both the HASH and freshness
    // ZSET so a graceful shutdown takes us out of cluster snapshots
    // immediately rather than waiting for the next prune.
    try {
      await client.hDel(BUCKET_KEY, this.nodeId);
    } catch (err) {
      log.warn({ err: err && err.message }, 'bucket hDel on stop failed');
    }
    try {
      await client.zRem(TS_ZSET_KEY, this.nodeId);
    } catch (err) {
      log.warn({ err: err && err.message }, 'bucket zRem on stop failed');
    }
  }

  /**
   * RebalancePolicy-shaped peer-load provider.
   *
   * `distributed-core`'s upstream `RebalancePolicy({ peerLoadProvider })`
   * expects an async function returning `Map<nodeId, totalLoad>` where
   * `totalLoad` is a single number. We reduce the rich gossip map to that
   * shape using `egressBps` (bytes/s) as the cost dimension — that's the
   * dominant scarce resource for an SFU and matches the TD-20 spec.
   *
   * Bind this to a long-lived instance and pass the bound method:
   *
   *     const policy = new RebalancePolicy({
   *       peerLoadProvider: gossip.peerLoadProvider.bind(gossip),
   *     });
   *
   * No-op when redis isn't wired (returns an empty Map). RebalancePolicy
   * should treat an empty provider response as "abstain" rather than
   * "everyone is at zero load."
   *
   * @returns {Promise<Map<string, number>>}
   */
  async peerLoadProvider() {
    const out = new Map();
    const rich = await this.getPeerLoadMap();
    for (const [id, info] of rich) {
      // Weighted composite score: egress bandwidth is the dominant cost
      // (1 byte/s = 1 unit), then session count carries a 1000-byte/s
      // equivalent weight (1 session ≈ 1KB/s of fixed signaling overhead),
      // then channel count gets 5000-byte/s equivalent (each owned
      // channel costs a recording task + HLS muxer + thumbnail worker,
      // significant fixed overhead even at 0 viewers). CPU percentage
      // is the multiplicative dampener — at 90% CPU, the same load
      // costs nearly 10× more "weight" because we're approaching the
      // CPU wall.
      //
      // The formula is intentionally simple — the goal isn't a perfect
      // cost model, it's "any of {bandwidth, sessions, channels, CPU}
      // hitting the wall triggers rebalancing." A perfectly-tuned
      // multi-dim score is task-118-of-the-future.
      const egress = Number(info.egressBps) || 0;
      const sessions = Number(info.sessionCount) || 0;
      const channels = Number(info.channelCount) || 0;
      const cpuPct = Math.min(95, Number(info.cpuPct) || 0);
      const cpuMultiplier = 1 + (cpuPct / 100) * 5;
      const composite = (egress + sessions * 1000 + channels * 5000) * cpuMultiplier;
      out.set(id, composite);
    }
    return out;
  }

  /**
   * Snapshot of every live pod's last-known load.
   *
   * Interface contract: returns `Map<nodeId, payload>` where `payload` is
   * the rich `{egressBps, channelCount, sessionCount, cpuPct, localConsumers,
   * localProducers, pipedProducers, pipeCount, activeChannels, ts}` shape.
   * Callers (ChannelRouter, peerLoadProvider) destructure these fields by
   * name — the contract is the same in both legacy and bucket modes.
   *
   * Read path selection:
   *   - `PEER_LOAD_USE_BUCKET=true` → `_getPeerLoadMapBucket()` (one HGETALL
   *     + one ZRANGEBYSCORE; bounded by cluster size).
   *   - otherwise → `_getPeerLoadMapLegacy()` (KEYS scan + N HGETALL — the
   *     blocking pattern E1 flagged).
   *
   * @returns {Promise<Map<string, object>>}
   */
  async getPeerLoadMap() {
    if (!this._isReady()) return new Map();
    if (bucketReadsEnabled()) {
      return this._getPeerLoadMapBucket();
    }
    return this._getPeerLoadMapLegacy();
  }

  /**
   * Legacy KEYS-scan-based read path.
   *
   * `KEYS peer-load:*` + per-pod `HGETALL` — O(N) round-trips and a
   * blocking KEYS call. Kept as the default while operators bake the
   * bucket schema; flip `PEER_LOAD_USE_BUCKET=true` to switch reads over.
   */
  async _getPeerLoadMapLegacy() {
    const out = new Map();
    const client = this.redisMesh.client;
    let keys = [];
    try {
      keys = await client.keys(`${KEY_PREFIX}*`);
    } catch (err) {
      log.warn({ err: err && err.message }, 'keys scan failed');
      return out;
    }
    const now = Date.now();
    for (const key of keys) {
      let h;
      try {
        h = await client.hGetAll(key);
      } catch (_) {
        continue;
      }
      if (!h || !h.ts) continue;
      const ts = Number(h.ts);
      if (!Number.isFinite(ts)) continue;
      if (now - ts >= this.staleAfterMs) continue; // stale; let TTL clean it
      const id = key.slice(KEY_PREFIX.length);
      if (!id) continue;
      out.set(id, decodeEntry(h, ts));
    }
    return out;
  }

  /**
   * Bucket-based read path.
   *
   * ONE round trip for the bucket HASH (`HGETALL peer-loads-bucket`), one
   * for the freshness ZSET (`ZRANGEBYSCORE peer-load-ts -inf
   * <now-staleAfterMs>`). The ZSET tells us which IDs are stale; we drop
   * those without ever touching them in the HASH.
   *
   * Cardinality: `peer-loads-bucket` is a single HASH with one field per
   * live pod. Memory is bounded by cluster size, not by time — there are
   * no per-key TTLs, and the periodic prune in `_pruneBucket` keeps the
   * tail trimmed even when pods die without calling `stop()`.
   */
  async _getPeerLoadMapBucket() {
    const out = new Map();
    const client = this.redisMesh.client;
    let bucket = {};
    try {
      bucket = (await client.hGetAll(BUCKET_KEY)) || {};
    } catch (err) {
      log.warn({ err: err && err.message }, 'bucket hGetAll failed');
      return out;
    }
    const now = Date.now();
    const cutoff = now - this.staleAfterMs;
    // Build a quick "stale" set from the freshness ZSET so we can skip
    // decoding entries we'd just throw away. `(` makes the upper bound
    // exclusive — pods at exactly the cutoff are kept.
    let staleIds = new Set();
    try {
      const got = await client.zRangeByScore(TS_ZSET_KEY, '-inf', `(${cutoff}`);
      if (Array.isArray(got)) staleIds = new Set(got);
    } catch (err) {
      // ZSET miss isn't fatal — the per-entry `ts` filter below still
      // catches stale entries. Just log and continue.
      log.warn({ err: err && err.message }, 'bucket zRangeByScore failed');
    }
    for (const [id, raw] of Object.entries(bucket)) {
      if (!id || staleIds.has(id)) continue;
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (_) {
        continue; // tolerate malformed entries silently
      }
      if (!parsed || !parsed.ts) continue;
      const ts = Number(parsed.ts);
      if (!Number.isFinite(ts)) continue;
      // Defence-in-depth: even if the ZSET disagrees, drop entries whose
      // payload timestamp is past the stale window. Keeps the contract
      // identical to the legacy path's `now - ts >= staleAfterMs` filter.
      if (now - ts >= this.staleAfterMs) continue;
      out.set(id, decodeEntry(parsed, ts));
    }
    return out;
  }
}

/**
 * Shared decode for a single entry. Accepts either the raw HGETALL
 * string-map from the legacy schema or the JSON-decoded object from the
 * bucket schema — both expose the same field names, just with different
 * value types. `Number(...) || 0` normalizes both.
 *
 * Missing fields decode as 0 — keeps mixed-version clusters honest
 * (old-code pods may not publish the topology-enrichment fields yet).
 */
function decodeEntry(src, ts) {
  return {
    egressBps: Number(src.egressBps) || 0,
    channelCount: Number(src.channelCount) || 0,
    sessionCount: Number(src.sessionCount) || 0,
    cpuPct: Number(src.cpuPct) || 0,
    localConsumers: Number(src.localConsumers) || 0,
    localProducers: Number(src.localProducers) || 0,
    pipedProducers: Number(src.pipedProducers) || 0,
    pipeCount: Number(src.pipeCount) || 0,
    activeChannels: Number(src.activeChannels) || 0,
    ts
  };
}

/**
 * Default load sampler.
 *
 * Derives the three load fields from whatever subset of dependencies happens
 * to be wired:
 *
 *   - egressBps:    sum of producer bitrates from `transportManager.getProducerStats()`
 *   - channelCount: `channelOwnership.list().length`
 *   - cpuPct:       1-min loadavg / numCPUs × 100
 *
 * Each source is optional; missing pieces fall back to zero so the sampler
 * always produces a complete shape.
 *
 * Returns a sync function-friendly value (Promise or plain object) so it
 * composes with `gossip.start(defaultLoadSampler.bind(null, deps))`.
 */
function defaultLoadSampler(deps) {
  const safeDeps = deps && typeof deps === 'object' ? deps : {};

  // egressBps — primary signal for SFU placement (bandwidth is the
  // scarce resource). Three sources in priority order:
  //   1. qoeCollector.nodeStats.totalBitrateBps — aggregate from
  //      mediasoup producer.getStats() across all transports. The
  //      authoritative number, refreshed every 5s by QoeCollector's
  //      own loop. Free to read.
  //   2. transportManager.getProducerStats() — legacy hook; supports
  //      either a flat number, array of {bitrate,bytesPerSec,egressBps},
  //      or object keyed by producerId. Kept for backward compat.
  //   3. 0 (idle pod, or stats not yet available post-boot).
  let egressBps = 0;
  try {
    const qoe = safeDeps.qoeCollector;
    if (qoe && qoe.nodeStats && Number.isFinite(qoe.nodeStats.totalBitrateBps)) {
      egressBps = qoe.nodeStats.totalBitrateBps;
    } else {
      const tm = safeDeps.transportManager;
      if (tm && typeof tm.getProducerStats === 'function') {
        const stats = tm.getProducerStats();
        if (typeof stats === 'number' && Number.isFinite(stats)) {
          egressBps = stats;
        } else if (Array.isArray(stats)) {
          for (const s of stats) {
            if (!s) continue;
            const v = Number(s.egressBps ?? s.bitrate ?? s.bytesPerSec ?? 0);
            if (Number.isFinite(v)) egressBps += v;
          }
        } else if (stats && typeof stats === 'object') {
          for (const v of Object.values(stats)) {
            const n = Number(v && (v.egressBps ?? v.bitrate ?? v.bytesPerSec ?? v));
            if (Number.isFinite(n)) egressBps += n;
          }
        }
      }
    }
  } catch (_) { egressBps = 0; }

  // channelCount — owned channels on this pod.
  let channelCount = 0;
  try {
    const co = safeDeps.channelOwnership;
    if (co && typeof co.list === 'function') {
      const list = co.list();
      channelCount = Array.isArray(list) ? list.length : 0;
    }
  } catch (_) { channelCount = 0; }

  // sessionCount — active producers + consumers. Captures viewer fanout
  // separately from channel count; one channel with 100 viewers shows
  // up as 1 channel + 101 sessions. Used by autoscaling decisions
  // independent of bandwidth (passthrough audio is cheap-Mbps,
  // expensive-session-management).
  let sessionCount = 0;
  try {
    const tm = safeDeps.transportManager;
    if (tm) {
      const p = (typeof tm.getProducerCount === 'function') ? tm.getProducerCount() : 0;
      const c = (typeof tm.getConsumerCount === 'function') ? tm.getConsumerCount() : 0;
      sessionCount = (Number(p) || 0) + (Number(c) || 0);
    }
  } catch (_) { sessionCount = 0; }

  // cpuPct — per-worker CPU when mediasoup worker handles are wired,
  // else fall back to 1-min loadavg normalized by core count.
  //
  // mediasoup worker.getResourceUsage() returns rusage stats from the
  // c++ worker process. ru_utime + ru_stime are cumulative — we'd need
  // delta-over-time for instantaneous %. The simpler proxy:
  // `os.loadavg()[0]/cores` already reflects total host load including
  // all workers, fine for a single-worker pod (the default). When
  // mediasoup is configured with NUM_WORKERS > 1 the loadavg also
  // includes them. So loadavg is the right signal for k8s-pod sizing.
  //
  // The `worker` dep is reserved for future per-worker breakdown
  // (multi-worker fan-out diagnostics, not autoscaling).
  let cpuPct = 0;
  try {
    const cores = (typeof os.cpus === 'function' && os.cpus().length) || 1;
    const load1 = os.loadavg()[0];
    if (Number.isFinite(load1)) {
      cpuPct = Math.max(0, Math.min(100, (load1 / cores) * 100));
    }
  } catch (_) { cpuPct = 0; }

  // hub#topology-enrich — additional per-pod totals surfaced through
  // /api/cluster/topology. Each is best-effort; missing dependencies
  // produce 0 rather than a throw so the periodic publish never breaks.
  let localConsumers = 0;
  let localProducers = 0;
  let pipedProducers = 0;
  let pipeCount = 0;
  let activeChannels = 0;
  try {
    const tm = safeDeps.transportManager;
    if (tm && tm.transports && typeof tm.transports.values === 'function') {
      // Count consumers/producers off the transport.appData maps the same
      // way fanout-snapshot.js does (entry.transport.appData.{consumers,
      // producers}.size). Also pre-build a per-room consumer count so
      // activeChannels (rooms with >0 local consumer transports) falls
      // out of the same single pass.
      const consumerRooms = new Set();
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
      activeChannels = consumerRooms.size;
      if (typeof tm.getPipeTransportCount === 'function') {
        const pc = tm.getPipeTransportCount();
        if (Number.isFinite(pc)) pipeCount = pc;
      } else if (tm.pipeTransports && typeof tm.pipeTransports.size === 'number') {
        pipeCount = tm.pipeTransports.size;
      }
    }
    // Piped-in producers: producers owned by a remote pod that have been
    // piped to a local router. Mesh pipe manager tracks them; absent that,
    // fall back to scanning room.producers for entries flagged as piped.
    // Best-effort — when neither source is present we leave the count at 0
    // rather than fabricate a number from local-producer totals.
    const mpm = safeDeps.meshPipeManager;
    if (mpm) {
      if (typeof mpm.getPipedProducerCount === 'function') {
        const v = mpm.getPipedProducerCount();
        if (Number.isFinite(v)) pipedProducers = v;
      } else if (mpm.pipedProducers && typeof mpm.pipedProducers.size === 'number') {
        pipedProducers = mpm.pipedProducers.size;
      }
    }
  } catch (_) {
    // Defensive — partial data is acceptable; the sampler must never throw.
  }

  return {
    egressBps,
    channelCount,
    sessionCount,
    cpuPct,
    localConsumers,
    localProducers,
    pipedProducers,
    pipeCount,
    activeChannels,
  };
}

module.exports = PeerLoadGossip;
module.exports.PeerLoadGossip = PeerLoadGossip;
module.exports.defaultLoadSampler = defaultLoadSampler;
module.exports.KEY_PREFIX = KEY_PREFIX;
module.exports.BUCKET_KEY = BUCKET_KEY;
module.exports.TS_ZSET_KEY = TS_ZSET_KEY;
