'use strict';

const log = require('../log').child({ subsystem: 'health' });

let _interval = null;

/**
 * Start a periodic transport health logger that emits a single structured
 * log line every `interval` ms summarizing the state of all active transports,
 * producers, consumers, and pipe transports.
 *
 * @param {object} opts
 * @param {object} opts.transportManager - TransportManager instance
 * @param {object} opts.roomManager      - RoomManager instance
 * @param {object} [opts.meshPipeManager] - MeshPipeManager instance (optional)
 * @param {number} [opts.interval=30000]  - Tick interval in ms
 */
function startTransportHealthLog({ transportManager, roomManager, meshPipeManager, interval = 30000 }) {
  if (_interval) {
    // Already running — clear previous to avoid duplicates
    clearInterval(_interval);
  }

  _interval = setInterval(() => {
    try {
      const summary = collectSummary(transportManager, roomManager, meshPipeManager);
      log.info('transport health snapshot', summary);
    } catch (err) {
      log.warn('transport health snapshot failed', { error: err.message });
    }
  }, interval);

  // Don't hold the process open just for diagnostics
  if (_interval.unref) _interval.unref();
}

/**
 * Stop the periodic health logger.
 */
function stopTransportHealthLog() {
  if (_interval) {
    clearInterval(_interval);
    _interval = null;
  }
}

/**
 * Collect transport health summary from manager state.
 */
function collectSummary(transportManager, roomManager, meshPipeManager) {
  // --- WebRTC transports by DTLS state ---
  const dtlsStates = { new: 0, connecting: 0, connected: 0, closed: 0, failed: 0 };
  const totalWebRtc = transportManager.transports.size;

  for (const entry of transportManager.transports.values()) {
    const t = entry.transport;
    const state = t.dtlsState || 'new';
    if (dtlsStates[state] !== undefined) {
      dtlsStates[state]++;
    } else {
      dtlsStates[state] = 1;
    }
  }

  // --- Producers ---
  let producersAlive = 0;
  let producersClosed = 0;
  // --- Consumers ---
  let consumersAlive = 0;
  let consumersClosed = 0;
  let consumersPaused = 0;
  let consumersActive = 0;

  // Rooms with active producers: { roomId: producerCount }
  const roomProducers = {};

  for (const entry of transportManager.transports.values()) {
    const t = entry.transport;
    const roomId = entry.roomId;

    // Producers stored in transport.appData.producers (Map)
    if (t.appData && t.appData.producers) {
      for (const producer of t.appData.producers.values()) {
        if (producer.closed) {
          producersClosed++;
        } else {
          producersAlive++;
          if (roomId) {
            roomProducers[roomId] = (roomProducers[roomId] || 0) + 1;
          }
        }
      }
    }

    // Consumers stored in transport.appData.consumers (Map)
    if (t.appData && t.appData.consumers) {
      for (const consumer of t.appData.consumers.values()) {
        if (consumer.closed) {
          consumersClosed++;
        } else {
          consumersAlive++;
          if (consumer.paused) {
            consumersPaused++;
          } else {
            consumersActive++;
          }
        }
      }
    }
  }

  // --- Pipe transports ---
  const pipeCount = transportManager.pipeTransports.size;
  const pipeNodes = [];
  for (const entry of transportManager.pipeTransports.values()) {
    const dest = entry.destinationNode;
    if (dest && !pipeNodes.includes(dest)) {
      pipeNodes.push(dest);
    }
  }

  return {
    webrtc: {
      total: totalWebRtc,
      dtls: dtlsStates,
    },
    producers: {
      total: producersAlive + producersClosed,
      alive: producersAlive,
      closed: producersClosed,
    },
    consumers: {
      total: consumersAlive + consumersClosed,
      alive: consumersAlive,
      closed: consumersClosed,
      paused: consumersPaused,
      active: consumersActive,
    },
    pipes: {
      total: pipeCount,
      connectedNodes: pipeNodes,
    },
    roomsWithProducers: roomProducers,
  };
}

module.exports = { startTransportHealthLog, stopTransportHealthLog };
