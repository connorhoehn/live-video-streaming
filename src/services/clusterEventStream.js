'use strict';

const BUFFER_MAX = 100;
const PIPE_POLL_INTERVAL = 3000;

class ClusterEventStream {
  constructor({ io, roomManager, meshPipeManager, transportManager, clusterAdapter, hlsMuxer }) {
    this.io = io;
    this.buffer = [];
    this._pipeSnapshot = new Map(); // trackId -> pipe info for change detection
    this._pollTimer = null;

    this._wire(roomManager, meshPipeManager, transportManager, clusterAdapter, hlsMuxer);
  }

  // ---------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------

  getRecentEvents() {
    return [...this.buffer];
  }

  // ---------------------------------------------------------------
  // Internal: push an event into the buffer and broadcast
  // ---------------------------------------------------------------

  _push(event) {
    this.buffer.push(event);
    if (this.buffer.length > BUFFER_MAX) this.buffer.shift();
    this.io.to('dashboard').emit('cluster:event', event);
    // Scoped emission for detail page subscriptions
    const roomId = event.data && (event.data.roomId || event.data.channelArn || event.data.resourceId);
    if (roomId) {
      this.io.to(`dashboard:channel:${roomId}`).emit('cluster:event', event);
    }
    if (event.nodeId) {
      this.io.to(`dashboard:node:${event.nodeId}`).emit('cluster:event', event);
    }
  }

  _makeEvent(type, data) {
    return {
      type,
      nodeId: process.env.NODE_ID || 'unknown',
      timestamp: Date.now(),
      data: data || {},
    };
  }

  // ---------------------------------------------------------------
  // Wire event sources
  // ---------------------------------------------------------------

  _wire(roomManager, meshPipeManager, transportManager, clusterAdapter, hlsMuxer) {
    // --- RoomManager (EventEmitter) ---
    if (roomManager) {
      roomManager.on('roomCreated', (data) => {
        this._push(this._makeEvent('room.created', data));
      });
      roomManager.on('roomClosed', (data) => {
        this._push(this._makeEvent('room.closed', data));
      });
      roomManager.on('participantJoined', (data) => {
        this._push(this._makeEvent('participant.joined', data));
      });
      roomManager.on('participantLeft', (data) => {
        this._push(this._makeEvent('participant.left', data));
      });
      roomManager.on('producerAdded', (data) => {
        this._push(this._makeEvent('producer.created', data));
      });
      roomManager.on('producerRemoved', (data) => {
        this._push(this._makeEvent('producer.closed', data));
      });
    }

    // --- MeshPipeManager: poll pipes map for changes every 3s ---
    if (meshPipeManager) {
      // If meshPipeManager exposes an onEvent callback, register it
      if (typeof meshPipeManager.onEvent === 'function') {
        meshPipeManager.onEvent((evt) => {
          this._push(this._makeEvent(evt.type || 'pipe.established', evt.data || evt));
        });
      }

      // Poll meshPipeManager.pipes for added/removed entries
      this._pollTimer = setInterval(() => {
        this._pollPipes(meshPipeManager);
      }, PIPE_POLL_INTERVAL);
    }

    // --- ClusterAdapter / ResourceRouter: ownership events ---
    if (clusterAdapter && clusterAdapter.router) {
      const router = clusterAdapter.router;

      router.on('resource:claimed', (handle) => {
        this._push(this._makeEvent('ownership.claimed', {
          resourceId: handle.resourceId || handle.entityId,
          ownerNodeId: handle.ownerNodeId,
        }));
      });

      router.on('resource:released', (handle) => {
        this._push(this._makeEvent('ownership.released', {
          resourceId: handle.resourceId || handle.entityId,
          ownerNodeId: handle.ownerNodeId,
        }));
      });

      router.on('resource:orphaned', (handle) => {
        this._push(this._makeEvent('ownership.released', {
          resourceId: handle.resourceId || handle.entityId,
          ownerNodeId: handle.ownerNodeId,
          orphaned: true,
        }));
      });
    }

    // --- HlsMuxer: hls started/stopped ---
    if (hlsMuxer) {
      if (typeof hlsMuxer.on === 'function') {
        hlsMuxer.on('hlsStarted', (data) => {
          this._push(this._makeEvent('hls.started', data));
        });
        hlsMuxer.on('hlsStopped', (data) => {
          this._push(this._makeEvent('hls.stopped', data));
        });
      }
    }
  }

  // ---------------------------------------------------------------
  // Pipe polling: detect additions/removals in meshPipeManager.pipes
  // ---------------------------------------------------------------

  _pollPipes(meshPipeManager) {
    const currentPipes = meshPipeManager.pipes;
    if (!currentPipes || typeof currentPipes.keys !== 'function') return;

    const currentKeys = new Set(currentPipes.keys());
    const previousKeys = new Set(this._pipeSnapshot.keys());

    // New pipes
    for (const key of currentKeys) {
      if (!previousKeys.has(key)) {
        this._push(this._makeEvent('pipe.established', { pipeId: key }));
      }
    }

    // Removed pipes
    for (const key of previousKeys) {
      if (!currentKeys.has(key)) {
        this._push(this._makeEvent('pipe.broken', { pipeId: key }));
      }
    }

    // Update snapshot
    this._pipeSnapshot = new Map(currentPipes);
  }

  // ---------------------------------------------------------------
  // Cleanup
  // ---------------------------------------------------------------

  stop() {
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }
}

module.exports = ClusterEventStream;
