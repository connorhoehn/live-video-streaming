const log = require('../log').child({ subsystem: 'transport' });
/**
 * Enhanced Transport Manager - Handles WebRTC and Pipe transports
 * Integrated from sample_cluster architecture
 */

const EventEmitter = require('events');
const metrics = require('../observability/metrics');
const ProducerReaper = require('./ProducerReaper');
const { parseCapEnv } = require('../config/caps');
const { negotiateProducerRtpParameters } = require('../whip/sdpUtils');
const { ActiveSpeakerManager } = require('./ActiveSpeakerManager');

// Grace window after ICE goes 'disconnected' before we force-close the transport.
// Mediasoup's 'disconnected' is recoverable (consecutive STUN check failures); a
// real browser refresh / network drop will follow with 'closed' or stay stuck.
// Tightened from 12s → 4s after the "ghost producer" incident, then walked
// back to 8s after the 4s window started killing healthy publishers whose STUN
// consent blipped during normal browser jitter (ffmpeg SIGTERM'd mid-recording
// at ~73s into the call). 8s is past the typical momentary-jitter window
// (~1-2s STUN check failures) but still well below the "ghost tile is visible
// to humans" threshold.
const ICE_DISCONNECT_GRACE_MS = parseInt(process.env.ICE_DISCONNECT_GRACE_MS, 10) || 20000;

// Mediasoup's ICE consent freshness check: once a transport is connected we
// expect periodic STUN binding-request/response exchanges. After this many
// seconds of no response, mediasoup itself transitions the transport to
// 'disconnected' which feeds into our _attachAutoCleanup grace timer. The
// shipped default is 30s — too slow for a tab that was force-killed. 5s was
// too aggressive and demoted live publishers whose consent traffic blipped
// during normal network jitter. 12s is a calmer middle ground: still ~3×
// faster than default, but well past the WiFi-rebind / wake-from-sleep window
// that previously masqueraded as a dead publisher.
const ICE_CONSENT_TIMEOUT_S = parseInt(process.env.ICE_CONSENT_TIMEOUT_S, 10) || 25;

// Minimum gap mediasoup leaves between two key frame requests (PLI/FIR) it
// sends to a publisher for one video producer (ProducerOptions
// .keyFrameRequestDelay; mediasoup's default is 0 = forward every request).
// Each WHEP join fires several requestKeyFrame() calls and loss recovery
// adds more, so a join storm on a broadcast otherwise makes the publisher
// emit key frames back to back — big bitrate spikes and a quality collapse
// for everyone. With a delay the first request still goes out at once and
// later ones inside the window collapse into one, sent when it ends; the
// resulting key frame reaches every consumer. 1000 ms keeps a late joiner's
// wait for its first decodable frame to about a second at worst (it shares
// the key frame another join just asked for) while capping the publisher
// at roughly one forced key frame per second. 0 disables the throttle.
const KEYFRAME_REQUEST_DELAY_MS = (() => {
  const raw = process.env.LVS_KEYFRAME_REQUEST_DELAY_MS;
  if (raw === undefined || raw === '') return 1000;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 1000;
})();

// Floor for the outgoing (SFU → viewer) bandwidth estimate on consumer
// transports. Default 0 = mediasoup's own estimate decides, so a viewer
// with less downlink than the publisher's top layer gets a lower simulcast
// layer instead of sustained loss. A floor only makes sense for local dev
// over loopback TCP (kubectl port-forward), where transport-cc misreads
// TCP-coalesced arrivals as heavy jitter and collapses the estimate to
// ~10 kbps so only sparse key frames reach the browser; set
// LVS_MIN_OUTGOING_BITRATE=2000000 there to restore the old 2 Mbps floor.
// The value configured under webRtcTransport (app.js) is deliberately NOT
// used: it is a hard-coded 2 Mbps that applied the dev workaround to every
// deployment.
function _resolveMinOutgoingBitrate(config) {
  const raw = process.env.LVS_MIN_OUTGOING_BITRATE;
  if (raw !== undefined && raw !== '') {
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }
  return Number(config.minOutgoingBitrate) > 0 ? Number(config.minOutgoingBitrate) : 0;
}

// Per-pod admission control. Read on every admission so tests can bump the
// ceiling by setting MAX_TRANSPORTS_PER_POD. We warn at 80% capacity and
// refuse new transports at 100%. Unset → 1000; an explicit 0 / `unlimited`
// means no cap (it used to fall back to 1000 — see src/config/caps.js).
// The cap is host-level: it counts every entry in `transports` (WebRTC
// plus the plain/direct recording + RTMP entries other managers register)
// across ALL mediasoup workers, so spreading rooms over workers does not
// raise or split it.
function _maxTransportsPerPod() {
  return parseCapEnv('MAX_TRANSPORTS_PER_POD', 1000);
}

/**
 * Auto-close a transport when its peer has gone away. Without this, a browser
 * refresh (no DELETE sent on the WHIP resource) leaks the transport, its
 * producer(s), the room participant, recording session, and any source-producer
 * registry claims — the next publish attempt then conflicts with the held
 * resources. The actual cleanup chain lives on producer.observer.once('close')
 * in src/api/channels/whip.js; this just ensures it fires.
 *
 * Triggers:
 *   - icestatechange === 'closed'  → terminal, close immediately
 *   - icestatechange === 'disconnected' → start grace timer; cancel on reconnect
 *   - dtlsstatechange === 'failed' | 'closed' → close immediately
 */
function _attachAutoCleanup(transport) {
  let graceTimer = null;
  let closed = false;

  const close = (reason) => {
    if (closed) return;
    closed = true;
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
    log.info({ transportId: transport.id, reason }, 'auto-closing transport (peer gone)');
    try { transport.close(); } catch (e) {
      log.warn({ transportId: transport.id, err: e.message }, 'transport.close() threw');
    }
  };

  transport.on('icestatechange', (state) => {
    if (state === 'connected' || state === 'completed') {
      if (graceTimer) {
        log.info({ transportId: transport.id }, 'ICE recovered — cancelling auto-close timer');
        clearTimeout(graceTimer); graceTimer = null;
      }
      return;
    }
    if (state === 'disconnected') {
      if (graceTimer || closed) return;
      log.info({ transportId: transport.id, graceMs: ICE_DISCONNECT_GRACE_MS }, 'ICE disconnected — arming auto-close timer');
      graceTimer = setTimeout(() => close('ice-disconnect-grace-expired'), ICE_DISCONNECT_GRACE_MS);
      return;
    }
    if (state === 'closed') return close('ice-closed');
  });

  transport.on('dtlsstatechange', (state) => {
    if (state === 'failed' || state === 'closed') return close(`dtls-${state}`);
  });

  // If the transport closes for any other reason (manual, router shutdown,
  // worker died), clear our timer to avoid a stray close() on an already-dead
  // transport.
  transport.observer.once('close', () => {
    closed = true;
    if (graceTimer) { clearTimeout(graceTimer); graceTimer = null; }
  });
}

/**
 * Attach DTLS + ICE observers to a freshly-created WebRtcTransport so we can
 * record handshake latency + selected candidate-pair type in Prometheus.
 * Idempotent: safe to call once per transport.
 *
 * @param {object} transport  mediasoup WebRtcTransport
 * @param {object} [ctx]      caller context
 * @param {string} [ctx.arn]  channel arn (for producer transports — drives
 *                            the per-arn channel-ready signal). If omitted,
 *                            channel-ready is not emitted for this transport.
 * @param {string} [ctx.type] 'producer' | 'consumer' — only producer
 *                            transports emit channel-ready.
 */
function _attachWebRtcMetrics(transport, ctx) {
  const t0 = Date.now();
  let settled = false;
  const arn = ctx && ctx.arn;
  const isProducer = ctx && ctx.type === 'producer';
  const resolve = (result) => {
    if (settled) return;
    settled = true;
    const dur = (Date.now() - t0) / 1000;
    try { metrics.observeDtlsHandshake(result, dur); } catch (_) {}
  };
  transport.on('dtlsstatechange', (state) => {
    log.debug({ transportId: transport.id, dtlsState: state }, 'DTLS state change');
    if (state === 'connected') {
      resolve('success');
      // hub#1352 — channel-ready signal. The first WHIP publisher to
      // reach DTLS=connected on a given arn flips sfu_channel_ready=1
      // and emits a structured log. Disambiguates the 5 hangout failure
      // classes documented in
      // realtime-examples/e2e/tests/hangout/FAILURE-MODES.md without
      // requiring the on-call to correlate gateway timestamps with SFU
      // logs. The metrics module owns idempotency so multiple concurrent
      // publishers don't double-fire.
      if (isProducer && arn) {
        try {
          const wasFirst = metrics.markChannelReady(arn);
          if (wasFirst) {
            log.info({
              arn,
              transportId: transport.id,
              dtlsHandshakeDurSec: (Date.now() - t0) / 1000,
              event: 'channel-ready-for-join',
            }, 'channel ready for join (first WHIP publisher DTLS-connected)');
          }
        } catch (_) { /* defensive — metrics must not crash transports */ }
      }
    }
    else if (state === 'failed') {
      log.warn({ transportId: transport.id, dtlsState: state }, 'DTLS handshake failed');
      resolve('error');
    }
    else if (state === 'closed' && !settled) resolve('timeout');
  });
  // Mediasoup observer fires close for the transport lifecycle itself —
  // ensures we emit one sample per transport even if dtlsstatechange is
  // never hit (e.g. ICE failed before DTLS started).
  transport.observer.once('close', () => resolve('timeout'));

  // Track selected ICE pair whenever mediasoup swaps tuples.
  const onTupleChange = (tuple) => {
    if (!tuple) return;
    try {
      metrics.incIcePairSelected({
        local_type: tuple.localType || tuple.type || 'host',
        remote_type: tuple.remoteType || 'host',
        protocol: tuple.protocol || 'udp'
      });
    } catch (_) {}
  };
  transport.on('iceselectedtuplechange', onTupleChange);
  // On first ICE-connected, the tuple is attached to the transport.
  // Note: terminal-state close-on-fail logic lives in _attachAutoCleanup,
  // which catches a strictly larger set of cases (disconnected-with-grace,
  // closed, dtls-failed/closed). Don't duplicate it here.
  transport.on('icestatechange', (state) => {
    log.debug({ transportId: transport.id, iceState: state }, 'ICE state change');
    if (state === 'disconnected' || state === 'failed') {
      log.warn({ transportId: transport.id, iceState: state }, 'ICE connectivity lost');
    }
    if (state === 'connected' || state === 'completed') {
      onTupleChange(transport.iceSelectedTuple);
    }
  });
}


/**
 * ICE transport policy: which candidate transports this SFU offers.
 *
 * LVS_ICE_TRANSPORTS=udp|tcp|both overrides. Default: TCP-ONLY in
 * development, both (UDP preferred) otherwise.
 *
 * The dev default is the fix for the long-standing "first ~15s of a
 * call freeze/play in ~1s intervals" report — root-caused 2026-08-24:
 *
 *   1. On this dev host, SFU→Chrome UDP RTP silently never arrives
 *      (Chrome→SFU UDP STUN works, so UDP candidate pairs VALIDATE;
 *      kernel drop counters zero; macOS firewall off; cause of the
 *      one-way death un-diagnosed).
 *   2. mediasoup is ICE-lite: the selected tuple follows whichever
 *      valid remote tuple sent data most recently. Chrome's periodic
 *      checks re-selected tuples several times per second (measured:
 *      88 flips in 15s).
 *   3. Media flowed only during TCP-selected intervals; every
 *      UDP-selected interval was a black hole. ~40% of originals died
 *      and came back late as RTX clumps (measured 526 RTX to patch 116
 *      losses) — the freeze/play rhythm WAS the flap rhythm, healing
 *      at ~15s when ICE checks quiet down.
 *   4. TCP-only measured: 2-3 frames decoded EVERY 250ms window from
 *      t=1s, zero freezes. (This also corrects the 2026-06-03 lore
 *      blaming "loopback TCP" for BWE collapse — the estimator
 *      collapsed because of the flapping loss, and pure-TCP runs
 *      clean.)
 *
 * Production keeps UDP: real networks deliver it, and TCP-only there
 * would add head-of-line blocking for everyone to fix a loopback
 * pathology.
 */
function resolveIceTransportPolicy() {
  const env = (process.env.LVS_ICE_TRANSPORTS || '').toLowerCase();
  if (env === 'udp') return { enableUdp: true, enableTcp: false, preferUdp: true };
  if (env === 'tcp') return { enableUdp: false, enableTcp: true, preferUdp: false };
  if (env === 'both') return { enableUdp: true, enableTcp: true, preferUdp: true };
  if (process.env.NODE_ENV === 'development') {
    return { enableUdp: false, enableTcp: true, preferUdp: false };
  }
  const udp = process.env.ENABLE_UDP !== 'false';
  return { enableUdp: udp, enableTcp: true, preferUdp: udp };
}

class TransportManager extends EventEmitter {
  constructor(router, config = {}) {
    super();
    this.router = router;
    // Pull nested webRtcTransport options (legacy path) + top-level webRtcServer
    // (preferred path) into a flat config. Transport creation reads whichever
    // one is set.
    const nested = config.webRtcTransport || {};
    this.config = {
      // 2026-06-03 — bumped 1.5Mbps→5Mbps on the producer (incoming) side so
      // the SFU's receive-half doesn't cap a 1.2Mbps publisher when a
      // simulcast layer or screen-share burst pushes the instantaneous rate
      // above 1.5Mbps. Apples-to-apples with the consumer max we set below.
      maxIncomingBitrate: config.maxIncomingBitrate || nested.maxIncomingBitrate || 5000000,
      // 2026-06-03 — fallback bumped 1Mbps→2.5Mbps to skip BWE warmup on
      // fresh WHEP consumers (see constants.js + ConfigManager.js for the
      // full rationale). Callers that pin a value via config override win.
      initialAvailableOutgoingBitrate: config.initialAvailableOutgoingBitrate || nested.initialAvailableOutgoingBitrate || 2500000,
      minimumAvailableOutgoingBitrate: config.minimumAvailableOutgoingBitrate || nested.minimumAvailableOutgoingBitrate || 600000,
      // CONSUMER-side BWE floor (minOutgoingBitrate) is resolved below,
      // after the config spread — see _resolveMinOutgoingBitrate.
      maxOutgoingBitrate: config.maxOutgoingBitrate || nested.maxOutgoingBitrate || 5000000,
      listenIps: config.listenIps || nested.listenIps || [
        { ip: '0.0.0.0', announcedIp: process.env.MEDIASOUP_ANNOUNCED_IP || '127.0.0.1' },
      ],
      enableUdp: nested.enableUdp !== undefined ? nested.enableUdp : resolveIceTransportPolicy().enableUdp,
      enableTcp: nested.enableTcp !== undefined ? nested.enableTcp : resolveIceTransportPolicy().enableTcp,
      preferUdp: nested.preferUdp !== undefined ? nested.preferUdp : resolveIceTransportPolicy().preferUdp,
      webRtcServer: config.webRtcServer || null,
      ...config,
    };
    // Resolved after the spread so LVS_MIN_OUTGOING_BITRATE beats a
    // top-level config value (the spread would otherwise re-apply it).
    this.config.minOutgoingBitrate = _resolveMinOutgoingBitrate(config);

    // iceServers: optional TURN/STUN config. Surfaced to clients in transport
    // params / SDP so peers behind symmetric NAT can relay through coturn.
    this.iceServers = config.iceServers || nested.iceServers || null;

    this.transports = new Map();
    this.pipeTransports = new Map();
    // Backstop reaper for the "ghost producer" failure mode: if a transport
    // gets stuck in iceState=disconnected / dtlsState=failed beyond the
    // _attachAutoCleanup grace timer (e.g. mediasoup never fires the state
    // change because the consent loop never started), the reaper force-
    // closes it on a 5s heartbeat. Unref'd timer so it doesn't keep the
    // process alive on shutdown.
    this._reaper = new ProducerReaper({ transports: this.transports });
    this._reaper.start();
    // Reverse indexes: producerId/consumerId → transportId. Previously
    // getProducer / getConsumer / getTransportForProducer scanned every
    // transport's appData Maps (O(N) per lookup). Recording + WHEP +
    // mesh piping call these repeatedly per frame — at 1000 transports
    // on a hot pod this was a measurable CPU pull. Maintained in-line
    // with the existing appData.producers / appData.consumers Maps so
    // the legacy O(N) path is still correct as a fallback.
    this._producerIndex = new Map();
    this._consumerIndex = new Map();
    // Wave 6 Stream A6 — secondary index: arn → Set<transportId>. The
    // fanout-snapshot per-arn helpers (_localConsumerCount,
    // computePipeOrphanTargets) used to walk all transports per call
    // = O(arns × transports) per WHEP open AND close. At 10K arns × 1K
    // transports that was 10M iterations per WHEP. This Map turns those
    // lookups into O(per-arn-transports). Dual-written at every
    // transports.set/delete site below.
    this._transportsByArn = new Map();
    // Optional WorkerPool (app.js wires it). When set, a transport created
    // with a roomId lands on that room's worker (WorkerPool.acquireRoom),
    // and holds a placement reference until it closes. Without a pool
    // (unit tests, legacy callers) every transport uses this.router.
    this.workerPool = null;
    // Server-side active speaker + audio levels, per room, for the local
    // audio producers made by createProducer. Inert until a frame sink is
    // set (stageWsServer.attach points it at streamEventsHub).
    this.activeSpeakers = new ActiveSpeakerManager();
  }

  setWorkerPool(workerPool) {
    this.workerPool = workerPool || null;
  }

  /**
   * Resolve where a new WebRTC transport goes. Returns
   * { router, webRtcServer, workerIndex, placement }. A roomless transport
   * (no caller creates one since the legacy signalling paths were removed) keeps
   * this.router + the configured WebRtcServer.
   */
  _placeTransport(roomId) {
    if (this.workerPool && roomId && typeof this.workerPool.acquireRoom === 'function') {
      const t = this.workerPool.acquireRoom(roomId);
      return {
        router: t.router,
        webRtcServer: t.webRtcServer || this.config.webRtcServer || null,
        workerIndex: t.index,
        placement: t.placement,
      };
    }
    return { router: this.router, webRtcServer: this.config.webRtcServer || null, workerIndex: 0, placement: null };
  }

  _releasePlacement(roomId, placed) {
    if (!placed || !placed.placement || !this.workerPool) return;
    try { this.workerPool.releaseRoom(roomId, placed.placement); } catch (_) { /* never block close */ }
  }

  /** The router a room's transports live on (no placement side effects). */
  routerForRoom(roomId) {
    if (this.workerPool && typeof this.workerPool.routerForRoom === 'function') {
      const r = this.workerPool.routerForRoom(roomId);
      if (r) return r;
    }
    return this.router;
  }

  // ── Wave 6 Stream A6 secondary index helpers ──────────────────────────
  _indexTransportByArn(arn, transportId) {
    if (!arn || !transportId) return;
    let set = this._transportsByArn.get(arn);
    if (!set) { set = new Set(); this._transportsByArn.set(arn, set); }
    set.add(transportId);
  }
  _unindexTransportByArn(arn, transportId) {
    if (!arn || !transportId) return;
    const set = this._transportsByArn.get(arn);
    if (!set) return;
    set.delete(transportId);
    if (set.size === 0) this._transportsByArn.delete(arn);
  }
  /**
   * O(per-arn-transports) iterator over transport entries for `arn`.
   * Yields the same `{transport, type, createdAt, roomId, participantId}`
   * shape as `transports.get(id)`. Empty iterator when arn unknown.
   */
  *transportsForArn(arn) {
    if (!arn) return;
    const ids = this._transportsByArn.get(arn);
    if (!ids) return;
    for (const id of ids) {
      const info = this.transports.get(id);
      if (info) yield info;
    }
  }
  /**
   * O(1) check: does this pod hold at least one transport for `arn`?
   */
  hasTransportForArn(arn) {
    if (!arn) return false;
    const set = this._transportsByArn.get(arn);
    return !!(set && set.size > 0);
  }

  /**
   * Return the configured iceServers array (or null if none). API layers use
   * this to surface TURN/STUN to clients in transport params / SDP answers.
   */
  getIceServers() {
    return this.iceServers;
  }

  /**
   * Admission control: reject new transport creation once the pod has hit its
   * MAX_TRANSPORTS_PER_POD ceiling. Emits the sfu_pod_transport_count gauge
   * on every call so operators can graph the pod's headroom. WHIP/WHEP entry
   * handlers translate the thrown POD_AT_CAPACITY error into a 503 + Retry-After.
   */
  _admitTransport() {
    const max = _maxTransportsPerPod();
    const current = this.transports.size;
    try { metrics.setPodTransportCount(current); } catch (_) {}
    if (current >= max) {
      const err = new Error(`pod at capacity (${current}/${max} transports)`);
      err.code = 'POD_AT_CAPACITY';
      log.warn({ current, max }, 'admission control — rejecting transport: pod at capacity');
      throw err;
    }
    if (current >= Math.floor(max * 0.8)) {
      log.warn({ current, max }, 'admission control — pod >= 80% capacity');
    }
  }
  _countTransport(placed, kind) {
    if (!this.workerPool || !placed || typeof this.workerPool.incTransport !== 'function') return;
    try { this.workerPool.incTransport(placed.workerIndex, kind, placed.router && placed.router.id); } catch (_) {}
  }

  _onTransportGone(roomId, placed, kind) {
    if (!placed) return;
    if (this.workerPool && typeof this.workerPool.decTransport === 'function') {
      try { this.workerPool.decTransport(placed.workerIndex, kind, placed.router && placed.router.id); } catch (_) {}
    }
    this._releasePlacement(roomId, placed);
  }

  /**
   * Create WebRTC Producer Transport
   */
  async createProducerTransport(options = {}) {
    let placed = null;
    let registered = false;
    try {
      // Admission gate: refuse if pod is at MAX_TRANSPORTS_PER_POD. Throws
      // POD_AT_CAPACITY which WHIP translates into 503 + Retry-After. Runs
      // before router.createWebRtcTransport so we don't waste a port.
      this._admitTransport();
      const transportOptions = {
        enableUdp: this.config.enableUdp,
        enableTcp: this.config.enableTcp,
        preferUdp: this.config.preferUdp,
        initialAvailableOutgoingBitrate: this.config.initialAvailableOutgoingBitrate,
        // Aggressive ICE-consent timeout — see ICE_CONSENT_TIMEOUT_S header
        // comment. Drops the mediasoup default from 30s → 5s so a
        // hard-killed publisher transitions to 'disconnected' fast enough
        // that the grace timer + reaper can close it before a new joiner
        // WHEPs in and gets subscribed to the dead producer (ghost tile).
        iceConsentTimeout: ICE_CONSENT_TIMEOUT_S,
        ...options
      };
      // Prefer a shared WebRtcServer (pinned ports) so all transports can be
      // reached through a single kubectl port-forward. Falls back to per-transport
      // listenIps if no server was provided (legacy path, non-k8s deploys).
      // Room-affine placement: the room's worker supplies both the router
      // and its WebRtcServer (a WebRtcServer only serves transports of
      // routers on its own worker).
      placed = this._placeTransport(options.roomId);
      if (placed.webRtcServer) transportOptions.webRtcServer = placed.webRtcServer;
      else                     transportOptions.listenIps   = this.config.listenIps;
      if (this.iceServers) transportOptions.iceServers = this.iceServers;
      const transport = await placed.router.createWebRtcTransport(transportOptions);

      // Set max incoming bitrate
      if (this.config.maxIncomingBitrate) {
        try {
          await transport.setMaxIncomingBitrate(this.config.maxIncomingBitrate);
        } catch (error) {
          log.warn({ err: error, transportId: transport.id }, 'failed to set maxIncomingBitrate');
        }
      }

      this.transports.set(transport.id, {
        transport,
        type: 'producer',
        createdAt: new Date(),
        roomId: options.roomId,
        participantId: options.participantId,
        // H18: store the router id at create time so closeTransportsForWorker()
        // can filter transports belonging to a crashed worker's router without
        // requiring callers to pass a workerIndex through the call chain.
        routerId: placed.router && placed.router.id,
        // The router itself + its worker slot: canConsume() asks the
        // transport's own router, and the pool's per-worker counters are
        // keyed by slot.
        router: placed.router,
        workerIndex: placed.workerIndex,
      });
      registered = true;
      this._indexTransportByArn(options.roomId, transport.id);
      // W6 — auto-evict the entry on transport close. _attachAutoCleanup
      // closes the transport on ICE/DTLS failure but does NOT remove the
      // Map entry — every leaked entry is a dead reference that surfaces
      // in /api/diagnostics and bloats the WebRtcServer port table.
      transport.observer.once('close', () => {
        this.transports.delete(transport.id);
        this._unindexTransportByArn(options.roomId, transport.id);
        this._onTransportGone(options.roomId, placed, 'producer');
        // Belt-and-braces sweep of the reverse indexes — producer/consumer
        // observers normally fire on transport close and self-clean, but
        // if mediasoup races them the next getProducer() would resolve to
        // a deleted transport id. O(N) but only on transport close so
        // amortized cost is negligible.
        for (const [pid, tid] of this._producerIndex) {
          if (tid === transport.id) this._producerIndex.delete(pid);
        }
        for (const [cid, tid] of this._consumerIndex) {
          if (tid === transport.id) this._consumerIndex.delete(cid);
        }
        try { metrics.setPodTransportCount(this.transports.size); } catch (_) {}
      });
      try { metrics.setPodTransportCount(this.transports.size); } catch (_) {}
      this._countTransport(placed, 'producer');
      _attachWebRtcMetrics(transport, { arn: options.roomId, type: 'producer' });
      _attachAutoCleanup(transport);

      log.info({ transportId: transport.id, type: 'producer', roomId: options.roomId, participantId: options.participantId }, 'WebRTC transport created');
      this.emit('transportCreated', {
        transportId: transport.id,
        type: 'producer',
        roomId: options.roomId,
        participantId: options.participantId
      });

      return {
        id: transport.id,
        iceParameters: transport.iceParameters,
        iceCandidates: transport.iceCandidates,
        dtlsParameters: transport.dtlsParameters,
        iceServers: this.iceServers || undefined,
        transport
      };
    } catch (error) {
      // A failure before the transport was registered never reaches the
      // close observer, so give the placement reference back here.
      if (!registered) this._releasePlacement(options.roomId, placed);
      log.error({ err: error }, 'failed to create producer transport');
      throw error;
    }
  }

  /**
   * Create WebRTC Consumer Transport
   */
  async createConsumerTransport(options = {}) {
    let placed = null;
    let registered = false;
    try {
      // Admission gate: see createProducerTransport. WHEP translates the
      // thrown POD_AT_CAPACITY into 503 + Retry-After at the entry handler.
      this._admitTransport();
      const transportOptions = {
        enableUdp: this.config.enableUdp,
        enableTcp: this.config.enableTcp,
        preferUdp: this.config.preferUdp,
        initialAvailableOutgoingBitrate: this.config.initialAvailableOutgoingBitrate,
        // Same aggressive ICE-consent timeout as the producer path — a stuck
        // viewer that never sends consent responses should be reaped on the
        // same timeline so we don't pile up dead consumer transports either.
        iceConsentTimeout: ICE_CONSENT_TIMEOUT_S,
        ...options
      };
      // Prefer a shared WebRtcServer (pinned ports) so all transports can be
      // reached through a single kubectl port-forward. Falls back to per-transport
      // listenIps if no server was provided (legacy path, non-k8s deploys).
      // Room-affine placement: the room's worker supplies both the router
      // and its WebRtcServer (a WebRtcServer only serves transports of
      // routers on its own worker).
      placed = this._placeTransport(options.roomId);
      if (placed.webRtcServer) transportOptions.webRtcServer = placed.webRtcServer;
      else                     transportOptions.listenIps   = this.config.listenIps;
      if (this.iceServers) transportOptions.iceServers = this.iceServers;
      const transport = await placed.router.createWebRtcTransport(transportOptions);

      // Set max incoming bitrate (defensive — consumer transports don't
      // receive media, but mediasoup applies this to RTCP-FB feedback
      // shaping all the same. Cheap to set; matches producer-side behavior.)
      if (this.config.maxIncomingBitrate) {
        try {
          await transport.setMaxIncomingBitrate(this.config.maxIncomingBitrate);
        } catch (error) {
          log.warn({ err: error, transportId: transport.id }, 'failed to set maxIncomingBitrate');
        }
      }

      // Consumer-side BWE floor + ceiling. The floor is off unless
      // explicitly configured (LVS_MIN_OUTGOING_BITRATE, for the local-dev
      // loopback-TCP estimator collapse — see _resolveMinOutgoingBitrate);
      // with a floor set, mediasoup keeps sending at least that rate even
      // when the estimate says the viewer cannot take it, so simulcast
      // never steps down. setMaxOutgoingBitrate caps the ceiling.
      if (this.config.minOutgoingBitrate) {
        try {
          await transport.setMinOutgoingBitrate(this.config.minOutgoingBitrate);
        } catch (error) {
          // Mediasoup 3.13+ required; older workers lack the method. Log +
          // continue so the transport still comes up.
          log.warn({ err: error.message, transportId: transport.id }, 'failed to set minOutgoingBitrate (mediasoup <3.13?)');
        }
      }
      if (this.config.maxOutgoingBitrate) {
        try {
          await transport.setMaxOutgoingBitrate(this.config.maxOutgoingBitrate);
        } catch (error) {
          log.warn({ err: error.message, transportId: transport.id }, 'failed to set maxOutgoingBitrate (mediasoup <3.13?)');
        }
      }

      this.transports.set(transport.id, {
        transport,
        type: 'consumer',
        createdAt: new Date(),
        roomId: options.roomId,
        participantId: options.participantId,
        // H18: same router-id annotation as producer transports — lets
        // closeTransportsForWorker() filter without call-site changes.
        routerId: placed.router && placed.router.id,
        // The router itself + its worker slot: canConsume() asks the
        // transport's own router, and the pool's per-worker counters are
        // keyed by slot.
        router: placed.router,
        workerIndex: placed.workerIndex,
      });
      registered = true;
      this._indexTransportByArn(options.roomId, transport.id);
      // W6 — see createProducerTransport: auto-evict the Map entry on close
      // plus belt-and-braces reverse-index sweep.
      transport.observer.once('close', () => {
        this.transports.delete(transport.id);
        this._unindexTransportByArn(options.roomId, transport.id);
        this._onTransportGone(options.roomId, placed, 'consumer');
        for (const [pid, tid] of this._producerIndex) {
          if (tid === transport.id) this._producerIndex.delete(pid);
        }
        for (const [cid, tid] of this._consumerIndex) {
          if (tid === transport.id) this._consumerIndex.delete(cid);
        }
        try { metrics.setPodTransportCount(this.transports.size); } catch (_) {}
      });
      try { metrics.setPodTransportCount(this.transports.size); } catch (_) {}
      this._countTransport(placed, 'consumer');
      _attachWebRtcMetrics(transport, { arn: options.roomId, type: 'consumer' });
      _attachAutoCleanup(transport);

      log.info({ transportId: transport.id, type: 'consumer', roomId: options.roomId, participantId: options.participantId }, 'WebRTC transport created');
      this.emit('transportCreated', {
        transportId: transport.id,
        type: 'consumer',
        roomId: options.roomId,
        participantId: options.participantId
      });

      return {
        id: transport.id,
        iceParameters: transport.iceParameters,
        iceCandidates: transport.iceCandidates,
        dtlsParameters: transport.dtlsParameters,
        iceServers: this.iceServers || undefined,
        transport
      };
    } catch (error) {
      if (!registered) this._releasePlacement(options.roomId, placed);
      log.error({ err: error }, 'failed to create consumer transport');
      throw error;
    }
  }

  /**
   * Create Pipe Transport for cross-node communication
   */
  async createPipeTransport(options = {}) {
    try {
      // Use specified router or default to this.router
      const router = options.router || this.router;
      
      // Validate that we have a proper Mediasoup Router instance
      if (!router || typeof router.createPipeTransport !== 'function') {
        throw new Error(`Invalid router provided to createPipeTransport. Router must be a Mediasoup Router instance.`);
      }
      
      log.debug({ routerId: router.id }, 'creating pipe transport');
      
      // Create pipe transport using proper Mediasoup v3 API
      const listenInfo = {
        protocol: 'udp',
        ip: options.listenIp || this.config.listenIps[0].ip,
        port: options.port
      };
      if (options.announcedIp) {
        listenInfo.announcedAddress = options.announcedIp;
      }
      const pipeTransportOptions = {
        listenInfo,
        enableSctp: options.enableSctp !== undefined ? options.enableSctp : true,
        numSctpStreams: options.numSctpStreams || { OS: 1024, MIS: 1024 },
        enableRtx: options.enableRtx || false,
        enableSrtp: options.enableSrtp || false,
        appData: options.appData || {}
      };

      const transport = await router.createPipeTransport(pipeTransportOptions);

      // Store the pipe transport with the router reference
      this.pipeTransports.set(transport.id, {
        transport,
        router, // Store the actual Mediasoup Router instance
        type: 'pipe',
        createdAt: new Date(),
        sourceNode: options.sourceNode,
        destinationNode: options.destinationNode
      });

      log.info({ transportId: transport.id, sourceNode: options.sourceNode, destNode: options.destinationNode, routerId: router.id }, 'pipe transport created');
      this.emit('pipeTransportCreated', {
        transportId: transport.id,
        sourceNode: options.sourceNode,
        destinationNode: options.destinationNode
      });

      return {
        id: transport.id,
        ip: options.announcedIp || transport.tuple.localIp,
        port: transport.tuple.localPort,
        srtpParameters: transport.srtpParameters,
        transport
      };
    } catch (error) {
      log.error({ err: error }, 'failed to create pipe transport');
      throw error;
    }
  }

  /**
   * Connect WebRTC transport
   */
  async connectTransport(transportId, dtlsParameters) {
    const transportInfo = this.transports.get(transportId);
    if (!transportInfo) {
      throw new Error(`Transport ${transportId} not found`);
    }

    try {
      await transportInfo.transport.connect({ dtlsParameters });
      log.info({ transportId, dtlsRole: dtlsParameters.role }, 'transport connected');
      this.emit('transportConnected', { transportId, type: transportInfo.type });
      return { success: true };
    } catch (error) {
      log.error({ err: error, transportId }, 'failed to connect transport');
      throw error;
    }
  }

  /**
   * Connect Pipe transport
   */
  async connectPipeTransport(transportId, connectOptions) {
    const transportInfo = this.pipeTransports.get(transportId);
    if (!transportInfo) {
      throw new Error(`Pipe transport ${transportId} not found`);
    }

    try {
      await transportInfo.transport.connect(connectOptions);
      log.info({ transportId }, 'pipe transport connected');
      this.emit('pipeTransportConnected', { transportId });
      return { success: true };
    } catch (error) {
      log.error({ err: error, transportId }, 'failed to connect pipe transport');
      throw error;
    }
  }

  /**
   * Create producer on transport
   */
  async createProducer(transportId, producerOptions) {
    const transportInfo = this.transports.get(transportId);
    if (!transportInfo) {
      throw new Error(`Transport ${transportId} not found`);
    }

    if (transportInfo.type !== 'producer') {
      throw new Error(`Transport ${transportId} is not a producer transport`);
    }

    try {
      const options = { ...producerOptions };
      // WHIP hands over every offered codec in the offer's order (see
      // sdpUtils.buildRtpParameters); keep the first one this transport's
      // router supports. Throws UnsupportedError ("unsupported codec ...")
      // when none does — the WHIP handler answers that with 406.
      const routerCaps = transportInfo.router && transportInfo.router.rtpCapabilities;
      if (routerCaps && options.rtpParameters && Array.isArray(options.rtpParameters.codecs)) {
        options.rtpParameters = negotiateProducerRtpParameters(options.rtpParameters, routerCaps);
      }
      if (options.kind === 'video' && options.keyFrameRequestDelay === undefined
          && KEYFRAME_REQUEST_DELAY_MS > 0) {
        options.keyFrameRequestDelay = KEYFRAME_REQUEST_DELAY_MS;
      }
      const producer = await transportInfo.transport.produce(options);

      // Store producer in transport appData for easy retrieval
      if (!transportInfo.transport.appData) {
        transportInfo.transport.appData = {};
      }
      if (!transportInfo.transport.appData.producers) {
        transportInfo.transport.appData.producers = new Map();
      }
      transportInfo.transport.appData.producers.set(producer.id, producer);
      // Reverse index → O(1) getProducer / getTransportForProducer. Cleared
      // on producer.observer.close below so a stale producerId never resolves
      // to a freed transport entry.
      this._producerIndex.set(producer.id, transportId);

      const codecName = (producer.rtpParameters && producer.rtpParameters.codecs && producer.rtpParameters.codecs[0])
        ? producer.rtpParameters.codecs[0].mimeType
        : null;
      log.info({ producerId: producer.id, kind: producer.kind, transportId, codec: codecName }, 'producer created');

      // Log when producer closes
      producer.on('transportclose', () => {
        log.warn({ producerId: producer.id, kind: producer.kind, reason: 'transport-closed' }, 'producer closed');
      });
      producer.observer.on('close', () => {
        // Drop the reverse-index entry. Map.delete on a missing key is a
        // no-op so this is idempotent against transport-close racing with
        // explicit close().
        this._producerIndex.delete(producer.id);
        log.info({ producerId: producer.id, kind: producer.kind }, 'producer closed');
      });

      if (producer.kind === 'audio' && this.activeSpeakers.active) {
        const appData = producer.appData || {};
        this.activeSpeakers.addProducer({
          roomId: transportInfo.roomId,
          router: transportInfo.router || this.router,
          producer,
          participantId: appData.participantId || transportInfo.participantId,
          userId: appData.userId,
        }).catch(() => { /* addProducer never throws; belt and braces */ });
      }

      this.emit('producerCreated', {
        producerId: producer.id,
        transportId,
        kind: producer.kind,
        roomId: transportInfo.roomId,
        participantId: transportInfo.participantId
      });

      return {
        id: producer.id,
        kind: producer.kind,
        producer
      };
    } catch (error) {
      log.error({ err: error, transportId }, 'failed to create producer');
      throw error;
    }
  }

  /**
   * Create consumer on transport
   */
  async createConsumer(transportId, consumerOptions) {
    const transportInfo = this.transports.get(transportId);
    if (!transportInfo) {
      throw new Error(`Transport ${transportId} not found`);
    }

    if (transportInfo.type !== 'consumer') {
      throw new Error(`Transport ${transportId} is not a consumer transport`);
    }

    try {
      const consumer = await transportInfo.transport.consume(consumerOptions);
      
      // Store consumer in transport appData for easy retrieval
      if (!transportInfo.transport.appData) {
        transportInfo.transport.appData = {};
      }
      if (!transportInfo.transport.appData.consumers) {
        transportInfo.transport.appData.consumers = new Map();
      }
      transportInfo.transport.appData.consumers.set(consumer.id, consumer);
      // Reverse index → O(1) getConsumer / resumeConsumer lookups. Cleared
      // when the consumer closes (transport-close, producer-close, or
      // explicit close) via the observer; same idempotency note as for
      // producers above.
      this._consumerIndex.set(consumer.id, transportId);

      log.info({ consumerId: consumer.id, producerId: consumerOptions.producerId, kind: consumer.kind, transportId }, 'consumer created');

      // Log when consumer closes due to transport teardown (no action needed —
      // the transport close will destroy the consumer automatically).
      consumer.on('transportclose', () => {
        log.warn({ consumerId: consumer.id, kind: consumer.kind, reason: 'transport-closed' }, 'consumer closed');
      });

      // H17 fix: explicitly close the consumer when its upstream producer is gone.
      // Without this, the mediasoup C++ consumer object lives on, WHEP clients
      // hang waiting for media that will never arrive, and sfu_pod_transport_count
      // spikes until ICE consent times out (~25 s). consumer.close() is idempotent.
      consumer.on('producerclose', () => {
        log.info({ consumerId: consumer.id, kind: consumer.kind }, 'consumer closing — producer gone');
        try { consumer.close(); } catch (_) {}
        this.emit('consumerClosed', {
          consumerId:    consumer.id,
          transportId,
          reason:        'producer-closed',
          roomId:        transportInfo.roomId,
          participantId: transportInfo.participantId,
        });
      });

      // _consumerIndex cleanup: fires whenever the consumer closes (via producerclose
      // above, transport close, or an explicit consumer.close() call).
      if (consumer.observer && typeof consumer.observer.once === 'function') {
        consumer.observer.once('close', () => {
          this._consumerIndex.delete(consumer.id);
        });
      }

      this.emit('consumerCreated', {
        consumerId: consumer.id,
        transportId,
        producerId: consumerOptions.producerId,
        kind: consumer.kind,
        roomId: transportInfo.roomId,
        participantId: transportInfo.participantId
      });

      return {
        id: consumer.id,
        kind: consumer.kind,
        rtpParameters: consumer.rtpParameters,
        type: consumer.type,
        producerPaused: consumer.producerPaused,
        consumer
      };
    } catch (error) {
      log.error({ err: error, transportId }, 'failed to create consumer');
      throw error;
    }
  }

  /**
   * Create pipe producer (for cross-node communication)
   */
  async createPipeProducer(transportId, pipeOptions) {
    const transportInfo = this.pipeTransports.get(transportId);
    if (!transportInfo) {
      throw new Error(`Pipe transport ${transportId} not found`);
    }

    try {
      const pipeProducer = await transportInfo.transport.produce(pipeOptions);
      
      log.info({ producerId: pipeProducer.id, kind: pipeProducer.kind, transportId, originalProducerId: pipeOptions.id }, 'pipe producer created');
      this.emit('pipeProducerCreated', {
        pipeProducerId: pipeProducer.id,
        transportId,
        originalProducerId: pipeOptions.id
      });

      return {
        id: pipeProducer.id,
        kind: pipeProducer.kind,
        producer: pipeProducer
      };
    } catch (error) {
      log.error({ err: error, transportId }, 'failed to create pipe producer');
      throw error;
    }
  }

  /**
   * Create pipe consumer (for cross-node communication)
   */
  /**
   * Create pipe consumer using canonical Mediasoup v3 pattern
   * This method assumes the producer is already available on the router
   * connected to the pipe transport (either locally or piped from another router)
   */
  async createPipeConsumer(transportId, consumerOptions) {
    const transportInfo = this.pipeTransports.get(transportId);
    if (!transportInfo) {
      log.warn({ transportId }, 'pipe transport not found for consumer creation');
      throw new Error(`Pipe transport ${transportId} not found`);
    }

    try {
      const producerId = consumerOptions.producerId || consumerOptions;
      log.debug({ transportId, producerId }, 'creating pipe consumer');

      // Follow the canonical Mediasoup v3 pattern: transport.consume({ producerId })
      const pipeConsumer = await transportInfo.transport.consume({ producerId });
      
      if (!pipeConsumer) {
        log.error({ transportId, producerId }, 'pipe consumer creation returned undefined');
        throw new Error(`Failed to create pipe consumer for producer ${producerId}`);
      }

      log.info({ consumerId: pipeConsumer.id, producerId, kind: pipeConsumer.kind, transportId }, 'pipe consumer created');
      this.emit('pipeConsumerCreated', {
        pipeConsumerId: pipeConsumer.id,
        transportId,
        producerId
      });

      return {
        id: pipeConsumer.id,
        kind: pipeConsumer.kind,
        rtpParameters: pipeConsumer.rtpParameters,
        paused: pipeConsumer.producerPaused,
        consumer: pipeConsumer
      };
    } catch (error) {
      log.error({ err: error, transportId }, 'failed to create pipe consumer');
      throw error;
    }
  }

  /**
   * Close transport
   */
  async closeTransport(transportId) {
    const webrtcTransport = this.transports.get(transportId);
    const pipeTransport = this.pipeTransports.get(transportId);
    
    const transportInfo = webrtcTransport || pipeTransport;
    if (!transportInfo) {
      return false;
    }

    try {
      // BUG-1 fix: the observer.once('close') handler wired in
      // createProducerTransport / createConsumerTransport is the single
      // source of truth for Map.delete + _unindexTransportByArn. Calling
      // transport.close() here triggers that observer synchronously (our
      // fake) or asynchronously (real mediasoup), which removes the entry.
      // We must NOT also call transports.delete / _unindexTransportByArn
      // here — that was the dual-ownership that caused any future teardown
      // state to be applied twice. Pipe transports have no observer handler
      // wired, so we still handle them inline.
      if (webrtcTransport) {
        transportInfo.transport.close(); // observer.once('close') does the rest
      } else {
        transportInfo.transport.close();
        this.pipeTransports.delete(transportId);
      }

      log.info({ transportId, type: transportInfo.type }, 'transport closed');
      this.emit('transportClosed', { transportId, type: transportInfo.type });
      return true;
    } catch (error) {
      log.error({ err: error, transportId }, 'failed to close transport');
      return false;
    }
  }

  /**
   * Close every WebRTC transport (publisher and viewer) this pod holds for
   * `arn`. Used by channel DELETE. Each close goes through closeTransport(),
   * so the per-transport observer chain removes the map/index entries, closes
   * the transport's producers and consumers, and releases the worker placement.
   * Pipe transports are not arn-scoped and are left to the mesh pipe manager.
   *
   * @param {string} arn
   * @returns {Promise<number>} number of transports closed
   */
  async closeRoomTransports(arn) {
    if (!arn) return 0;
    // Snapshot: each close mutates _transportsByArn via the observer handler.
    const ids = Array.from(this._transportsByArn.get(arn) || []);
    let closed = 0;
    for (const id of ids) {
      if (await this.closeTransport(id)) closed++;
    }
    if (closed > 0) log.info({ arn, closed }, 'closed all transports for channel');
    return closed;
  }

  /**
   * Get transport by ID
   */
  getTransport(transportId) {
    return this.transports.get(transportId) || this.pipeTransports.get(transportId);
  }

  /**
   * Get all transports for a room
   */
  getRoomTransports(roomId) {
    const roomTransports = [];
    
    for (const [transportId, transportInfo] of this.transports.entries()) {
      if (transportInfo.roomId === roomId) {
        roomTransports.push({
          id: transportId,
          ...transportInfo
        });
      }
    }
    
    return roomTransports;
  }

  /**
   * Get all transports for a participant
   */
  getParticipantTransports(participantId) {
    const participantTransports = [];
    
    for (const [transportId, transportInfo] of this.transports.entries()) {
      if (transportInfo.participantId === participantId) {
        participantTransports.push({
          id: transportId,
          ...transportInfo
        });
      }
    }
    
    return participantTransports;
  }

  /**
   * Get transport statistics
   */
  async getTransportStats(transportId) {
    const transportInfo = this.getTransport(transportId);
    if (!transportInfo) {
      return null;
    }

    try {
      const stats = await transportInfo.transport.getStats();
      return {
        transportId,
        type: transportInfo.type,
        createdAt: transportInfo.createdAt,
        stats
      };
    } catch (error) {
      log.error({ err: error, transportId }, 'failed to get transport stats');
      return null;
    }
  }

  /**
   * Get global transport statistics
   */
  getGlobalStats() {
    return {
      totalWebRtcTransports: this.transports.size,
      totalPipeTransports: this.pipeTransports.size,
      producerTransports: Array.from(this.transports.values()).filter(t => t.type === 'producer').length,
      consumerTransports: Array.from(this.transports.values()).filter(t => t.type === 'consumer').length,
      transportsByRoom: this.getTransportsByRoom(),
      transportsByParticipant: this.getTransportsByParticipant()
    };
  }

  /**
   * Helper: Get transports grouped by room
   */
  getTransportsByRoom() {
    const byRoom = {};
    for (const [transportId, transportInfo] of this.transports.entries()) {
      if (transportInfo.roomId) {
        if (!byRoom[transportInfo.roomId]) {
          byRoom[transportInfo.roomId] = [];
        }
        byRoom[transportInfo.roomId].push({
          id: transportId,
          type: transportInfo.type,
          participantId: transportInfo.participantId
        });
      }
    }
    return byRoom;
  }

  /**
   * Helper: Get transports grouped by participant
   */
  getTransportsByParticipant() {
    const byParticipant = {};
    for (const [transportId, transportInfo] of this.transports.entries()) {
      if (transportInfo.participantId) {
        if (!byParticipant[transportInfo.participantId]) {
          byParticipant[transportInfo.participantId] = [];
        }
        byParticipant[transportInfo.participantId].push({
          id: transportId,
          type: transportInfo.type,
          roomId: transportInfo.roomId
        });
      }
    }
    return byParticipant;
  }

  /**
   * Force-close every transport (WebRTC + pipe) and clear the maps.
   *
   * Used by the worker-restart hardening path (src/app.js:restartWorker).
   * When the mediasoup worker dies, every transport on the old router is
   * silently orphaned — mediasoup raises 'transport.routerClosed' but app
   * code doesn't react, so WHIP/WHEP clients see a successful response and
   * then hang forever (no media, no error event). Force-closing the
   * transports here propagates a clean `transport-closed` event to all
   * producers/consumers, which lets clients reconnect via the LB instead
   * of waiting on a dead channel.
   *
   * Returns the total number of transports that were closed so the caller
   * can log it. Idempotent: safe to call on an empty manager.
   */
  closeAll() {
    const webrtcCount = this.transports.size;
    const pipeCount = this.pipeTransports.size;
    const total = webrtcCount + pipeCount;

    log.info({ webrtcCount, pipeCount }, 'force-closing all transports');

    // Stop the heartbeat reaper first — once we're force-closing everything
    // there's no point in it firing a tick on an already-empty Map (and on
    // worker-restart paths we want the timer dropped fast).
    if (this._reaper) this._reaper.stop();

    for (const [transportId, transportInfo] of this.transports) {
      try {
        transportInfo.transport.close();
      } catch (err) {
        log.warn({ err: err.message, transportId }, 'error force-closing WebRTC transport');
      }
    }
    this.transports.clear();
    // Per-transport observer.close handlers self-clean these as the
    // mediasoup objects close, but on force-shutdown we may not give
    // those listeners time to run before the worker process exits. Wipe
    // explicitly so stale ids never resolve.
    this._producerIndex.clear();
    this._consumerIndex.clear();

    for (const [transportId, transportInfo] of this.pipeTransports) {
      try {
        transportInfo.transport.close();
      } catch (err) {
        log.warn({ err: err.message, transportId }, 'error force-closing pipe transport');
      }
    }
    this.pipeTransports.clear();

    return total;
  }

  /**
   * Wave 9.4 / H18 — evict stale transport handles that belonged to a crashed
   * mediasoup worker's router.
   *
   * Called from app.js in response to WorkerPool's `workerEvicted` event.
   * Closing each transport fires its observer.once('close') handler, which
   * removes it from this.transports + the secondary indexes — the same cleanup
   * chain that fires on normal ICE/DTLS close. We do NOT clear the maps
   * ourselves here; the observer handlers own that responsibility.
   *
   * @param {string} routerId  The router.id that was on the dying worker
   *                           (captured by WorkerPool before `_createWorker`
   *                           replaces the routers[index] slot).
   * @returns {number}         Number of transport handles that were closed.
   */
  closeTransportsForWorker(routerId) {
    if (!routerId) return 0;
    let closed = 0;

    // Snapshot the entries — we cannot iterate and mutate a Map simultaneously.
    const entries = Array.from(this.transports.values());
    for (const info of entries) {
      if (info.routerId !== routerId) continue;
      try {
        info.transport.close(); // fires observer.once('close') → removes from maps
      } catch (err) {
        log.warn({ err: err.message, transportId: info.transport && info.transport.id, routerId },
          'error closing transport for dead worker (H18)');
      }
      closed++;
    }

    if (closed > 0) {
      log.info({ routerId, closed }, 'H18: evicted stale transport handles for dead worker');
      try {
        const metrics = require('../observability/metrics');
        metrics.incWorkerEvictedTransports(routerId, closed);
        metrics.setPodTransportCount(this.transports.size);
      } catch (_) { /* metrics must never crash the eviction path */ }
    }

    return closed;
  }

  /**
   * Clean up all transports
   */
  async cleanup() {
    log.info({ webrtcCount: this.transports.size, pipeCount: this.pipeTransports.size }, 'cleaning up all transports');

    // Stop the heartbeat reaper before tearing down — keeps test harnesses
    // from holding the event loop open via the interval timer.
    if (this._reaper) this._reaper.stop();

    // Close all WebRTC transports. NOTE: the Map value is `transportInfo`
    // — a wrapper object `{ transport, type, createdAt, roomId, participantId }`
    // — NOT the mediasoup transport itself. Previously this loop called
    // `transport.close()` on the wrapper, which has no close() method, so
    // every iteration threw silently into the catch block and the underlying
    // mediasoup transport leaked through process shutdown. Reach through
    // .transport like closeAll() correctly does.
    for (const [transportId, transportInfo] of this.transports) {
      try {
        transportInfo.transport.close();
        this.emit('transportClosed', { transportId });
      } catch (err) {
        log.error({ err, transportId }, 'error closing transport during cleanup');
      }
    }

    // Clear the transports map (also clears reverse indexes — Map.clear is
    // O(1) and any observer.close handlers that fire after this point will
    // just delete a missing key, which is idempotent).
    this.transports.clear();
    this._producerIndex.clear();
    this._consumerIndex.clear();

    // Close all pipe transports — same wrapper-vs-inner-transport fix.
    for (const [transportId, transportInfo] of this.pipeTransports) {
      try {
        transportInfo.transport.close();
      } catch (err) {
        log.error({ err, transportId }, 'error closing pipe transport during cleanup');
      }
    }

    // Clear the pipe transports map
    this.pipeTransports.clear();
    this.activeSpeakers.closeAll();

    log.info('all transports cleaned up');
  }
  
  /**
   * Statistics methods for health checks
   */
  getTransportCount() {
    return this.transports.size;
  }

  getPipeTransportCount() {
    return this.pipeTransports.size;
  }

  getProducerCount() {
    let count = 0;
    // BUG-2 fix: the Map values are transportInfo wrappers
    // ({ transport, type, … }), not mediasoup transports. Producer/consumer
    // tracking lives on transportInfo.transport.appData (the inner mediasoup
    // object), not on the wrapper. Previously this walked transportInfo.appData
    // which is always undefined → always returned 0.
    for (const transportInfo of this.transports.values()) {
      if (transportInfo.transport && transportInfo.transport.appData && transportInfo.transport.appData.producers) {
        count += transportInfo.transport.appData.producers.size;
      }
    }
    return count;
  }

  getConsumerCount() {
    let count = 0;
    // BUG-2 fix: same wrong-level access as getProducerCount — fixed to
    // walk transportInfo.transport.appData.consumers.
    for (const transportInfo of this.transports.values()) {
      if (transportInfo.transport && transportInfo.transport.appData && transportInfo.transport.appData.consumers) {
        count += transportInfo.transport.appData.consumers.size;
      }
    }
    return count;
  }

  /**
   * Check if a transport can consume a producer
   */
  canConsume(transportId, { producerId, rtpCapabilities }) {
    const transport = this.getTransport(transportId);
    if (!transport) return false;
    // Delegate directly to the router — it tracks all producers including
    // piped ones from MeshPipeManager that aren't in any transport.appData.
    try {
      // Ask the transport's own router: with rooms spread over workers a
      // producer only exists on its room's router.
      const router = transport.router || this.router;
      return router.canConsume({ producerId, rtpCapabilities });
    } catch (error) {
      log.error({ err: error, transportId, producerId }, 'router canConsume check failed');
      return false;
    }
  }
  
  /**
   * Resume a consumer. O(1) via _consumerIndex → transport appData lookup.
   * The _consumerIndex Map is populated in createConsumer() and cleared on
   * consumer.observer.close, so a stale consumerId will fall through to the
   * "not found" error rather than resolving to a closed consumer.
   */
  async resumeConsumer(consumerId) {
    const transportId = this._consumerIndex.get(consumerId);
    if (transportId) {
      const transportInfo = this.transports.get(transportId);
      const consumer = transportInfo
        && transportInfo.transport
        && transportInfo.transport.appData
        && transportInfo.transport.appData.consumers
        && transportInfo.transport.appData.consumers.get(consumerId);
      if (consumer) {
        await consumer.resume();
        return true;
      }
    }

    throw new Error(`Consumer ${consumerId} not found`);
  }

  /**
   * Get producer by ID. O(1) via the reverse index; falls back to a full
   * scan if the index missed (transport created before the indexes were
   * introduced, or test fixtures that hand-inject producers).
   */
  getProducer(producerId) {
    const transportId = this._producerIndex.get(producerId);
    if (transportId) {
      const transportInfo = this.transports.get(transportId);
      const producer = transportInfo
        && transportInfo.transport
        && transportInfo.transport.appData
        && transportInfo.transport.appData.producers
        && transportInfo.transport.appData.producers.get(producerId);
      if (producer) return producer;
    }
    // Fallback scan — kept for safety; if it hits we self-heal the index.
    for (const [tid, transportInfo] of this.transports.entries()) {
      if (transportInfo.transport && transportInfo.transport.appData && transportInfo.transport.appData.producers) {
        const producer = transportInfo.transport.appData.producers.get(producerId);
        if (producer) {
          this._producerIndex.set(producerId, tid);
          return producer;
        }
      }
    }
    return null;
  }

  /**
   * Get the transportInfo wrapper that owns a producer. O(1) via reverse
   * index; same fallback semantics as getProducer.
   */
  getTransportForProducer(producerId) {
    const transportId = this._producerIndex.get(producerId);
    if (transportId) {
      const transportInfo = this.transports.get(transportId);
      if (transportInfo
          && transportInfo.transport
          && transportInfo.transport.appData
          && transportInfo.transport.appData.producers
          && transportInfo.transport.appData.producers.has(producerId)) {
        return transportInfo;
      }
    }
    for (const [tid, transportInfo] of this.transports.entries()) {
      if (transportInfo.transport && transportInfo.transport.appData && transportInfo.transport.appData.producers) {
        if (transportInfo.transport.appData.producers.has(producerId)) {
          this._producerIndex.set(producerId, tid);
          return transportInfo;
        }
      }
    }
    return null;
  }

  /**
   * Get producer by ID (alias for compatibility)
   */
  getProducerById(producerId) {
    return this.getProducer(producerId);
  }

  /**
   * Get consumer by ID. O(1) via reverse index with full-scan fallback +
   * self-heal — same shape as getProducer.
   */
  getConsumer(consumerId) {
    const transportId = this._consumerIndex.get(consumerId);
    if (transportId) {
      const transportInfo = this.transports.get(transportId);
      const consumer = transportInfo
        && transportInfo.transport
        && transportInfo.transport.appData
        && transportInfo.transport.appData.consumers
        && transportInfo.transport.appData.consumers.get(consumerId);
      if (consumer) return consumer;
    }
    for (const [tid, transportInfo] of this.transports.entries()) {
      if (transportInfo.transport && transportInfo.transport.appData && transportInfo.transport.appData.consumers) {
        const consumer = transportInfo.transport.appData.consumers.get(consumerId);
        if (consumer) {
          this._consumerIndex.set(consumerId, tid);
          return consumer;
        }
      }
    }
    return null;
  }

  /**
   * Get pipe transport by ID
   */
  getPipeTransport(transportId) {
    return this.pipeTransports.get(transportId);
  }
}

module.exports = TransportManager;
module.exports.resolveIceTransportPolicy = resolveIceTransportPolicy;
// Exported for direct unit testing — production callers go through the class.
module.exports._attachAutoCleanup = _attachAutoCleanup;
module.exports._attachWebRtcMetrics = _attachWebRtcMetrics;
