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
 */
const { makeHttpRequest } = require('../utils/http');
const { withOperationTimeout, OperationTimeoutError } = require('distributed-core');
const log = require('../log').child({ subsystem: 'mesh-pipe' });

const SCAN_INTERVAL_MS = 3000;
const MAX_PIPE_FAILURES = 3;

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

class MeshPipeManager {
  constructor({
    nodeId, router, transportManager, redisMesh, coordination,
    listenIp, announcedIp,
    // Phase F dual-transport (default off): when BOTH peerMessaging and
    // peerDispatcher are provided AND process.env.USE_DCORE_PEER_MESSAGING
    // === 'true', cross-pod RPC rides distributed-core's PeerMessaging
    // instead of HTTP POSTs to /api/mesh/pipe/*. Default: HTTP path
    // (legacy + safer baseline; flip to dcore after live verification).
    peerMessaging,
    peerDispatcher,
  }) {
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
    // pipedProducerId -> Promise (Phase C idempotency, see handleRemoteProduce)
    this._inflightProduces = new Map();

    this.peerMessaging = peerMessaging || null;
    this.peerDispatcher = peerDispatcher || null;
    this.useDcorePeer =
      this.peerMessaging !== null &&
      this.peerDispatcher !== null &&
      process.env.USE_DCORE_PEER_MESSAGING === 'true';

    this._scanTimer = null;
  }

  start() {
    if (this._scanTimer) return;
    if (this.useDcorePeer) {
      this._registerDispatcherHandlers();
      this.peerDispatcher.start();
      log.info({ nodeId: this.nodeId }, 'mesh-pipe RPC riding distributed-core PeerMessaging');
    }
    this._scanTimer = setInterval(() => this._scan().catch(err => {
      log.error({ err: err.message }, 'scan error');
    }), SCAN_INTERVAL_MS);
    this._scan().catch(() => {});
    // Broadcast aliveness so any peer holding a stale pipe to us drops it.
    this._broadcastReset().catch(err => {
      log.error({ err: err.message }, 'initial reset broadcast failed');
    });
  }

  /**
   * Register PeerMessageDispatcher handlers for the 3 mesh-pipe topics. Must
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
      // Reset is fire-and-forget; the handler exists in src/api/mesh/reset.js
      // for the HTTP path. Replicate its behavior here so the dispatcher path
      // is functionally equivalent.
      if (payload && payload.sourceNodeId) {
        this.evictPipe(payload.sourceNodeId, 'reset from peer (dcore)', { sendReset: false });
      }
    });
  }

  async _broadcastReset() {
    if (!this.coordination.isConnected()) return;
    const nodes = await this.coordination.getMembers();
    for (const remote of nodes) {
      if (remote.id === this.nodeId) continue;
      if (this.useDcorePeer) {
        this.peerMessaging
          .sendToPeer(remote.id, 'mesh.pipe.reset', { sourceNodeId: this.nodeId })
          .catch(err => log.warn({ remoteId: remote.id, err: err.message }, 'reset broadcast (dcore) failed'));
        continue;
      }
      makeHttpRequest({
        hostname: remote.host,
        port: remote.port,
        path: '/api/mesh/pipe/reset',
        method: 'POST',
        timeout: 4000,
        headers: { 'Content-Type': 'application/json' }
      }, { sourceNodeId: this.nodeId })
        .catch(err => log.warn({ remoteId: remote.id, err: err.message }, 'reset broadcast failed'));
    }
  }

  async broadcastShutdown() {
    if (!this.coordination.isConnected()) return;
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
      makeHttpRequest({
        hostname: remote.host,
        port: remote.port,
        path: '/api/mesh/pipe/reset',
        method: 'POST',
        timeout: 1500,
        headers: { 'Content-Type': 'application/json' }
      }, { sourceNodeId: this.nodeId })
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
  }

  async _scan() {
    if (!this.coordination.isConnected()) return;
    const nodes = await this.coordination.getMembers();
    const activeIds = new Set(nodes.map(n => n.id));

    // Evict pipes whose remote is no longer in Redis active set (peer crashed/timed out).
    for (const remoteId of [...this.pipes.keys()]) {
      if (!activeIds.has(remoteId)) {
        this.evictPipe(remoteId, 'peer no longer active in Redis');
      }
    }

    for (const remote of nodes) {
      if (remote.id === this.nodeId) continue;
      if (this.pipes.has(remote.id)) continue;
      // Lower-id side initiates; higher-id side waits passively for handshake.
      if (this.nodeId < remote.id) {
        this.ensurePipe(remote).catch(err => {
          log.error({ remoteId: remote.id, err: err.message }, 'ensurePipe failed');
        });
      }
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

      const handshakePayload = {
        sourceNodeId: this.nodeId,
        ip: local.ip,
        port: local.port,
        srtpParameters: local.srtpParameters,
      };
      let remoteSide;
      if (this.useDcorePeer) {
        remoteSide = await this.peerMessaging.requestPeer(
          remote.id, 'mesh.pipe.handshake', handshakePayload, { timeoutMs: 4000 }
        );
        if (remoteSide && remoteSide.error) throw new Error(remoteSide.error);
      } else {
        const responseBody = await makeHttpRequest({
          hostname: remote.host,
          port: remote.port,
          path: '/api/mesh/pipe/handshake',
          method: 'POST',
          timeout: 4000,
          headers: { 'Content-Type': 'application/json' }
        }, handshakePayload);
        remoteSide = JSON.parse(responseBody);
        if (remoteSide.error) throw new Error(remoteSide.error);
      }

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
   * Called when a remote node POSTs to /api/mesh/pipe/handshake.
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
    const nodes = (await this.coordination.getMembers()).filter(n => n.id !== this.nodeId);
    for (const remote of nodes) {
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
        continue;
      }
      const fanOutStart = Date.now();
      try {
        const info = this.transportManager.getPipeTransport(pipe.localTransportId);
        if (!info) {
          log.error({ arn: roomId, transportId: pipe.localTransportId }, 'local pipe transport missing');
          this.evictPipe(remote.id, 'local transport missing');
          continue;
        }
        const pipeConsumer = await info.transport.consume({ producerId: producer.id });

        const result = await this._sendProduceRpc(remote, {
          sourceNodeId: this.nodeId,
          originalProducerId: producer.id,
          id: pipeConsumer.id,
          kind: pipeConsumer.kind,
          rtpParameters: pipeConsumer.rtpParameters,
          paused: pipeConsumer.producerPaused,
          roomId,
          participantId,
        });

        pipe.failures = 0;
        // hub#1236 — sourceNodeId + targetNodeId + durationMs on the
        // success line so on-call can compute per-hop pipe latency from
        // log queries without correlating two events.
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
                  id: pipeConsumer.id, kind: pipeConsumer.kind,
                  rtpParameters: pipeConsumer.rtpParameters,
                  paused: pipeConsumer.producerPaused, roomId, participantId,
                });
                fresh.failures = 0;
                log.info({ arn: roomId, remoteId: remote.id, producerId: producer.id, remoteProducerId: retryResult.id }, 'recovered fan-out after re-handshake');
              }
            } catch (e) {
              log.error({ arn: roomId, remoteId: remote.id, producerId: producer.id, err: e.message }, 'inline recovery failed — peer will not see this producer');
            }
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
    roomId, participantId
  }) {
    // Idempotency guard: covers two duplicate-delivery shapes that hit
    // mediasoup's "Channel request handler with ID ... already exists"
    // error in dcore mode.
    //
    // (1) Settled duplicate — the first POST already finished, so we
    //     have the piped producer in our map. Return its id.
    if (this.pipedProducers.has(id)) {
      const existing = this.pipedProducers.get(id);
      if (existing.sourceNodeId === sourceNodeId) {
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
        // on the source side — by the time our /api/mesh/pipe/produce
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

    this.pipedProducers.set(pipedProducer.id, {
      sourceNodeId, originalProducerId, kind, roomId, participantId
    });
    pipedProducer.observer.once('close', () => {
      this.pipedProducers.delete(pipedProducer.id);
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
  async teardownPipesForRoom(roomId) {
    if (!roomId) return 0;
    let closed = 0;
    for (const [producerId, info] of this.pipedProducers) {
      if (info && info.roomId === roomId) {
        // Close the piped Producer via TransportManager so its observer
        // fires and we get the same cleanup as a natural transport close.
        const live = this.transportManager
          && this.transportManager.getProducer
          && this.transportManager.getProducer(producerId);
        if (live && !live.closed) {
          try { live.close(); } catch (_) {}
        }
        this.pipedProducers.delete(producerId);
        closed += 1;
      }
    }
    if (closed > 0) {
      log.info({ roomId, closed }, 'tore down piped producers for orphaned channel');
    }
    return closed;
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
    const remote = await this.coordination.getMember(remoteNodeId);
    if (!remote) return;
    // Log the POST attempt so reset cascades are visible during debugging.
    // The previous silent .catch hid every successful reset, making it
    // impossible to attribute peer-side "broadcast reset" log lines back
    // to their source without a 3-agent investigation.
    log.debug({ remoteNodeId }, 'sending reset to peer');
    if (this.useDcorePeer) {
      this.peerMessaging
        .sendToPeer(remoteNodeId, 'mesh.pipe.reset', { sourceNodeId: this.nodeId })
        .catch((err) => log.warn({ remoteNodeId, err: err.message }, 'reset (dcore) failed'));
      return;
    }
    makeHttpRequest({
      hostname: remote.host,
      port: remote.port,
      path: '/api/mesh/pipe/reset',
      method: 'POST',
      timeout: 2000,
      headers: { 'Content-Type': 'application/json' }
    }, { sourceNodeId: this.nodeId })
      .catch((err) => log.warn({ remoteNodeId, err: err.message }, 'reset POST failed'));
  }

  /**
   * Dispatch a mesh.pipe.produce RPC to a peer. Returns the parsed
   * `{ id }` response. Throws on transport error or `{ error: "..." }`
   * response body.
   *
   * Routes to PeerMessaging.requestPeer when useDcorePeer is true; otherwise
   * falls back to HTTP POST /api/mesh/pipe/produce.
   */
  async _sendProduceRpc(remote, payload) {
    if (this.useDcorePeer) {
      const result = await this.peerMessaging.requestPeer(
        remote.id, 'mesh.pipe.produce', payload, { timeoutMs: 4000 }
      );
      if (result && result.error) throw new Error(result.error);
      return result;
    }
    const responseBody = await makeHttpRequest({
      hostname: remote.host,
      port: remote.port,
      path: '/api/mesh/pipe/produce',
      method: 'POST',
      timeout: 4000,
      headers: { 'Content-Type': 'application/json' }
    }, payload);
    const result = JSON.parse(responseBody);
    if (result.error) throw new Error(result.error);
    return result;
  }
}

module.exports = MeshPipeManager;
