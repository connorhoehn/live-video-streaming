const log = require('../log').child({ subsystem: 'peer-load' });
/**
 * @deprecated LEGACY — Redis-backed load gossip. Superseded by
 * ClusterAdapter.publishLoad() which uses gossip-native PubSub
 * (no Redis dependency). This file is retained only for the legacy
 * (USE_DISTRIBUTED_CORE=false) path. New code should not import this.
 *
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
 * Schema (HASH per pod):
 *
 *     peer-load:<nodeId>  →  { egressBps, channelCount, cpuPct, ts }
 *
 * Each key carries TTL = `staleAfterMs / 1000 * 3` so a dead pod's hash
 * evicts on its own. Live readers additionally filter by `now - ts <
 * staleAfterMs` to ignore stragglers.
 *
 * Read first: `docs/proposals/distributed-core-integration/TECH-DEBT.md`
 * §TD-20.
 */

'use strict';

const os = require('os');

const KEY_PREFIX = 'peer-load:';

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
    const payload = {
      egressBps: String(Number(safe.egressBps) || 0),
      channelCount: String(Number(safe.channelCount) || 0),
      cpuPct: String(Number(safe.cpuPct) || 0),
      ts: String(Date.now())
    };
    const client = this.redisMesh.client;
    await client.hSet(this._key, payload);
    // Best-effort TTL refresh; if `expire` fails we still have the live
    // `ts` filter on the read side.
    try { await client.expire(this._key, this._ttlSeconds); } catch (_) { /* noop */ }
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
    try {
      await this.redisMesh.client.del(this._key);
    } catch (err) {
      log.warn({ err: err && err.message }, 'failed to delete own key on stop');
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
      out.set(id, Number(info.egressBps) || 0);
    }
    return out;
  }

  /**
   * Snapshot of every live pod's last-known load.
   *
   * @returns {Promise<Map<string, {egressBps:number, channelCount:number, cpuPct:number, ts:number}>>}
   */
  async getPeerLoadMap() {
    const out = new Map();
    if (!this._isReady()) return out;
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
      out.set(id, {
        egressBps: Number(h.egressBps) || 0,
        channelCount: Number(h.channelCount) || 0,
        cpuPct: Number(h.cpuPct) || 0,
        ts
      });
    }
    return out;
  }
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

  // egressBps — best-effort sum across producers. The shape of
  // getProducerStats() isn't pinned yet, so accept either an array of
  // `{bitrate|bytesPerSec|egressBps}` objects or a flat number.
  let egressBps = 0;
  try {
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

  // cpuPct — 1-min loadavg normalized by core count, capped at 100.
  let cpuPct = 0;
  try {
    const cores = (typeof os.cpus === 'function' && os.cpus().length) || 1;
    const load1 = os.loadavg()[0];
    if (Number.isFinite(load1)) {
      cpuPct = Math.max(0, Math.min(100, (load1 / cores) * 100));
    }
  } catch (_) { cpuPct = 0; }

  return { egressBps, channelCount, cpuPct };
}

module.exports = PeerLoadGossip;
module.exports.PeerLoadGossip = PeerLoadGossip;
module.exports.defaultLoadSampler = defaultLoadSampler;
module.exports.KEY_PREFIX = KEY_PREFIX;
