'use strict';

/**
 * Cluster-wide viewer count per channel, pushed to stage and chat sockets.
 *
 * Counting is local and cheap; sharing is periodic and per pod, never per
 * viewer:
 *
 *   - WebRTC viewers: every tick this pod counts its own committed WHEP
 *     transports (the transport-map entries whep.js marks with `whepViewer`),
 *     de-duplicated per channel by the viewer key whep.js chose (the token
 *     identity when there is one, else the transport id).
 *   - HLS viewers: an HLS player has no connection to count, only the
 *     manifest it re-fetches every few seconds while it plays. Each manifest
 *     request notes the viewer's key (playback-token viewer id or session,
 *     else a hash of address and user agent) with a last-seen time in memory;
 *     the HLS count is the number of distinct keys seen within the sliding
 *     window (LVS_HLS_VIEWER_WINDOW_MS, default 30 s). It is an estimate:
 *     viewers behind one NAT with the same browser count once, and a player
 *     whose requests are spread over several pods counts once per pod.
 *
 *   - Every tick (LVS_VIEWER_COUNT_INTERVAL_MS, default 2 s) the pod writes
 *     its counts into one Redis hash per channel, one field per pod:
 *
 *       viewers:pods:{<arn>}   HASH  <nodeId> -> "<whep>:<hls>:<writtenAtMs>"
 *
 *     with the key's expiry pushed out to the staleness window (three ticks,
 *     at least 6 s). Redis has no per-field expiry before 7.4, so the write
 *     time travels in the value: readers ignore (and delete) fields older
 *     than the window, which is how a dead pod's count expires. A channel
 *     nobody is publishing counts for loses the whole key.
 *
 *     A pod whose count for a channel drops to zero deletes its field once.
 *     Redis traffic is one pipelined write per channel with local viewers
 *     per tick, whatever the audience size.
 *
 *   - The channel total is the sum of the fresh fields. A pod reads it for
 *     every channel it has a reason to know about (local viewers, a
 *     subscribed stage socket, a chat socket), all in one pipeline per tick.
 *
 * Push: each pod delivers frames to its OWN sockets only (registered sinks;
 * see stageWsServer and chatWsServer), so no cross-pod fan-out is needed:
 * every pod reads the same hash and converges on the same value within a
 * tick. Frames are coalesced:
 *   - at most one per channel per tick;
 *   - only when the value moved by at least one display step from the last
 *     value sent (the hysteresis);
 *   - from 1000 viewers up the value is rounded to three significant figures
 *     (1234 -> 1230, 123456 -> 123000) and flagged `approximate`, so a large
 *     audience changes the frame only about every 0.1-1 % of movement rather
 *     than on every join.
 *
 * Peak viewers: when a channel's total exceeds the peak this pod last
 * recorded for the channel's open stream session, `peakViewers` on the
 * session record is raised (a compare-and-set in Redis, so pods racing on
 * the same session keep the maximum).
 */

const log = require('../log').child({ subsystem: 'viewer-counts' });
const { keys: streamSessionKeys } = require('./streamSessionStore');

const KEY_PREFIX = 'viewers:pods:';
const countsKey = (arn) => `${KEY_PREFIX}{${arn}}`;
const arnFromKey = (key) => {
  const body = key.slice(KEY_PREFIX.length);
  return body.startsWith('{') && body.endsWith('}') ? body.slice(1, -1) : body;
};

const DEFAULT_INTERVAL_MS = 2000;
const DEFAULT_HLS_WINDOW_MS = 30_000;
const DEFAULT_HLS_MAX_PER_CHANNEL = 100_000;
const MIN_STALE_MS = 6000;
const EXACT_BELOW = 1000;

function positiveIntEnv(name, fallback, env = process.env) {
  const n = parseInt(env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Display step for a count: 1 below 1000, then three significant figures. */
function displayStep(n) {
  if (!Number.isFinite(n) || n < EXACT_BELOW) return 1;
  return 10 ** (Math.floor(Math.log10(n)) - 2);
}

/** The value pushed for a raw count: exact below 1000, else 3 significant figures. */
function displayCount(n) {
  const step = displayStep(n);
  return step === 1 ? n : Math.round(n / step) * step;
}

/** Parse one hash field value: "<whep>:<hls>:<writtenAtMs>". */
function parseField(v) {
  if (typeof v !== 'string') return null;
  const parts = v.split(':');
  if (parts.length !== 3) return null;
  const [whep, hls, at] = parts.map(Number);
  if (![whep, hls, at].every(Number.isFinite)) return null;
  return { whep, hls, at };
}

// Raise peakViewers on an existing, still-open session record.
const RAISE_PEAK_LUA = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if redis.call('HEXISTS', KEYS[1], 'endTime') == 1 then return 0 end
local cur = tonumber(redis.call('HGET', KEYS[1], 'peakViewers') or '0') or 0
local n = tonumber(ARGV[1])
if n > cur then
  redis.call('HSET', KEYS[1], 'peakViewers', ARGV[1])
  return n
end
return cur
`;

class ViewerCounts {
  /**
   * @param {object} opts
   * @param {object} [opts.redis]  RedisMeshState (with `.client`) or a raw node-redis client
   * @param {string} opts.nodeId
   * @param {object} [opts.transportManager]  local transports (`.transports` Map)
   * @param {number} [opts.intervalMs]
   * @param {number} [opts.hlsWindowMs]
   * @param {number} [opts.hlsMaxPerChannel]
   * @param {() => number} [opts.now]
   */
  constructor({
    redis, nodeId, transportManager,
    intervalMs = positiveIntEnv('LVS_VIEWER_COUNT_INTERVAL_MS', DEFAULT_INTERVAL_MS),
    hlsWindowMs = positiveIntEnv('LVS_HLS_VIEWER_WINDOW_MS', DEFAULT_HLS_WINDOW_MS),
    hlsMaxPerChannel = positiveIntEnv('LVS_HLS_VIEWER_MAX_PER_CHANNEL', DEFAULT_HLS_MAX_PER_CHANNEL),
    now = Date.now,
  } = {}) {
    this.redis = redis || null;
    this.nodeId = nodeId || process.env.NODE_ID || 'local';
    this.transportManager = transportManager || null;
    this.intervalMs = intervalMs;
    this.staleMs = Math.max(MIN_STALE_MS, intervalMs * 3);
    this.hlsWindowMs = hlsWindowMs;
    this.hlsMaxPerChannel = hlsMaxPerChannel;
    this._now = now;
    this._hls = new Map();        // arn -> Map<viewerKey, lastSeenMs>
    this._published = new Set(); // arns this pod has a hash field for
    this._emitted = new Map();    // arn -> { raw, viewerCount, approximate, at }
    this._peaks = new Map();      // arn -> { streamId, peak }
    this._sinks = new Set();
    this._timer = null;
    this._ticking = null;
  }

  /** The raw node-redis client, or null (resolved per call: RedisMeshState swaps it on reconnect). */
  get _client() {
    const r = this.redis;
    if (!r) return null;
    if (typeof r.hSet === 'function') return r;
    if (r.connected === false) return null;
    if (r.client && typeof r.client.hSet === 'function') return r.client;
    return null;
  }

  // ── Local counting ──────────────────────────────────────────────────────

  /** Note an HLS manifest request from `viewerKey` on `arn`. Memory only. */
  noteHlsViewer(arn, viewerKey) {
    if (!arn || viewerKey === undefined || viewerKey === null || viewerKey === '') return;
    let seen = this._hls.get(arn);
    if (!seen) { seen = new Map(); this._hls.set(arn, seen); }
    const key = String(viewerKey);
    if (!seen.has(key) && seen.size >= this.hlsMaxPerChannel) return;
    seen.set(key, this._now());
  }

  _pruneHls() {
    const cutoff = this._now() - this.hlsWindowMs;
    for (const [arn, seen] of this._hls) {
      for (const [key, at] of seen) if (at < cutoff) seen.delete(key);
      if (seen.size === 0) this._hls.delete(arn);
    }
  }

  /** This pod's counts: Map<arn, { whep, hls }>, channels with nobody omitted. */
  localCounts() {
    this._pruneHls();
    const out = new Map();
    const tm = this.transportManager;
    if (tm && tm.transports && typeof tm.transports.values === 'function') {
      const keysByArn = new Map();
      for (const entry of tm.transports.values()) {
        if (!entry || entry.type !== 'consumer' || !entry.whepViewer || !entry.roomId) continue;
        let set = keysByArn.get(entry.roomId);
        if (!set) { set = new Set(); keysByArn.set(entry.roomId, set); }
        set.add(entry.whepViewer.key);
      }
      for (const [arn, set] of keysByArn) out.set(arn, { whep: set.size, hls: 0 });
    }
    for (const [arn, seen] of this._hls) {
      const cur = out.get(arn) || { whep: 0, hls: 0 };
      cur.hls = seen.size;
      out.set(arn, cur);
    }
    return out;
  }

  // ── Cluster aggregation ────────────────────────────────────────────────

  /** Write this pod's counts (and withdraw channels that dropped to zero). */
  async publish(local = this.localCounts()) {
    const c = this._client;
    if (!c) return false;
    const now = this._now();
    const m = c.multi();
    let ops = 0;
    for (const [arn, n] of local) {
      const key = countsKey(arn);
      m.hSet(key, this.nodeId, `${n.whep}:${n.hls}:${now}`);
      m.pExpire(key, this.staleMs);
      ops += 1;
    }
    const withdrawn = [];
    for (const arn of this._published) {
      if (!local.has(arn)) { m.hDel(countsKey(arn), this.nodeId); withdrawn.push(arn); ops += 1; }
    }
    if (ops === 0) return true;
    await m.exec();
    for (const arn of withdrawn) this._published.delete(arn);
    for (const arn of local.keys()) this._published.add(arn);
    return true;
  }

  _sumFields(fields, now, staleFields) {
    const out = { total: 0, whep: 0, hls: 0 };
    for (const [node, raw] of Object.entries(fields || {})) {
      const f = parseField(raw);
      if (!f || now - f.at > this.staleMs) { staleFields.push(node); continue; }
      out.whep += f.whep;
      out.hls += f.hls;
    }
    out.total = out.whep + out.hls;
    return out;
  }

  /**
   * Cluster totals for several channels in one round trip.
   * @returns {Promise<Map<string, {total:number, whep:number, hls:number}>|null>}
   *   null when Redis is unavailable and the count cannot be shared.
   */
  async readTotals(arns, local = null) {
    const list = [...arns];
    const c = this._client;
    if (!c) {
      // No shared store (single-node dev): this pod's own counts are the
      // cluster's. Only when there is no Redis object at all — a configured
      // Redis that is down is "cannot measure", not zero.
      if (this.redis) return null;
      const counts = local || this.localCounts();
      const out = new Map();
      for (const arn of list) {
        const n = counts.get(arn) || { whep: 0, hls: 0 };
        out.set(arn, { total: n.whep + n.hls, whep: n.whep, hls: n.hls });
      }
      return out;
    }
    if (list.length === 0) return new Map();
    const m = c.multi();
    for (const arn of list) m.hGetAll(countsKey(arn));
    const replies = await m.exec();
    const now = this._now();
    const out = new Map();
    const cleanup = [];
    list.forEach((arn, i) => {
      const stale = [];
      out.set(arn, this._sumFields(replies[i], now, stale));
      if (stale.length) cleanup.push([arn, stale]);
    });
    if (cleanup.length) {
      const d = c.multi();
      for (const [arn, nodes] of cleanup) d.hDel(countsKey(arn), nodes);
      d.exec().catch(() => {});
    }
    return out;
  }

  /** Cluster counts for one channel: { total, whep, hls } or null when unmeasurable. */
  async getCounts(arn) {
    try {
      const totals = await this.readTotals([arn]);
      return totals ? totals.get(arn) : null;
    } catch (err) {
      log.warn({ err: err.message, arn }, 'viewer count read failed');
      return null;
    }
  }

  /** Every channel with a live count in Redis: Map<arn, total>. SCAN, for admin views. */
  async getAllCounts() {
    const out = new Map();
    const c = this._client;
    if (!c) {
      for (const [arn, n] of this.localCounts()) out.set(arn, n.whep + n.hls);
      return out;
    }
    const arns = [];
    for await (const page of c.scanIterator({ MATCH: `${KEY_PREFIX}*`, COUNT: 500 })) {
      for (const key of Array.isArray(page) ? page : [page]) arns.push(arnFromKey(key));
    }
    for (let i = 0; i < arns.length; i += 500) {
      const totals = await this.readTotals(arns.slice(i, i + 500));
      for (const [arn, t] of totals || []) out.set(arn, t.total);
    }
    return out;
  }

  // ── Push ───────────────────────────────────────────────────────────────

  /**
   * Register a local delivery target.
   * @param {{ arns: () => Iterable<string>, push: (arn: string, update: object) => void }} sink
   * @returns {() => void} unregister
   */
  addSink(sink) {
    if (!sink || typeof sink.arns !== 'function' || typeof sink.push !== 'function') return () => {};
    this._sinks.add(sink);
    return () => { this._sinks.delete(sink); };
  }

  /** The last value pushed for `arn` on this pod, for briefing a new socket. */
  current(arn) {
    const e = this._emitted.get(arn);
    if (!e) return null;
    return { viewerCount: e.viewerCount, approximate: e.approximate, occurredAt: new Date(e.at).toISOString() };
  }

  _interestArns(local) {
    const arns = new Set(local.keys());
    for (const sink of this._sinks) {
      try { for (const arn of sink.arns()) if (arn) arns.add(arn); } catch (_) { /* a sink's failure is its own */ }
    }
    return arns;
  }

  /** Decide whether `raw` is worth a frame, and record it if so. */
  _coalesce(arn, raw) {
    const prev = this._emitted.get(arn);
    if (prev) {
      const step = displayStep(Math.max(raw, prev.raw));
      if (Math.abs(raw - prev.raw) < step) return null;
      const viewerCount = displayCount(raw);
      if (viewerCount === prev.viewerCount && (raw >= EXACT_BELOW) === prev.approximate) return null;
    }
    const update = { viewerCount: displayCount(raw), approximate: raw >= EXACT_BELOW, at: this._now() };
    this._emitted.set(arn, { raw, ...update });
    return { viewerCount: update.viewerCount, approximate: update.approximate, occurredAt: new Date(update.at).toISOString() };
  }

  _deliver(arn, update) {
    for (const sink of this._sinks) {
      try { sink.push(arn, update); } catch (err) {
        log.warn({ err: err && err.message, arn }, 'viewer count sink failed');
      }
    }
  }

  async _raisePeak(arn, total) {
    const c = this._client;
    if (!c || total <= 0) return;
    const streamId = await c.get(streamSessionKeys.currentKey(arn));
    if (!streamId) return;
    const known = this._peaks.get(arn);
    if (known && known.streamId === streamId && total <= known.peak) return;
    const result = await c.eval(RAISE_PEAK_LUA, {
      keys: [streamSessionKeys.sessionKey(arn, streamId)],
      arguments: [String(total)],
    });
    this._peaks.set(arn, { streamId, peak: Math.max(total, Number(result) || 0) });
  }

  /** One round: publish local counts, read totals, push changes, raise peaks. */
  async tick() {
    if (this._ticking) return this._ticking;
    this._ticking = (async () => {
      const local = this.localCounts();
      try {
        await this.publish(local);
      } catch (err) {
        log.warn({ err: err.message }, 'viewer count publish failed');
      }
      const interest = this._interestArns(local);
      // Forget channels nobody here cares about any more.
      for (const arn of this._emitted.keys()) if (!interest.has(arn)) this._emitted.delete(arn);
      for (const arn of this._peaks.keys()) if (!interest.has(arn)) this._peaks.delete(arn);
      if (interest.size === 0) return;
      let totals;
      try {
        totals = await this.readTotals(interest, local);
      } catch (err) {
        log.warn({ err: err.message }, 'viewer count read failed');
        return;
      }
      if (!totals) return;
      for (const [arn, t] of totals) {
        const update = this._coalesce(arn, t.total);
        if (update) this._deliver(arn, update);
        if (local.has(arn)) {
          this._raisePeak(arn, t.total).catch((err) => {
            log.debug({ err: err.message, arn }, 'peak viewers update failed');
          });
        }
      }
    })();
    try { await this._ticking; } finally { this._ticking = null; }
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => { this.tick().catch(() => {}); }, this.intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  /** Stop ticking and withdraw this pod's fields so its viewers stop counting at once. */
  async stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    const c = this._client;
    if (!c || this._published.size === 0) return;
    try {
      const m = c.multi();
      for (const arn of this._published) m.hDel(countsKey(arn), this.nodeId);
      await m.exec();
    } catch (err) {
      log.warn({ err: err.message }, 'viewer count withdraw on stop failed');
    }
    this._published.clear();
  }

  /**
   * The ViewerTracker-shaped view the channel routes and GetStream read
   * (`deps.viewerTracker`). Reads come from the aggregate; adds feed the
   * in-memory HLS window; WebRTC viewers are counted from the transport map,
   * so their add/remove calls are no-ops. No per-viewer Redis writes.
   */
  trackerView() {
    return {
      addViewer: async (arn, viewerId, type) => { if (type === 'hls') this.noteHlsViewer(arn, viewerId); },
      removeViewer: async () => {},
      getViewerCount: async (arn) => {
        const c = await this.getCounts(arn);
        return c ? c.total : null;
      },
      getViewerCountsByKind: async (arn) => this.getCounts(arn),
      getAllViewerCounts: async () => {
        try { return await this.getAllCounts(); } catch (err) {
          log.warn({ err: err.message }, 'viewer count scan failed');
          return new Map();
        }
      },
      startTTLRefresh: () => {},
      stopTTLRefresh: () => {},
      shutdown: async () => this.stop(),
    };
  }
}

/**
 * Viewer-count fields for a channel or stream response:
 *   { viewerCount: number|null, viewerCountByTransport?: { whep, hls } }
 * null when the count cannot be measured (no tracker, Redis unreachable).
 */
async function viewerCountFields(deps, arn) {
  const vc = deps && deps.viewerCounts;
  if (!vc || typeof vc.getCounts !== 'function') return { viewerCount: null };
  const c = await vc.getCounts(arn);
  if (!c) return { viewerCount: null };
  return { viewerCount: c.total, viewerCountByTransport: { whep: c.whep, hls: c.hls } };
}

module.exports = {
  ViewerCounts,
  viewerCountFields,
  displayCount,
  displayStep,
  countsKey,
  parseField,
  DEFAULT_INTERVAL_MS,
  DEFAULT_HLS_WINDOW_MS,
};
