/**
 * PipePullHandler — responds to cross-pod pipe-pull requests via PeerMessaging.
 *
 * When a WHEP viewer lands on a pod that doesn't have the producer locally
 * (and push fan-out missed it), the viewer's pod sends a `sfu:pipe:pull`
 * request to the owner pod. This handler:
 *   1. Verifies the requested producer exists locally.
 *   2. Ensures a pipe transport exists to the requester.
 *   3. Consumes from the local producer onto the pipe transport.
 *   4. Tells the requester (via handleRemoteProduce on the requesting side)
 *      how to produce locally from the piped RTP.
 *
 * Topic: 'sfu:pipe:pull'
 * Request payload: { producerId, channelArn, kind, requesterNodeId }
 * Response payload: { id, kind, rtpParameters, paused, originalProducerId, roomId, participantId }
 */
const log = require('../log').child({ subsystem: 'pipe-pull-handler' });

class PipePullHandler {
  /**
   * @param {object} opts
   * @param {import('../services/cluster-adapter')} opts.clusterAdapter
   * @param {import('./MeshPipeManager')} opts.meshPipeManager
   * @param {import('../managers/TransportManager')} opts.transportManager
   * @param {object} opts.router - mediasoup Router
   * @param {string} opts.nodeId
   */
  constructor({ clusterAdapter, meshPipeManager, transportManager, router, nodeId }) {
    this.clusterAdapter = clusterAdapter;
    this.meshPipeManager = meshPipeManager;
    this.transportManager = transportManager;
    this.router = router;
    this.nodeId = nodeId;
    this._unsubscribe = null;
  }

  start() {
    if (this._unsubscribe) return;
    const peer = this.clusterAdapter.peer;
    if (!peer) {
      log.warn('PeerMessaging not available; PipePullHandler inactive');
      return;
    }

    this._unsubscribe = peer.onPeerRequest('sfu:pipe:pull', async (ctx) => {
      const { producerId, channelArn, kind, requesterNodeId } = ctx.payload;
      log.info({ producerId, channelArn, kind, requesterNodeId }, 'pipe-pull request received');

      // Verify producer exists locally
      const producer = this.transportManager.getProducer(producerId);
      if (!producer) {
        throw new Error(`Producer ${producerId} not found locally`);
      }

      // Find or create pipe to the requester
      const remote = { id: requesterNodeId, host: null, port: null };
      // Look up the requester's network info from cluster membership
      const aliveNodes = this.clusterAdapter.getAliveNodes();
      const requesterNode = aliveNodes.find(n => n.nodeId === requesterNodeId);
      if (!requesterNode) {
        throw new Error(`Requester node ${requesterNodeId} not found in cluster`);
      }
      remote.host = requesterNode.host;
      remote.port = requesterNode.port;

      // Ensure pipe exists to the requester
      let pipe = this.meshPipeManager.pipes.get(requesterNodeId);
      if (!pipe) {
        await this.meshPipeManager.ensurePipe(remote);
        pipe = this.meshPipeManager.pipes.get(requesterNodeId);
      }
      if (!pipe) {
        throw new Error(`Could not establish pipe to ${requesterNodeId}`);
      }

      // Consume from local producer onto pipe transport
      const info = this.transportManager.getPipeTransport(pipe.localTransportId);
      if (!info) {
        throw new Error(`Pipe transport ${pipe.localTransportId} not found`);
      }

      const pipeConsumer = await info.transport.consume({ producerId: producer.id });

      // Determine roomId and participantId from the producer's transport
      let roomId = channelArn;
      let participantId = null;
      // Try to find participant info from room
      const roomManager = this._roomManager;
      if (roomManager) {
        const room = roomManager.getRoom(channelArn);
        if (room && room.participants) {
          for (const [pid, part] of Object.entries(room.participants)) {
            if (part.producers && (part.producers instanceof Map ? part.producers.has(producerId) : producerId in part.producers)) {
              participantId = pid;
              break;
            }
          }
        }
      }

      log.info({
        producerId, requesterNodeId, pipeConsumerId: pipeConsumer.id
      }, 'pipe-pull: consumed producer onto pipe');

      return {
        id: pipeConsumer.id,
        kind: pipeConsumer.kind,
        rtpParameters: pipeConsumer.rtpParameters,
        paused: pipeConsumer.producerPaused,
        originalProducerId: producerId,
        roomId,
        participantId,
        sourceNodeId: this.nodeId,
      };
    });

    log.info('PipePullHandler started');
  }

  /**
   * Inject the RoomManager reference (set after construction since it may
   * not be available at PipePullHandler instantiation time).
   */
  setRoomManager(roomManager) {
    this._roomManager = roomManager;
  }

  stop() {
    if (this._unsubscribe) {
      this._unsubscribe();
      this._unsubscribe = null;
      log.info('PipePullHandler stopped');
    }
  }
}

module.exports = PipePullHandler;
