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
  constructor({ nodeId, router, transportManager, redisMesh, coordination, listenIp, announcedIp }) {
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

    this._scanTimer = null;
  }

  start() {
    if (this._scanTimer) return;
    this._scanTimer = setInterval(() => this._scan().catch(err => {
      log.error({ err: err.message }, 'scan error');
    }), SCAN_INTERVAL_MS);
    this._scan().catch(() => {});
    // Broadcast aliveness so any peer holding a stale pipe to us drops it.
    this._broadcastReset().catch(err => {
      log.error({ err: err.message }, 'initial reset broadcast failed');
    });
  }

  async _broadcastReset() {
    if (!this.coordination.isConnected()) return;
    const nodes = await this.coordination.getMembers();
    for (const remote of nodes) {
      if (remote.id === this.nodeId) continue;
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

    const overall = Promise.allSettled(requests);
    const timeout = new Promise(resolve => setTimeout(resolve, 2000));
    await Promise.race([overall, timeout]);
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

      const responseBody = await makeHttpRequest({
        hostname: remote.host,
        port: remote.port,
        path: '/api/mesh/pipe/handshake',
        method: 'POST',
        timeout: 4000,
        headers: { 'Content-Type': 'application/json' }
      }, {
        sourceNodeId: this.nodeId,
        ip: local.ip,
        port: local.port,
        srtpParameters: local.srtpParameters
      });
      const remoteSide = JSON.parse(responseBody);
      if (remoteSide.error) throw new Error(remoteSide.error);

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
        log.warn({ remoteId: remote.id, producerId: producer.id }, 'no pipe yet, skipping fan-out');
        continue;
      }
      try {
        const info = this.transportManager.getPipeTransport(pipe.localTransportId);
        if (!info) {
          log.error({ transportId: pipe.localTransportId }, 'local pipe transport missing');
          this.evictPipe(remote.id, 'local transport missing');
          continue;
        }
        const pipeConsumer = await info.transport.consume({ producerId: producer.id });

        const responseBody = await makeHttpRequest({
          hostname: remote.host,
          port: remote.port,
          path: '/api/mesh/pipe/produce',
          method: 'POST',
          timeout: 4000,
          headers: { 'Content-Type': 'application/json' }
        }, {
          sourceNodeId: this.nodeId,
          originalProducerId: producer.id,
          id: pipeConsumer.id,
          kind: pipeConsumer.kind,
          rtpParameters: pipeConsumer.rtpParameters,
          paused: pipeConsumer.producerPaused,
          roomId,
          participantId
        });
        const result = JSON.parse(responseBody);
        if (result.error) throw new Error(result.error);

        pipe.failures = 0;
        log.info({ producerId: producer.id, remoteId: remote.id, remoteProducerId: result.id }, 'fanned out producer');
      } catch (err) {
        pipe.failures = (pipe.failures || 0) + 1;
        log.error({ remoteId: remote.id, failures: pipe.failures, maxFailures: MAX_PIPE_FAILURES, err: err.message }, 'fan-out failed');
        // "No pipe from <self>" means peer evicted their side; our pipe is
        // half-broken — evict + re-handshake immediately, retry once inline.
        const peerEvicted = /No pipe from /.test(err.message);
        if (peerEvicted || pipe.failures >= MAX_PIPE_FAILURES) {
          this.evictPipe(remote.id, peerEvicted ? 'peer reports no pipe' : `${pipe.failures} consecutive failures`);
          if (peerEvicted && this.nodeId < remote.id) {
            try {
              await this.ensurePipe(remote);
              const fresh = this.pipes.get(remote.id);
              if (fresh) {
                const info2 = this.transportManager.getPipeTransport(fresh.localTransportId);
                const pipeConsumer = await info2.transport.consume({ producerId: producer.id });
                await makeHttpRequest({
                  hostname: remote.host, port: remote.port,
                  path: '/api/mesh/pipe/produce', method: 'POST', timeout: 4000,
                  headers: { 'Content-Type': 'application/json' }
                }, {
                  sourceNodeId: this.nodeId, originalProducerId: producer.id,
                  id: pipeConsumer.id, kind: pipeConsumer.kind,
                  rtpParameters: pipeConsumer.rtpParameters,
                  paused: pipeConsumer.producerPaused, roomId, participantId
                });
                log.info({ remoteId: remote.id }, 'recovered fan-out after re-handshake');
              }
            } catch (e) {
              log.error({ remoteId: remote.id, err: e.message }, 'inline recovery failed');
            }
          }
        }
      }
    }
  }

  /**
   * Target side: receive RTP on the pipe and republish as a local producer.
   * Idempotent: if a piped producer already exists for the same
   * originalProducerId + roomId, the existing entry is returned instead of
   * creating a duplicate.
   */
  async handleRemoteProduce({
    sourceNodeId, originalProducerId, id, kind, rtpParameters, paused,
    roomId, participantId
  }) {
    // Idempotency check: avoid creating duplicate pipe producers for the same
    // original producer in the same room.
    for (const [existingId, existingInfo] of this.pipedProducers) {
      if (existingInfo.originalProducerId === originalProducerId && existingInfo.roomId === roomId) {
        log.info({ originalProducerId, roomId, existingId }, 'pipe producer already exists; returning existing');
        return { id: existingId };
      }
    }

    const pipe = this.pipes.get(sourceNodeId);
    if (!pipe) throw new Error(`No pipe from ${sourceNodeId}`);
    const info = this.transportManager.getPipeTransport(pipe.localTransportId);
    if (!info) throw new Error(`Local pipe transport for ${sourceNodeId} missing`);

    const pipedProducer = await info.transport.produce({
      id, kind, rtpParameters, paused,
      appData: { originalProducerId, sourceNodeId, isPiped: true }
    });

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

  evictPipe(remoteNodeId, reason) {
    const pipe = this.pipes.get(remoteNodeId);
    if (!pipe) return;
    this.pipes.delete(remoteNodeId);
    log.info({ remoteNodeId, reason, transportId: pipe.localTransportId }, 'evicting pipe');
    const info = this.transportManager.getPipeTransport(pipe.localTransportId);
    if (info && info.transport && !info.transport.closed) {
      try { info.transport.close(); } catch (_) {}
    }
    this.transportManager.pipeTransports.delete(pipe.localTransportId);
    // Tell the peer to drop its side too. Otherwise the lower-id node keeps a
    // phantom pipe and the higher-id node (us) waits forever for re-handshake.
    this._sendResetTo(remoteNodeId).catch(() => {});
  }

  async _sendResetTo(remoteNodeId) {
    if (!this.coordination.isConnected()) return;
    const remote = await this.coordination.getMember(remoteNodeId);
    if (!remote) return;
    makeHttpRequest({
      hostname: remote.host,
      port: remote.port,
      path: '/api/mesh/pipe/reset',
      method: 'POST',
      timeout: 2000,
      headers: { 'Content-Type': 'application/json' }
    }, { sourceNodeId: this.nodeId }).catch(() => {});
  }
}

module.exports = MeshPipeManager;
