/**
 * Mesh pipe management — establishes and maintains PipeTransport handshakes
 * between SFU pods so producers fan out across the cluster.
 *
 * Idempotency contract (TD-10):
 *   - ensurePipe(remote) is safe to call concurrently. If a pipe already
 *     exists, the existing pipe is returned. If a handshake is in flight,
 *     the in-flight promise is returned (no second handshake is initiated).
 *     Phase 2 router listeners (resource:claimed) can call ensurePipe
 *     freely without coordinating with the lower-id-initiates _scan loop.
 *   - handleHandshake() is idempotent-by-replace: a fresh inbound handshake
 *     evicts any existing pipe (by-id) and rebuilds. Latest handshake wins,
 *     because a peer reissuing handshake means its UDP tuple changed (pod
 *     restart, IP rotation) and the old tuple is dead.
 *   - fanOutProducer() walks every remote and calls ensurePipe per peer;
 *     repeated calls for the same producer are no-ops on already-piped
 *     remotes.
 *
 * Fencing contract (lane V1 — distributed-core FencedLease):
 *   - the room's owner stamps its channel-lease fencing token on every
 *     mesh.pipe.produce it sends (`fenceToken`); a pod whose lease has
 *     fenced refuses to fan out at all (`ownershipFence.checkWrite`).
 *   - the receiving pod keeps a per-room high-water token and also asks
 *     Redis (`ownershipFence.isCurrentToken`) whether the token is still
 *     the newest; a stale owner's produce is rejected ("stale fencing
 *     token"), so it can neither create producers nor rebuild pipes.
 *   - the first produce under a NEW (larger) token retires every piped
 *     producer of that room minted under an older token — the superseded
 *     owner's orphans — so exactly one owner's media survives a failover.
 */
const { EventEmitter } = require('events');
const { withOperationTimeout, OperationTimeoutError } = require('distributed-core');
const log = require('../log').child({ subsystem: 'mesh-pipe' });

// Defensive lazy-require for metrics helper — observability is optional
// at boot if prom-client isn't loaded. Wrap with try/catch so a missing
// helper never breaks fan-out.
function _metricsIncOpen(reason) {
  try {
    const m = require('../observability/metrics');
    if (m && typeof m.incMeshPipeOpen === 'function') m.incMeshPipeOpen(reason);
  } catch (_) { /* swallow */ }
}

const SCAN_INTERVAL_MS = 3000;
const MAX_PIPE_FAILURES = 3;

// How long a receiver remembers a mesh.pipe.close for a producer it has not
// (yet) piped. Covers the race where the origin producer closes while its
// mesh.pipe.produce is still on the wire: the produce arriving after the
// close must not resurrect a producer nobody will ever close.
const CLOSED_AT_ORIGIN_TTL_MS = 60_000;

// Idle-pipe sweep cadence + default TTL. Both are env-tunable:
//   MESH_PIPE_IDLE_SWEEP_INTERVAL_MS  — how often we scan for cold pipes
//   MESH_PIPE_IDLE_TTL_MS             — minimum quiet-time before a pipe
//                                        with zero piped producers is closed
// Default TTL is intentionally generous (5min) — a brief silent gap (mute,
// codec re-negotiation, fan-out gap mid-call) should NOT trigger teardown,
// only sustained "no producers + no traffic" idle. The sweep + TTL are the
// memory-safety net for the viewer-filtered fan-out gate (CHANGE 1):
// when a viewer pod disappears we want its dead pipes harvested before
// they accumulate.
const PIPE_IDLE_SWEEP_INTERVAL_MS = Number(process.env.MESH_PIPE_IDLE_SWEEP_INTERVAL_MS) || 60_000;
const DEFAULT_PIPE_IDLE_TTL_MS = Number(process.env.MESH_PIPE_IDLE_TTL_MS) || 5 * 60_000;

// Adapter for callers that haven't been migrated to the coordination façade
// yet (constructed with `redisMesh` only). Mirrors the membership subset of
// `src/cluster/coordination.js` so the rest of this class can be uniform.
function makeRedisMeshShim(redisMesh) {
  return {
    isConnected() { return Boolean(redisMesh && redisMesh.connected); },
    async getMembers() {
      if (!redisMesh || !redisMesh.connected) return [];
      return redisMesh.getActiveNodes();
    },
    async getMember(id) {
      if (!id) return null;
      const nodes = await this.getMembers();
      return nodes.find((n) => n.id === id) || null;
    }
  };
}

class MeshPipeManager extends EventEmitter {
  constructor({
    nodeId, router, transportManager, redisMesh, coordination,
    listenIp, announcedIp,
    // Cross-pod RPC rides distributed-core PeerMessaging. The legacy HTTP
    // fan-out path (POST /api/mesh/pipe/{handshake,produce,reset}) was
    // removed (hub#1007) — peerMessaging + peerDispatcher are required.
    peerMessaging,
    peerDispatcher,
    // Optional. When provided, fanOutProducer() consults
    // `roomMembership.getViewerPodsForArn(arn)` and only fans out to pods
    // that have at least one local viewer for the arn. Null roomMembership
    // preserves the legacy "fan-out to every peer" behavior verbatim — used
    // by legacy single-node test rigs.
    roomMembership,
    pipeIdleTtlMs,
    // Optional. ChannelRouter (or anything with checkWrite(arn) and
    // isCurrentToken(arn, token)). Wired post-construction via
    // setOwnershipFence() in app.js because the router is built later.
    ownershipFence,
  }) {
    super();
    // Listener cap: RecordingManager and any future cross-pod consumers
    // (presence?) subscribe to producerPiped / producerUnpiped. A handful
    // of listeners; the default 10 is plenty but be explicit so a future
    // wire-up doesn't trip the warning.
    this.setMaxListeners(32);
    this.nodeId = nodeId;
    this.router = router;
    this.transportManager = transportManager;
    this.redisMesh = redisMesh;
    // Coordination façade — preferred path for membership queries. If the
    // caller didn't pass one (e.g. older test rig), fall back to a thin
    // shim over redisMesh so behaviour matches the pre-façade code.
    this.coordination = coordination || makeRedisMeshShim(redisMesh);
    this.listenIp = listenIp || process.env.MESH_LISTEN_IP || '127.0.0.1';
    this.announcedIp = announcedIp || process.env.MESH_ANNOUNCED_IP || this.listenIp;

    // remoteNodeId -> { localTransportId, remoteHost, remotePort }
    this.pipes = new Map();
    // remoteNodeId -> Promise (in-flight handshake dedupe)
    this.inflight = new Map();
    // pipedProducerId -> { sourceNodeId, originalProducerId, kind, roomId, participantId }
    this.pipedProducers = new Map();
    // Secondary index: arn (roomId) -> Set<pipedProducerId>. Lets per-WHEP
    // hot-path callers (whep.js _hasMeshPipedProducerForArn / findProducerOfKind,
    // RecordingManager.countProducersForChannel, ThumbnailManager) check
    // "is there any piped producer for this arn?" in O(1) instead of
    // scanning all pipedProducers entries (which becomes O(10K) per WHEP
    // at scale). Maintained at the same mutation sites as pipedProducers.
    this._pipedByArn = new Map();
    // pipedProducerId -> Promise (Phase C idempotency, see handleRemoteProduce)
    this._inflightProduces = new Map();
    // pipedProducerId -> mediasoup Producer created on the pipe transport.
    // Kept apart from `pipedProducers` (whose plain info objects other
    // modules iterate) so teardown/fencing can close the Producer itself:
    // transportManager.getProducer() only indexes WebRTC transports and
    // never finds a piped producer.
    this._pipedProducerHandles = new Map();
    // Origin side: local producerId -> Set<remoteNodeId> it was fanned out
    // to, so its close can be announced with mesh.pipe.close.
    this._fannedOutTo = new Map();
    // Receiver side: `${sourceNodeId}|${producerId}` -> expiry (ms epoch)
    // for closes that arrived before the produce. See CLOSED_AT_ORIGIN_TTL_MS.
    this._closedAtOrigin = new Map();

    this.peerMessaging = peerMessaging || null;
    this.peerDispatcher = peerDispatcher || null;

    // RoomMembership injection — see constructor doc above. May be null.
    this.roomMembership = roomMembership || null;

    // Fencing (lane V1). roomId -> { token, sourceNodeId }: the highest
    // channel-lease token this pod has accepted a produce under.
    this.ownershipFence = null;
    this._roomFence = new Map();
    this.setOwnershipFence(ownershipFence || null);

    // Per-pipe last-activity timestamp (ms epoch). Updated on every
    // outbound mesh.pipe.produce send AND every inbound handleRemoteProduce
    // success — both directions count as keep-alive. Distinct from the
    // pipe object itself so we can sweep cheaply by iterating one map
    // without dragging in transport state.
    this._pipeActivity = new Map();

    // Idle-pipe sweep state.
    this._pipeIdleTtlMs = Number(pipeIdleTtlMs) || DEFAULT_PIPE_IDLE_TTL_MS;
    this._idleSweepTimer = null;

    // Late-join blind-window state (CHANGE 3). `_knownPeers` snapshots
    // peer ids seen on the previous _scan tick so we can detect first-time
    // appearances and immediately re-fan our local in-flight producers to
    // them — closing the (up to SCAN_INTERVAL_MS) window where a peer is
    // alive but our publisher state hasn't reached them yet.
    this._knownPeers = new Set();

    // arn -> Map<producerId, { producer, participantId }>. Populated by
    // fanOutProducer so the _scan late-join recovery path can re-issue
    // fan-out for in-flight local producers without having to call back
    // into RoomManager. Entries are removed via the producer's
    // observer.once('close') hook so a closed producer never gets
    // resurrected by a late-join sweep.
    this._localArnProducers = new Map();

    this._scanTimer = null;

    // Optional clusterManager for member:left subscription. Set via
    // setClusterManager() (called from app.js after clusterAdapter.initialize()).
    // Kept null if the caller doesn't inject one (test rigs, legacy setups).
    this._clusterManager = null;
    // Bound handler stored so we can remove it cleanly in stop().
    this._onMemberLeft = null;
  }

  /**
   * Wire the distributed-core ClusterManager so MeshPipeManager can subscribe
   * to `member:left` and eagerly tear down outer-map entries for the departed
   * node. Must be called before start() for the subscription to be active from
   * the first scan tick. Calling after start() is also safe — it will add the
   * listener immediately.
   *
   * @param {import('events').EventEmitter|null} cm
   */
  setClusterManager(cm) {
    // Remove any previous listener before re-wiring (idempotent).
    if (this._onMemberLeft && this._clusterManager) {
      try { this._clusterManager.removeListener('member:left', this._onMemberLeft); } catch (_) {}
    }
    this._clusterManager = cm;
    if (!cm || typeof cm.on !== 'function') return;
    this._onMemberLeft = (nodeId) => {
      this._teardownPipesForNode(nodeId);
    };
    cm.on('member:left', this._onMemberLeft);
  }

  /**
   * Wire the channel-ownership fence (ChannelRouter). When it emits
   * `ownershipLost` for a room, this pod stops re-fanning that room's local
   * producers (late-join recovery) — the new owner's media is the room's.
   *
   * @param {object|null} fence
   */
  setOwnershipFence(fence) {
    if (this.ownershipFence && this._onOwnershipLost
        && typeof this.ownershipFence.removeListener === 'function') {
      try { this.ownershipFence.removeListener('ownershipLost', this._onOwnershipLost); } catch (_) {}
    }
    this.ownershipFence = fence || null;
    this._onOwnershipLost = null;
    if (fence && typeof fence.on === 'function') {
      this._onOwnershipLost = ({ arn, fencingToken, reason } = {}) => {
        if (!arn) return;
        this._localArnProducers.delete(arn);
        log.warn({ arn, fencingToken, reason }, 'channel lease fenced — this pod stops fanning the room out');
      };
      fence.on('ownershipLost', this._onOwnershipLost);
    }
  }

  /**
   * Outbound gate for an ownership-guarded write (fan-out). Returns the
   * token to stamp, or ok:false when this pod's lease for the room fenced.
   */
  _outboundFence(roomId) {
    const f = this.ownershipFence;
    if (!f || typeof f.checkWrite !== 'function') return { ok: true, token: null, reason: 'unfenced' };
    try {
      return f.checkWrite(roomId);
    } catch (err) {
      log.warn({ arn: roomId, err: err.message }, 'ownership fence check threw — treating as unfenced');
      return { ok: true, token: null, reason: 'check-failed' };
    }
  }

  /**
   * Inbound gate for mesh.pipe.produce. Throws a `FENCED` error when the
   * token is older than one already accepted for the room, or older than
   * the newest token Redis has handed out. On the first produce under a
   * newer token, retires the room's piped producers minted under older
   * tokens (the superseded owner's).
   */
  async _admitFencedProduce(roomId, sourceNodeId, token) {
    const stale = (current) => {
      const err = new Error(`stale fencing token ${token} for ${roomId} (current ${current})`);
      err.code = 'FENCED';
      return err;
    };
    const before = this._roomFence.get(roomId);
    if (before && token < before.token) throw stale(before.token);
    const f = this.ownershipFence;
    if (f && typeof f.isCurrentToken === 'function') {
      let current = true;
      try {
        current = await f.isCurrentToken(roomId, token);
      } catch (err) {
        // Redis unreachable: owners' leases fence on their own deadline, so
        // the local high-water mark is the guard until Redis is back.
        log.warn({ arn: roomId, err: err.message }, 'fence token check failed — using local high-water mark');
      }
      if (!current) throw stale('newer in Redis');
    }
    const hw = this._roomFence.get(roomId);
    if (hw && token < hw.token) throw stale(hw.token);
    if (!hw || token > hw.token) {
      this._roomFence.set(roomId, { token, sourceNodeId });
      if (hw) {
        const closed = this._closePipedProducers(
          (info) => info.roomId === roomId && (info.fenceToken == null || info.fenceToken < token),
        );
        log.info({ arn: roomId, token, previousToken: hw.token, previousOwner: hw.sourceNodeId, newOwner: sourceNodeId, closed },
          'room ownership moved — retired the superseded owner\'s piped producers');
      }
    }
  }

  start() {
    if (this._scanTimer) return;
    if (this.peerDispatcher) {
      this._registerDispatcherHandlers();
      this.peerDispatcher.start();
      log.info({ nodeId: this.nodeId }, 'mesh-pipe RPC dispatcher started');
    }
    this._scanTimer = setInterval(() => this._scan().catch(err => {
      log.error({ err: err.message }, 'scan error');
    }), SCAN_INTERVAL_MS);
    this._scan().catch(() => {});

    // Idle-pipe sweep — CHANGE 2. Independent timer so the heavy network
    // path (_scan) and the bookkeeping path (sweep) don't share a budget
    // and one slow tick can't starve the other.
    this._idleSweepTimer = setInterval(() => {
      try { this._sweepIdlePipes(); }
      catch (err) { log.error({ err: err.message }, 'idle sweep error'); }
    }, PIPE_IDLE_SWEEP_INTERVAL_MS);
    if (typeof this._idleSweepTimer.unref === 'function') this._idleSweepTimer.unref();

    // Broadcast aliveness so any peer holding a stale pipe to us drops it.
    this._broadcastReset().catch(err => {
      log.error({ err: err.message }, 'initial reset broadcast failed');
    });
  }

  /**
   * Register PeerMessageDispatcher handlers for the mesh-pipe topics. Must
   * be called BEFORE peerDispatcher.start(); handlers added after start are
   * queued for the next start() and won't fire on currently-running channels.
   */
  _registerDispatcherHandlers() {
    if (!this.peerDispatcher) return;
    this.peerDispatcher.handleRequest('mesh.pipe.handshake', async (payload) => {
      return this.handleHandshake(payload);
    });
    this.peerDispatcher.handleRequest('mesh.pipe.produce', async (payload) => {
      return this.handleRemoteProduce(payload);
    });
    this.peerDispatcher.handle('mesh.pipe.reset', async (payload) => {
      if (payload && payload.sourceNodeId) {
        this.evictPipe(payload.sourceNodeId, 'reset from peer', { sendReset: false });
      }
    });
    // Fire-and-forget like mesh.pipe.reset. A pod running an older build
    // has no handler for this topic; PeerMessaging drops (and acks)
    // messages for unknown topics, so the sender needs no version check,
    // and the old pod falls back to its member-left / reset / room-teardown
    // cleanup exactly as before.
    this.peerDispatcher.handle('mesh.pipe.close', async (payload) => {
      try {
        await this.handleRemoteClose(payload || {});
      } catch (err) {
        log.warn({ err: err.message, producerId: payload && payload.id }, 'mesh.pipe.close handling failed');
      }
    });
  }

  async _broadcastReset() {
    if (!this.coordination.isConnected()) return;
    if (!this.peerMessaging) return;
    const nodes = await this.coordination.getMembers();
    for (const remote of nodes) {
      if (remote.id === this.nodeId) continue;
      this.peerMessaging
        .sendToPeer(remote.id, 'mesh.pipe.reset', { sourceNodeId: this.nodeId })
        .catch(err => log.warn({ remoteId: remote.id, err: err.message }, 'reset broadcast failed'));
    }
  }

  async broadcastShutdown() {
    if (!this.coordination.isConnected()) return;
    if (!this.peerMessaging) return;
    let nodes = [];
    try {
      nodes = await this.coordination.getMembers();
    } catch (err) {
      log.warn({ err: err.message }, 'broadcastShutdown getMembers failed');
      return;
    }
    const targets = nodes.filter(n => n.id !== this.nodeId);
    if (targets.length === 0) return;

    const requests = targets.map(remote =>
      this.peerMessaging
        .sendToPeer(remote.id, 'mesh.pipe.reset', { sourceNodeId: this.nodeId })
        .catch(err => {
          log.warn({ remoteId: remote.id, err: err.message }, 'shutdown reset failed');
        })
    );

    try {
      await withOperationTimeout(() => Promise.allSettled(requests), 2000);
    } catch (err) {
      if (!(err instanceof OperationTimeoutError)) throw err;
    }
    log.info({ count: targets.length }, 'broadcastShutdown notified peers');
  }

  stop() {
    if (this._scanTimer) {
      clearInterval(this._scanTimer);
      this._scanTimer = null;
    }
    if (this._idleSweepTimer) {
      clearInterval(this._idleSweepTimer);
      this._idleSweepTimer = null;
    }
    // Remove the member:left listener to prevent stale callbacks from firing
    // after the manager has been stopped (e.g. during test teardown or graceful
    // pod shutdown where clusterManager outlives MeshPipeManager).
    if (this._onMemberLeft && this._clusterManager) {
      try { this._clusterManager.removeListener('member:left', this._onMemberLeft); } catch (_) {}
      this._onMemberLeft = null;
    }
  }

  // Alias — match the lifecycle vocabulary other subsystems use (e.g.
  // TapManager.close, RecordingManager.close). Idempotent with stop().
  close() {
    this.stop();
  }

  async _scan() {
    if (!this.coordination.isConnected()) return;
    const nodes = await this.coordination.getMembers();
    const activeIds = new Set(nodes.map(n => n.id));

    // Evict pipes whose remote is no longer in Redis active set (peer crashed/timed out).
    for (const remoteId of [...this.pipes.keys()]) {
      if (!activeIds.has(remoteId)) {
        this.evictPipe(remoteId, 'peer no longer active in Redis');
        // Drop any idle bookkeeping for the gone peer — keeping it would
        // leak into the sweep map even though the pipe is already torn down.
        this._pipeActivity.delete(remoteId);
      }
    }

    // CHANGE 3 — late-join blind window. The fan-out trigger at WHIP
    // time only sees peers present at that instant; any peer that joins
    // AFTER the WHIP fan-out but BEFORE we make a second pass would
    // silently miss in-flight producers until the publisher republished
    // (i.e. never, in steady state — black screen on the late peer).
    //
    // Strategy: snapshot peers each tick. If a peer wasn't in the prior
    // snapshot AND we have local producers fanned-out for one or more
    // arns, immediately re-fan them. Preserves the lower-id-initiates
    // rule (only the lower-id side acts) so two pods don't double-issue
    // the same producer at each other.
    const currentPeerIds = new Set();
    for (const remote of nodes) {
      if (remote.id !== this.nodeId) currentPeerIds.add(remote.id);
    }
    const newPeers = [];
    for (const id of currentPeerIds) {
      if (!this._knownPeers.has(id)) newPeers.push(id);
    }

    // ADR-003 Phase 1b — pipe creation is now DEMAND-LAZY. Boot-time
    // full-mesh pairing is removed. `fanOutProducer()`'s inline
    // `ensurePipe()` (line ~530) is the sole pipe-creation path: pipes
    // open only when a producer actually needs to be fanned to a remote.
    // The idle-pipe sweep (`_sweepIdlePipes`, 5-min TTL) reaps pipes
    // that fall idle. Combined with the viewer-filtered fan-out (Phase
    // 1), this means a 10-pod cluster carrying zero cross-pod rooms
    // opens zero pipe transports — vs the previous P*(P-1)/2 = 45
    // persistent pairs at boot.
    //
    // Late-join recovery below STILL runs: when a new peer joins, if
    // we hold local producers, the re-fan call into fanOutProducer will
    // trigger ensurePipe to the new peer if viewer filtering selects
    // them. No regression for the late-join black-screen class the
    // original eager scan was protecting against.

    // Late-join recovery: re-fan local producers for any arns we publish
    // to. Only triggers if WE are the lower-id side relative to the new
    // peer — the higher-id side waits and the lower-id fan-out alone is
    // enough to deliver the producer (mesh fan-out is unidirectional per
    // producer). We don't await: fan-out errors are logged inside.
    if (newPeers.length > 0 && this._localArnProducers.size > 0) {
      for (const newPeerId of newPeers) {
        if (!(this.nodeId < newPeerId)) continue;
        for (const [arn, producerMap] of this._localArnProducers) {
          if (producerMap.size === 0) continue;
          log.info({
            arn, newPeerId, producerCount: producerMap.size,
          }, 'late-join recovery: re-fanning local producers to new peer');
          for (const { producer, participantId } of producerMap.values()) {
            this.fanOutProducer({ producer, roomId: arn, participantId })
              .catch(err => log.warn({
                arn, newPeerId, producerId: producer && producer.id, err: err.message
              }, 'late-join fanOutProducer failed'));
          }
        }
      }
    }

    this._knownPeers = currentPeerIds;
  }

  /**
   * CHANGE 2 — Idle-pipe TTL sweep.
   *
   * For each pipe: count the piped producers attributed to it (by source
   * node id). If zero AND last activity is older than `_pipeIdleTtlMs`,
   * close it. Idle pipes accumulate in the viewer-filtered fan-out world
   * (CHANGE 1): peer X is in our pipes map because we handshook with it
   * at boot, but if no viewer on X has ever subscribed AND no producer
   * has been fanned through, the transport is dead weight. The sweep is
   * the back-pressure release.
   *
   * Producer count vs. last activity: BOTH conditions must hold. A
   * recently-active pipe with zero producers in this instant is probably
   * mid-fan-out (we just deleted the last one and are about to add a new
   * one), so we wait for the next sweep window.
   */
  _sweepIdlePipes() {
    if (this.pipes.size === 0) return;
    const now = Date.now();
    // Count piped producers per source pipe up front — O(pipedProducers)
    // beats O(pipes × pipedProducers) at the inner loop.
    const producerCountsByPipe = new Map();
    for (const info of this.pipedProducers.values()) {
      if (!info || !info.sourceNodeId) continue;
      producerCountsByPipe.set(
        info.sourceNodeId,
        (producerCountsByPipe.get(info.sourceNodeId) || 0) + 1
      );
    }

    for (const remoteId of [...this.pipes.keys()]) {
      const producerCount = producerCountsByPipe.get(remoteId) || 0;
      if (producerCount > 0) continue;
      const lastActivity = this._pipeActivity.get(remoteId) || 0;
      const idleMs = now - lastActivity;
      if (idleMs <= this._pipeIdleTtlMs) continue;
      log.info({
        remoteId, idleMs, ttlMs: this._pipeIdleTtlMs,
      }, 'idle-pipe sweep: closing pipe (zero producers, exceeded TTL)');
      this.evictPipe(remoteId, `idle ${idleMs}ms > ttl ${this._pipeIdleTtlMs}ms`);
      this._pipeActivity.delete(remoteId);
    }
  }

  ensurePipe(remote) {
    if (this.pipes.has(remote.id)) return Promise.resolve(this.pipes.get(remote.id));
    if (this.inflight.has(remote.id)) return this.inflight.get(remote.id);

    const promise = (async () => {
      const local = await this.transportManager.createPipeTransport({
        router: this.router,
        listenIp: this.listenIp,
        announcedIp: this.announcedIp,
        enableSrtp: false,
        sourceNode: this.nodeId,
        destinationNode: remote.id
      });

      if (!this.peerMessaging) {
        // No recovery possible — close the transport before throwing.
        try { local.transport ? local.transport.close() : this.transportManager.getPipeTransport(local.id)?.transport?.close(); } catch (_) {}
        throw new Error('mesh-pipe: peerMessaging required (legacy HTTP path removed)');
      }
      const handshakePayload = {
        sourceNodeId: this.nodeId,
        ip: local.ip,
        port: local.port,
        srtpParameters: local.srtpParameters,
      };
      let remoteSide;
      try {
        remoteSide = await this.peerMessaging.requestPeer(
          remote.id, 'mesh.pipe.handshake', handshakePayload, { timeoutMs: 4000 }
        );
      } catch (err) {
        // Bug #2 fix: requestPeer timeout / rejection leaves the locally-
        // allocated PipeTransport (mediasoup C++ object + UDP port) open
        // with no path to close it — it is never added to `this.pipes` so
        // evictPipe() can't reach it either. Close it before re-throwing so
        // the mediasoup worker reclaims the port. PipeTransport.close() is
        // idempotent.
        try {
          const localInfo = this.transportManager.getPipeTransport(local.id);
          if (localInfo && localInfo.transport && !localInfo.transport.closed) {
            localInfo.transport.close();
          }
        } catch (_) {}
        throw err;
      }
      if (remoteSide && remoteSide.error) throw new Error(remoteSide.error);

      await this.transportManager.connectPipeTransport(local.id, {
        ip: remoteSide.ip,
        port: remoteSide.port,
        srtpParameters: remoteSide.srtpParameters
      });

      const pipe = {
        localTransportId: local.id,
        remoteHost: remote.host,
        remotePort: remote.port,
        failures: 0
      };
      this.pipes.set(remote.id, pipe);
      // Seed activity to creation time so the idle sweep grants a fresh
      // pipe the full PIPE_IDLE_TTL_MS grace window. Without this, the
      // map default of 0 means a brand-new pipe is immediately a sweep
      // candidate the moment the first sweep tick runs after TTL elapses.
      this._pipeActivity.set(remote.id, Date.now());
      this._attachLifecycle(local, remote.id);
      log.info({ remoteId: remote.id, transportId: local.id }, 'pipe established');
      return pipe;
    })().finally(() => {
      this.inflight.delete(remote.id);
    });

    this.inflight.set(remote.id, promise);
    return promise;
  }

  /**
   * Called when a remote peer dispatches mesh.pipe.handshake via PeerMessaging.
   * We are the responder: create our local pipe transport, connect to remote.
   */
  async handleHandshake({ sourceNodeId, ip, port, srtpParameters }) {
    // A fresh handshake from a peer means they (re)started with potentially a
    // new pod IP / mediasoup transport. Drop any existing pipe and rebuild
    // — returning the stale one would leave us connected to a dead UDP tuple.
    if (this.pipes.has(sourceNodeId)) {
      this.evictPipe(sourceNodeId, `replaced by fresh handshake from ${sourceNodeId}`);
    }

    const local = await this.transportManager.createPipeTransport({
      router: this.router,
      listenIp: this.listenIp,
      announcedIp: this.announcedIp,
      enableSrtp: false,
      sourceNode: this.nodeId,
      destinationNode: sourceNodeId
    });

    await this.transportManager.connectPipeTransport(local.id, { ip, port, srtpParameters });

    this.pipes.set(sourceNodeId, {
      localTransportId: local.id,
      remoteHost: null,
      remotePort: null,
      failures: 0
    });
    // Seed activity for the same reason as ensurePipe — see comment there.
    this._pipeActivity.set(sourceNodeId, Date.now());
    this._attachLifecycle(local, sourceNodeId);
    log.info({ sourceNodeId, transportId: local.id }, 'pipe accepted');

    return {
      transportId: local.id,
      ip: local.ip,
      port: local.port,
      srtpParameters: local.srtpParameters
    };
  }

  /**
   * Source side: consume from the local producer, push it across each pipe,
   * tell each remote to call pipeTransport.produce on its end.
   */
  async fanOutProducer({ producer, roomId, participantId }) {
    // Fencing (lane V1): a pod whose channel lease fenced must not pipe the
    // room anywhere — its token is stale and the new owner's media wins.
    const fence = this._outboundFence(roomId);
    if (!fence.ok) {
      log.warn({ arn: roomId, producerId: producer && producer.id, reason: fence.reason },
        'fan-out refused: this pod no longer holds a live lease for the room');
      _metricsIncOpen('fenced');
      return;
    }
    const fenceToken = fence.token != null ? fence.token : undefined;

    // Track this producer for late-join recovery (CHANGE 3). Idempotent
    // — re-fanning the same producer just overwrites the map entry.
    if (producer && producer.id && roomId) {
      this._trackLocalArnProducer(roomId, producer, participantId);
    }

    let nodes = (await this.coordination.getMembers()).filter(n => n.id !== this.nodeId);

    // Viewer-filtered fan-out. When `roomMembership` is wired AND the arn
    // has at least one viewer pod, restrict fan-out to those pods. Empty
    // viewer set = degraded mode (fan to all): a WHIP publisher can fire
    // before the matching WHEP subscriber has had time to populate the
    // viewer SET. Fanning to none on empty would leave those subscribers
    // permanently stranded (the WHEP handler has no mechanism to re-trigger
    // producer fan-out on cache-miss). Falling back to fan-to-all costs an
    // extra few pipes during room warmup but guarantees correctness. Once
    // the first WHEP marks ANY pod, the filter engages on the next event.
    //
    // Filter is always on when roomMembership is present — the
    // MESH_FANOUT_FILTER_ENABLED env flag was deleted 2026-06-09. The
    // `no_filter` metric outcome remains for pods constructed without a
    // RoomMembership dep (legacy single-node test rigs).
    if (this.roomMembership) {
      let viewerPods;
      let membershipError = false;
      try {
        viewerPods = await this.roomMembership.getViewerPodsForArn(roomId);
      } catch (err) {
        log.warn({ arn: roomId, err: err.message },
          'getViewerPodsForArn failed; falling back to fan-out to all peers');
        viewerPods = null;
        membershipError = true;
      }
      if (viewerPods && viewerPods.size > 0) {
        const before = nodes.length;
        nodes = nodes.filter(n => viewerPods.has(n.id));
        log.debug({
          arn: roomId, totalPeers: before, filteredPeers: nodes.length,
          viewerPodCount: viewerPods.size,
        }, 'viewer-filtered fan-out applied');
        _metricsIncOpen('viewer_bound');
      } else if (viewerPods) {
        log.info({ arn: roomId, producerId: producer && producer.id },
          'viewer set empty (warmup race); falling back to fan-to-all');
        _metricsIncOpen('fallback_all');
      } else if (membershipError) {
        _metricsIncOpen('membership_unknown');
      } else {
        _metricsIncOpen('no_filter');
      }
    } else {
      _metricsIncOpen('no_filter');
    }

    // Per-peer fan-out runs in parallel via Promise.allSettled — at N=1000
    // pods the prior sequential `for...await` was ~5.5s per producer event
    // (every WHIP publisher blocking ~5s before viewers saw the producer).
    // Each peer's fan-out is independent (per-peer pipe state, per-peer
    // failures counter, per-peer _pipeActivity slot); the receive side's
    // _inflightProduces map already dedupes concurrent delivery.
    await Promise.allSettled(
      nodes.map(remote => this._fanOutToOne({ remote, producer, roomId, participantId, fenceToken }))
    );
  }

  /**
   * Per-peer half of fanOutProducer. Extracted so the outer loop can
   * Promise.allSettled all peers in parallel. Catches its own errors —
   * never throws to the caller (otherwise one bad peer would propagate up
   * through allSettled-promise unwrapping and risk masking other peers'
   * failure logs).
   *
   * @param {object} args
   * @param {{id: string}} args.remote
   * @param {object} args.producer
   * @param {string} args.roomId
   * @param {string} args.participantId
   */
  async _fanOutToOne({ remote, producer, roomId, participantId, fenceToken }) {
    let pipe = this.pipes.get(remote.id);
    if (!pipe && this.nodeId < remote.id) {
      try {
        await this.ensurePipe(remote);
        pipe = this.pipes.get(remote.id);
      } catch (err) {
        log.warn({ remoteId: remote.id, err: err.message }, 'inline ensurePipe failed');
      }
    }
    if (!pipe) {
      log.warn({ arn: roomId, remoteId: remote.id, producerId: producer.id }, 'no pipe yet, skipping fan-out');
      return;
    }
    const fanOutStart = Date.now();
    try {
      const info = this.transportManager.getPipeTransport(pipe.localTransportId);
      if (!info) {
        log.error({ arn: roomId, transportId: pipe.localTransportId }, 'local pipe transport missing');
        this.evictPipe(remote.id, 'local transport missing');
        return;
      }
      const pipeConsumer = await info.transport.consume({ producerId: producer.id });

      // Prescribed producer ID convention (F7 / ADR-003):
      //
      // mediasoup's own Router.pipeToRouter(keepId=true) passes the ORIGINAL
      // producer's id as the `id` field of the remote produce() call — NOT
      // the consumer's id. See mediasoup Router.js:620:
      //   id: keepId ? producer.id : utils.generateUUIDv4()
      //
      // Using producer.id means:
      //   1. The idempotency guard (pipedProducers.has(id)) deduplicates on
      //      the canonical stream identity. Each concurrent fan-out of the
      //      SAME producer carries the same id, so only one produce() call
      //      reaches mediasoup regardless of how many parallel ensurePipe()
      //      races complete simultaneously.
      //   2. The receiver can look up the original producer by id without
      //      needing the originalProducerId field separately.
      //   3. The convention is transport-namespaced: mediasoup's
      //      produce({id}) scopes uniqueness to the transport, so
      //      producer.id on different pipe transports are independent.
      //
      // The prior code used pipeConsumer.id (a freshly-minted UUID per
      // consume() call). Two concurrent fan-outs of the same producer would
      // carry DIFFERENT consumer UUIDs, both passing the idempotency guard
      // and creating two pipe producers on the remote transport for the same
      // source — double-delivery. Fix: use producer.id (audit F7).
      //
      // Recorded before the RPC so a close racing the produce is still
      // announced (the receiver remembers it; see handleRemoteClose).
      this._noteFannedOut(producer, remote.id, roomId);
      const result = await this._sendProduceRpc(remote, {
        sourceNodeId: this.nodeId,
        originalProducerId: producer.id,
        id: producer.id,
        kind: pipeConsumer.kind,
        rtpParameters: pipeConsumer.rtpParameters,
        paused: pipeConsumer.producerPaused,
        roomId,
        participantId,
        fenceToken,
      });

      pipe.failures = 0;
      // Outbound keep-alive. Every successful produce-RPC send is a vote
      // that this pipe is healthy and in-use, so the idle sweep doesn't
      // harvest it on the next tick.
      this._pipeActivity.set(remote.id, Date.now());
      log.info({
        arn: roomId,
        producerId: producer.id,
        sourceNodeId: this.nodeId,
        targetNodeId: remote.id,
        remoteId: remote.id,
        remoteProducerId: result.id,
        durationMs: Date.now() - fanOutStart
      }, 'fanned out producer');
    } catch (err) {
      if (/stale fencing token/.test(err.message)) {
        // Not a pipe fault: the peer refused us because a newer owner holds
        // the room. Never evict the (shared) pipe for this.
        log.warn({ arn: roomId, remoteId: remote.id, producerId: producer.id, fenceToken, err: err.message },
          'fan-out rejected by peer: stale fencing token');
        return;
      }
      if (/unsupported codec/i.test(err.message)) {
        // Not a pipe fault either: the peer's router lacks this producer's
        // codec (an older build during a rolling deploy). Counting it
        // would evict the shared pipe and cut every other stream on it.
        log.warn({ arn: roomId, remoteId: remote.id, producerId: producer.id, err: err.message },
          'fan-out rejected by peer: codec not registered on its router');
        return;
      }
      pipe.failures = (pipe.failures || 0) + 1;
      log.error({ arn: roomId, remoteId: remote.id, failures: pipe.failures, maxFailures: MAX_PIPE_FAILURES, err: err.message }, 'fan-out failed');
      // "No pipe from <self>" means peer evicted their side; our pipe is
      // half-broken — evict + re-handshake immediately, retry once inline.
      const peerEvicted = /No pipe from /.test(err.message);
      if (peerEvicted || pipe.failures >= MAX_PIPE_FAILURES) {
        // Critical: when we know we're about to re-handshake, suppress the
        // reset broadcast. Reset + fresh-handshake POSTs would race at the
        // peer; if reset arrives AFTER the peer's handshake handler ran,
        // the peer evicts the freshly-built pipe and we end up with sfu-0
        // thinking the pipe exists but sfu-1 having no record.
        // See: scripts/validate-cross-pod-watch.sh failure mode prior to this fix.
        const willRehandshake = peerEvicted && this.nodeId < remote.id;
        this.evictPipe(
          remote.id,
          peerEvicted ? 'peer reports no pipe' : `${pipe.failures} consecutive failures`,
          { sendReset: !willRehandshake }
        );
        if (willRehandshake) {
          try {
            await this.ensurePipe(remote);
            const fresh = this.pipes.get(remote.id);
            if (fresh) {
              const info2 = this.transportManager.getPipeTransport(fresh.localTransportId);
              const pipeConsumer = await info2.transport.consume({ producerId: producer.id });
              const retryResult = await this._sendProduceRpc(remote, {
                sourceNodeId: this.nodeId, originalProducerId: producer.id,
                id: producer.id, kind: pipeConsumer.kind,
                rtpParameters: pipeConsumer.rtpParameters,
                paused: pipeConsumer.producerPaused, roomId, participantId, fenceToken,
              });
              fresh.failures = 0;
              this._pipeActivity.set(remote.id, Date.now());
              log.info({ arn: roomId, remoteId: remote.id, producerId: producer.id, remoteProducerId: retryResult.id }, 'recovered fan-out after re-handshake');
            }
          } catch (e) {
            log.error({ arn: roomId, remoteId: remote.id, producerId: producer.id, err: e.message }, 'inline recovery failed — peer will not see this producer');
          }
        }
      }
    }
  }

  /**
   * Target side: receive RTP on the pipe and republish as a local producer.
   */
  async handleRemoteProduce({
    sourceNodeId, originalProducerId, id, kind, rtpParameters, paused,
    roomId, participantId, fenceToken
  }) {
    // Fencing (lane V1) runs before every other check, so a stale owner can
    // neither create a producer here nor be answered "already exists".
    // A produce without a token comes from a pre-V1 peer (rolling deploy)
    // or a pod running without leases; it is admitted as before.
    const token = fenceToken == null ? null : Number(fenceToken);
    if (token != null && Number.isSafeInteger(token) && token > 0) {
      await this._admitFencedProduce(roomId, sourceNodeId, token);
    }
    // The origin already announced this producer closed (the close
    // overtook the produce). Producing now would leave a piped producer
    // that no close will ever reach.
    if (this._wasClosedAtOrigin(sourceNodeId, id)) {
      log.info({ producerId: id, sourceNodeId, roomId }, 'handleRemoteProduce skipped — producer already closed at origin');
      return { id, closedAtOrigin: true };
    }
    // Idempotency guard: covers two duplicate-delivery shapes that hit
    // mediasoup's "Channel request handler with ID ... already exists"
    // error in dcore mode.
    //
    // (1) Settled duplicate — the first POST already finished, so we
    //     have the piped producer in our map. Return its id.
    if (this.pipedProducers.has(id)) {
      const existing = this.pipedProducers.get(id);
      if (existing.sourceNodeId === sourceNodeId
          && (token == null || existing.fenceToken == null || existing.fenceToken === token)) {
        log.info({ producerId: id, sourceNodeId, roomId }, 'duplicate handleRemoteProduce (settled) — returning existing');
        return { id };
      }
    }
    // (2) In-flight duplicate — the first POST hasn't returned yet but
    //     mediasoup has already registered the handler. The second POST
    //     would race and trip "already exists". Await the in-flight call's
    //     promise instead of letting them race.
    if (!this._inflightProduces) this._inflightProduces = new Map();
    if (this._inflightProduces.has(id)) {
      log.info({ producerId: id, sourceNodeId, roomId }, 'duplicate handleRemoteProduce (in-flight) — awaiting');
      return this._inflightProduces.get(id);
    }

    const pipe = this.pipes.get(sourceNodeId);
    if (!pipe) throw new Error(`No pipe from ${sourceNodeId}`);
    const info = this.transportManager.getPipeTransport(pipe.localTransportId);
    if (!info) throw new Error(`Local pipe transport for ${sourceNodeId} missing`);

    log.info({ producerId: id, sourceNodeId, roomId, kind }, 'handleRemoteProduce start');
    const produceCall = () => info.transport.produce({
      id, kind, rtpParameters, paused,
      appData: { originalProducerId, sourceNodeId, isPiped: true }
    });
    const wrappedCall = (async () => {
      try {
        return await produceCall();
      } catch (err) {
        // Mediasoup throws "Channel request handler with ID <X> already
        // exists [method:transport.produce]" when the worker has already
        // registered a handler for `id`. This can happen when the pipe
        // transport auto-mirrors producers as a side-effect of consume()
        // on the source side — by the time our mesh.pipe.produce dispatch
        // arrives, mediasoup already has the producer registered.
        // Treating this as idempotent success is safe: the producer
        // exists on this pipe transport with our requested id, which is
        // all we need.
        if (err && typeof err.message === 'string' && /already exists.*transport\.produce/.test(err.message)) {
          log.info({ producerId: id, sourceNodeId, kind }, 'handleRemoteProduce — mediasoup says id already registered; treating as idempotent success');
          return { id, kind, observer: { once: () => {} } };
        }
        throw err;
      }
    })();
    // Stash a unified-success promise so concurrent callers see the same
    // result. Always clear from the map after settle. The .catch() sink
    // observes failures so unhandled-rejection isn't fired after we
    // delete from the map in finally.
    const unifiedPromise = wrappedCall.then((p) => ({ id: p.id }));
    unifiedPromise.catch(() => { /* observed for unhandled-rejection safety */ });
    this._inflightProduces.set(id, unifiedPromise);
    let pipedProducer;
    try {
      pipedProducer = await wrappedCall;
    } finally {
      this._inflightProduces.delete(id);
    }

    // Re-check after the await: a newer owner may have taken the room while
    // this produce was in flight. Close what we just made rather than let a
    // stale owner's producer survive.
    const hwNow = token != null ? this._roomFence.get(roomId) : null;
    if (hwNow && token < hwNow.token) {
      try { if (pipedProducer.close && !pipedProducer.closed) pipedProducer.close(); } catch (_) {}
      const err = new Error(`stale fencing token ${token} for ${roomId} (current ${hwNow.token})`);
      err.code = 'FENCED';
      throw err;
    }
    this.pipedProducers.set(pipedProducer.id, {
      sourceNodeId, originalProducerId, kind, roomId, participantId,
      fenceToken: token,
    });
    // The idempotent "already exists" path above yields a stand-in without
    // close(); only a real Producer is kept for teardown.
    if (typeof pipedProducer.close === 'function') {
      this._pipedProducerHandles.set(pipedProducer.id, pipedProducer);
    }
    // Secondary-index dual-write.
    let arnSet = this._pipedByArn.get(roomId);
    if (!arnSet) {
      arnSet = new Set();
      this._pipedByArn.set(roomId, arnSet);
    }
    arnSet.add(pipedProducer.id);
    // CHANGE 2 — inbound keep-alive. A peer pushing produce into us is
    // the strongest possible signal that the pipe is alive; refresh the
    // sweep clock so we don't reap a recently-fed pipe.
    this._pipeActivity.set(sourceNodeId, Date.now());
    // Surface the piped producer to in-process subscribers (RecordingManager)
    // so a mid-recording cross-pod producer doesn't silently miss the
    // capture. Without this emit, RecordingManager's
    // _wireProducerLifecycle only catches piped producers via its
    // startup sweep (findAllProducersForChannel reads pipedProducers
    // once at recording-start); anything fanned-out AFTER that sweep
    // was invisible to the lifecycle path. See screen-share follow-up
    // sweep 2026-06-04.
    this.emit('producerPiped', {
      roomId,
      participantId,
      producerId: pipedProducer.id,
      kind,
      sourceNodeId,
      originalProducerId,
    });
    pipedProducer.observer.once('close', () => {
      this.pipedProducers.delete(pipedProducer.id);
      this._pipedProducerHandles.delete(pipedProducer.id);
      // Secondary-index dual-write — remove from arn set, drop empty sets.
      const set = this._pipedByArn.get(roomId);
      if (set) {
        set.delete(pipedProducer.id);
        if (set.size === 0) this._pipedByArn.delete(roomId);
      }
      // Symmetric to producerPiped — let subscribers (RecordingManager)
      // close the leg cleanly. Without this, ffmpeg keeps reading until
      // the upstream consumer silences out; no SIGINT, no clean moov,
      // no participantEvents.left timeline stamp.
      this.emit('producerUnpiped', {
        roomId,
        participantId,
        producerId: pipedProducer.id,
        kind,
        sourceNodeId,
        originalProducerId,
      });
    });

    return { id: pipedProducer.id };
  }

  _attachLifecycle(local, remoteNodeId) {
    const info = this.transportManager.getPipeTransport(local.id);
    if (!info) return;
    const t = info.transport;
    t.observer.once('close', () => {
      const current = this.pipes.get(remoteNodeId);
      if (current && current.localTransportId === local.id) {
        this.pipes.delete(remoteNodeId);
        log.info({ remoteNodeId, transportId: local.id }, 'pipe closed; evicted');
      }
      this.transportManager.pipeTransports.delete(local.id);
    });
  }

  /**
   * Tear down our side of a pipe.
   *
   * @param {string} remoteNodeId
   * @param {string} reason  - logged for diagnosis
   * @param {object} [opts]
   * @param {boolean} [opts.sendReset=true]  - whether to POST a reset to the
   *   peer. Default true (legacy callers). Pass false when the caller is
   *   about to immediately re-handshake — the reset POST would race the
   *   handshake POST at the peer, and if reset arrives after handshake
   *   completes, the peer evicts the freshly-built pipe and the rebuild
   *   silently fails.
   */
  /**
   * Close all piped Producers we hold for the given room (ARN). Called from
   * app.js's `resource:orphaned` listener when distributed-core notices a
   * peer's owned channel went orphan — we evict the remote-fed producers so
   * the local mediasoup router doesn't carry zombie state.
   *
   * Before 2026-05-13 this method didn't exist on MeshPipeManager but app.js
   * was guarded with `typeof === 'function'` and silently no-op'd, leaving
   * stale `pipedProducers` entries until the per-pipe lifecycle close handler
   * fired (which only happens when the entire pipe transport closes, not
   * per-room). Surfaced by K6 research agent 3.
   *
   * Returns the count of producers closed for diagnostic logs.
   */
  /**
   * Fast O(1) check: does this pod have at least one piped producer for `arn`?
   * Used on per-WHEP hot paths to decide whether to serve locally vs 307 to
   * the owner. Backed by the `_pipedByArn` secondary index.
   *
   * @param {string} arn
   * @returns {boolean}
   */
  hasPipedProducerForArn(arn) {
    if (!arn) return false;
    const set = this._pipedByArn.get(arn);
    return !!(set && set.size > 0);
  }

  /**
   * Iterate the piped producer info objects for an arn. O(per-arn pipes).
   * Returns an iterator of the same `{ sourceNodeId, originalProducerId,
   * kind, roomId, participantId }` info objects that `pipedProducers` holds.
   *
   * @param {string} arn
   * @returns {Iterable<{producerId: string, info: object}>}
   */
  *pipedProducersForArn(arn) {
    if (!arn) return;
    const set = this._pipedByArn.get(arn);
    if (!set) return;
    for (const producerId of set) {
      const info = this.pipedProducers.get(producerId);
      if (info) yield { producerId, info };
    }
  }

  /**
   * Tear down ALL state keyed on a departed cluster node. Called by the
   * `member:left` event handler (see setClusterManager) and also exposed as
   * a public method so callers that don't use setClusterManager can invoke it
   * directly (e.g. an integration test or a higher-level manager).
   *
   * Steps:
   *   1. Evict the outbound pipe transport (if we hold one).
   *   2. Close every piped Producer whose source is the departing node and
   *      remove it from both the primary `pipedProducers` map and the
   *      `_pipedByArn` secondary index.
   *   3. Remove the node from `_pipeActivity` bookkeeping.
   *   4. Remove the node from `_knownPeers` so a same-id reconnect is treated
   *      as a fresh join on the next _scan tick.
   *
   * This is distinct from `teardownPipesForRoom` (which tears down by ARN)
   * and from `evictPipe` (which only tears down the transport-level pipe, not
   * the piped producer records on top of it).
   *
   * @param {string} nodeId
   */
  _teardownPipesForNode(nodeId) {
    if (!nodeId) return;

    // 1. Evict the outbound pipe (transport + reset notification to peer).
    //    If the peer just left the cluster the reset RPC will fail — that is
    //    expected and logged at warn level inside evictPipe / _sendResetTo.
    if (this.pipes.has(nodeId)) {
      this.evictPipe(nodeId, `member:left — nodeId ${nodeId}`);
    }

    // 2. Close piped producers whose source is the departed node.
    let closedProducers = 0;
    for (const [producerId, info] of this.pipedProducers) {
      if (!info || info.sourceNodeId !== nodeId) continue;

      this._closePipedProducer(producerId, info);
      closedProducers += 1;
    }

    // 3. Drop activity-map entry.
    this._pipeActivity.delete(nodeId);

    // 4. Remove from known-peers so a same-id reconnect triggers late-join
    //    replay on the next _scan tick.
    this._knownPeers.delete(nodeId);

    log.info({ nodeId, closedProducers }, 'member:left — outer-map cleanup done');
  }

  /**
   * @param {string} roomId
   * @param {object} [opts]
   * @param {string} [opts.sourceNodeId] only producers piped from this node
   *   (the orphaned owner) — a new owner's freshly piped producers survive.
   * @param {number} [opts.belowToken] only producers minted under an older
   *   fencing token.
   */
  async teardownPipesForRoom(roomId, { sourceNodeId, belowToken } = {}) {
    if (!roomId) return 0;
    const closed = this._closePipedProducers((info) => {
      if (info.roomId !== roomId) return false;
      if (sourceNodeId && info.sourceNodeId !== sourceNodeId) return false;
      if (belowToken != null && info.fenceToken != null && info.fenceToken >= belowToken) return false;
      return true;
    });
    if (closed > 0) {
      log.info({ roomId, closed, sourceNodeId, belowToken }, 'tore down piped producers for orphaned channel');
    }
    return closed;
  }

  /**
   * Close every piped producer whose info matches `predicate`, keeping
   * `pipedProducers` and the `_pipedByArn` index in step. Returns the count.
   */
  _closePipedProducers(predicate) {
    let closed = 0;
    for (const [producerId, info] of this.pipedProducers) {
      if (!info || !predicate(info)) continue;
      this._closePipedProducer(producerId, info);
      closed += 1;
    }
    return closed;
  }

  /**
   * Close one piped Producer and drop its bookkeeping. Closing the real
   * Producer fires its observer, which clears `pipedProducers` /
   * `_pipedByArn` and emits `producerUnpiped` (RecordingManager closes the
   * leg). The explicit removal below covers entries without a live
   * Producer (the idempotent "already exists" path, or an already-closed
   * one) and emits `producerUnpiped` for them so producerPiped and
   * producerUnpiped stay paired. Idempotent.
   */
  _closePipedProducer(producerId, info) {
    const handle = this._pipedProducerHandles.get(producerId);
    this._pipedProducerHandles.delete(producerId);
    if (handle && !handle.closed) {
      try { handle.close(); } catch (err) {
        log.warn({ producerId, err: err.message }, 'piped producer close() threw');
      }
    }
    if (!this.pipedProducers.has(producerId)) return; // observer already cleaned up
    this.pipedProducers.delete(producerId);
    // Keep the _pipedByArn secondary index in step: a stale entry makes
    // hasPipedProducerForArn() true and WHEP consumes a dead producer.
    const arnSet = info && this._pipedByArn.get(info.roomId);
    if (arnSet) {
      arnSet.delete(producerId);
      if (arnSet.size === 0) this._pipedByArn.delete(info.roomId);
    }
    if (info) {
      this.emit('producerUnpiped', {
        roomId: info.roomId,
        participantId: info.participantId,
        producerId,
        kind: info.kind,
        sourceNodeId: info.sourceNodeId,
        originalProducerId: info.originalProducerId,
      });
    }
  }

  /**
   * Receiver side of mesh.pipe.close: the origin's producer closed, so
   * close our piped copy. Only the node that piped a producer may close
   * it. Not fenced by token: it can only retract that node's own producer
   * (which a newer owner's fence would retire anyway). Idempotent; a close
   * that arrives before its produce is remembered for
   * CLOSED_AT_ORIGIN_TTL_MS.
   *
   * @param {{ sourceNodeId: string, id: string, roomId?: string }} payload
   * @returns {Promise<{ closed: boolean }>}
   */
  async handleRemoteClose({ sourceNodeId, id, roomId } = {}) {
    if (!sourceNodeId || !id) return { closed: false };
    const inflight = this._inflightProduces && this._inflightProduces.get(id);
    if (inflight) {
      try { await inflight; } catch (_) { /* the produce failed — nothing to close */ }
    }
    const info = this.pipedProducers.get(id);
    if (!info) {
      this._rememberClosedAtOrigin(sourceNodeId, id);
      log.debug({ producerId: id, sourceNodeId, roomId }, 'mesh.pipe.close for unknown piped producer — remembered');
      return { closed: false };
    }
    if (info.sourceNodeId !== sourceNodeId) {
      log.warn({ producerId: id, sourceNodeId, owner: info.sourceNodeId, roomId: info.roomId },
        'mesh.pipe.close from a node that did not pipe this producer — ignored');
      return { closed: false };
    }
    this._closePipedProducer(id, info);
    log.info({ producerId: id, sourceNodeId, roomId: info.roomId }, 'piped producer closed — origin producer closed');
    return { closed: true };
  }

  _rememberClosedAtOrigin(sourceNodeId, id) {
    const now = Date.now();
    for (const [key, expires] of this._closedAtOrigin) {
      if (expires <= now) this._closedAtOrigin.delete(key);
    }
    this._closedAtOrigin.set(`${sourceNodeId}|${id}`, now + CLOSED_AT_ORIGIN_TTL_MS);
  }

  _wasClosedAtOrigin(sourceNodeId, id) {
    const key = `${sourceNodeId}|${id}`;
    const expires = this._closedAtOrigin.get(key);
    if (expires == null) return false;
    if (expires <= Date.now()) {
      this._closedAtOrigin.delete(key);
      return false;
    }
    return true;
  }

  /**
   * Origin side: remember that `producer` was (or is being) piped to
   * `remoteNodeId`, and on the producer's first fan-out hook its close to
   * send mesh.pipe.close to every such peer.
   */
  _noteFannedOut(producer, remoteNodeId, roomId) {
    if (!producer || !producer.id) return;
    let remotes = this._fannedOutTo.get(producer.id);
    if (!remotes) {
      remotes = new Set();
      this._fannedOutTo.set(producer.id, remotes);
      const obs = producer.observer;
      if (obs && typeof obs.once === 'function') {
        obs.once('close', () => {
          const targets = this._fannedOutTo.get(producer.id);
          this._fannedOutTo.delete(producer.id);
          if (targets) this._sendCloseToPeers(producer.id, roomId, targets);
        });
      }
    }
    remotes.add(remoteNodeId);
  }

  _sendCloseToPeers(producerId, roomId, remoteNodeIds) {
    if (!this.peerMessaging) return;
    for (const remoteNodeId of remoteNodeIds) {
      // Best effort: a peer that never hears this still cleans up through
      // member-left, pipe reset, or room teardown.
      Promise.resolve()
        .then(() => this.peerMessaging.sendToPeer(
          remoteNodeId, 'mesh.pipe.close', { sourceNodeId: this.nodeId, id: producerId, roomId }))
        .catch(err => log.warn({ remoteNodeId, producerId, err: err.message }, 'mesh.pipe.close send failed'));
    }
  }

  evictPipe(remoteNodeId, reason, { sendReset = true } = {}) {
    const pipe = this.pipes.get(remoteNodeId);
    if (!pipe) return;
    this.pipes.delete(remoteNodeId);
    log.info({ remoteNodeId, reason, transportId: pipe.localTransportId, sendReset }, 'evicting pipe');
    const info = this.transportManager.getPipeTransport(pipe.localTransportId);
    if (info && info.transport && !info.transport.closed) {
      try { info.transport.close(); } catch (_) {}
    }
    this.transportManager.pipeTransports.delete(pipe.localTransportId);
    // Tell the peer to drop its side too — unless the caller is about to
    // re-handshake (in which case the fresh handshake itself signals the
    // peer to rebuild, and a racing reset would tear down the new pipe).
    if (sendReset) {
      this._sendResetTo(remoteNodeId).catch(() => {});
    }
  }

  async _sendResetTo(remoteNodeId) {
    if (!this.coordination.isConnected()) return;
    if (!this.peerMessaging) return;
    const remote = await this.coordination.getMember(remoteNodeId);
    if (!remote) return;
    log.debug({ remoteNodeId }, 'sending reset to peer');
    this.peerMessaging
      .sendToPeer(remoteNodeId, 'mesh.pipe.reset', { sourceNodeId: this.nodeId })
      .catch((err) => log.warn({ remoteNodeId, err: err.message }, 'reset failed'));
  }

  /**
   * Track a local producer that's been (or is about to be) fanned-out so
   * the late-join recovery path in _scan can re-fan it to peers that
   * appear after the original fan-out tick. The entry is removed when the
   * producer closes naturally — without that, a closed producer would
   * get repeatedly re-fanned and we'd crash inside transport.consume().
   */
  _trackLocalArnProducer(roomId, producer, participantId) {
    if (!producer || !producer.id) return;
    let producerMap = this._localArnProducers.get(roomId);
    if (!producerMap) {
      producerMap = new Map();
      this._localArnProducers.set(roomId, producerMap);
    }
    if (producerMap.has(producer.id)) return; // already tracked
    producerMap.set(producer.id, { producer, participantId });

    // Auto-cleanup on producer close. Use observer.once when available
    // (mediasoup Producer + the test mocks both expose this shape). If
    // the producer object doesn't have an observer (some test shims),
    // fall back to silent skip — _scan will fail-warn on the closed
    // producer attempt and skip it, which is non-fatal.
    const obs = producer.observer;
    if (obs && typeof obs.once === 'function') {
      obs.once('close', () => {
        const m = this._localArnProducers.get(roomId);
        if (!m) return;
        m.delete(producer.id);
        if (m.size === 0) this._localArnProducers.delete(roomId);
      });
    }
  }

  /**
   * Dispatch a mesh.pipe.produce RPC to a peer. Returns the parsed
   * `{ id }` response. Throws on transport error or `{ error: "..." }`
   * response body.
   */
  async _sendProduceRpc(remote, payload) {
    if (!this.peerMessaging) {
      throw new Error('mesh-pipe: peerMessaging required (legacy HTTP path removed)');
    }
    const result = await this.peerMessaging.requestPeer(
      remote.id, 'mesh.pipe.produce', payload, { timeoutMs: 4000 }
    );
    if (result && result.error) throw new Error(result.error);
    return result;
  }
}

module.exports = MeshPipeManager;
