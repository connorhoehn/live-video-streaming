/**
 * Unit tests for PeerManager connection and room state tracking (hub#564).
 *
 * Tests peer lifecycle management, connection stats, transport/producer/consumer
 * associations, and room membership state.
 */

'use strict';

const assert = require('assert');
const { describe, it, beforeEach, afterEach } = require('node:test');
const PeerManager = require('../../src/managers/PeerManager');

describe('PeerManager', () => {
  let peerManager;

  beforeEach(() => {
    peerManager = new PeerManager();
  });

  describe('constructor', () => {
    it('should initialize empty peer map', () => {
      assert.strictEqual(peerManager.peers.size, 0);
    });

    it('should initialize connection stats with zeros', () => {
      const stats = peerManager.getConnectionStats();
      assert.strictEqual(stats.totalConnections, 0);
      assert.strictEqual(stats.activeConnections, 0);
      assert.strictEqual(stats.totalDataTransferred, 0);
    });
  });

  describe('addPeer / removePeer', () => {
    it('should add a peer with metadata', () => {
      const peer = peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
      assert.ok(peer);
      assert.strictEqual(peer.socketId, 'socket1');
      assert.strictEqual(peer.clientIp, '192.168.1.1');
      assert.ok(peer.connectedAt instanceof Date);
      assert.ok(peer.transports instanceof Set);
      assert.ok(peer.producers instanceof Set);
      assert.ok(peer.consumers instanceof Set);
      assert.ok(peer.rooms instanceof Set);
    });

    it('should increment connection stats on addPeer', () => {
      peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
      const stats = peerManager.getConnectionStats();
      assert.strictEqual(stats.totalConnections, 1);
      assert.strictEqual(stats.activeConnections, 1);
    });

    it('should retrieve peer by socketId', () => {
      peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
      const peer = peerManager.getPeer('socket1');
      assert.ok(peer);
      assert.strictEqual(peer.socketId, 'socket1');
    });

    it('should remove peer and decrement active connections', () => {
      peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
      const removed = peerManager.removePeer('socket1');
      assert.ok(removed);
      assert.strictEqual(removed.socketId, 'socket1');
      assert.strictEqual(peerManager.peers.size, 0);
      const stats = peerManager.getConnectionStats();
      assert.strictEqual(stats.totalConnections, 1); // Total does not decrement
      assert.strictEqual(stats.activeConnections, 0);
    });

    it('should return null when removing non-existent peer', () => {
      const removed = peerManager.removePeer('nonexistent');
      assert.strictEqual(removed, null);
    });

    it('should return all peers', () => {
      peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
      peerManager.addPeer('socket2', { clientIp: '192.168.1.2' });
      const peers = peerManager.getAllPeers();
      assert.strictEqual(peers.length, 2);
      assert.ok(peers.some(p => p.socketId === 'socket1'));
      assert.ok(peers.some(p => p.socketId === 'socket2'));
    });
  });

  describe('transport/producer/consumer associations', () => {
    beforeEach(() => {
      peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
    });

    it('should add transport to peer', () => {
      peerManager.addTransportToPeer('socket1', 'transport1');
      const peer = peerManager.getPeer('socket1');
      assert.ok(peer.transports.has('transport1'));
      assert.ok(peer.lastActivity >= peer.connectedAt);
    });

    it('should add producer to peer', () => {
      peerManager.addProducerToPeer('socket1', 'producer1');
      const peer = peerManager.getPeer('socket1');
      assert.ok(peer.producers.has('producer1'));
    });

    it('should add consumer to peer', () => {
      peerManager.addConsumerToPeer('socket1', 'consumer1');
      const peer = peerManager.getPeer('socket1');
      assert.ok(peer.consumers.has('consumer1'));
    });

    it('should remove transport from peer', () => {
      peerManager.addTransportToPeer('socket1', 'transport1');
      peerManager.removeTransportFromPeer('socket1', 'transport1');
      const peer = peerManager.getPeer('socket1');
      assert.ok(!peer.transports.has('transport1'));
    });

    it('should remove producer from peer', () => {
      peerManager.addProducerToPeer('socket1', 'producer1');
      peerManager.removeProducerFromPeer('socket1', 'producer1');
      const peer = peerManager.getPeer('socket1');
      assert.ok(!peer.producers.has('producer1'));
    });

    it('should remove consumer from peer', () => {
      peerManager.addConsumerToPeer('socket1', 'consumer1');
      peerManager.removeConsumerFromPeer('socket1', 'consumer1');
      const peer = peerManager.getPeer('socket1');
      assert.ok(!peer.consumers.has('consumer1'));
    });

    it('should handle adding associations to non-existent peer silently', () => {
      assert.doesNotThrow(() => {
        peerManager.addTransportToPeer('nonexistent', 'transport1');
        peerManager.addProducerToPeer('nonexistent', 'producer1');
        peerManager.addConsumerToPeer('nonexistent', 'consumer1');
      });
    });
  });

  describe('room membership', () => {
    beforeEach(() => {
      peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
    });

    it('should add room to peer', () => {
      peerManager.addRoomToPeer('socket1', 'room1');
      const peer = peerManager.getPeer('socket1');
      assert.ok(peer.rooms.has('room1'));
    });

    it('should add peer to room with currentRoom tracking', () => {
      const peer = peerManager.addPeerToRoom('socket1', 'room1', {});
      assert.ok(peer);
      assert.ok(peer.rooms.has('room1'));
      assert.strictEqual(peer.currentRoom, 'room1');
    });

    it('should remove room from peer', () => {
      peerManager.addRoomToPeer('socket1', 'room1');
      peerManager.removeRoomFromPeer('socket1', 'room1');
      const peer = peerManager.getPeer('socket1');
      assert.ok(!peer.rooms.has('room1'));
    });

    it('should remove peer from room and clear currentRoom', () => {
      peerManager.addPeerToRoom('socket1', 'room1', {});
      const peer = peerManager.removePeerFromRoom('socket1', 'room1');
      assert.ok(peer);
      assert.ok(!peer.rooms.has('room1'));
      assert.strictEqual(peer.currentRoom, null);
    });

    it('should not clear currentRoom if removing different room', () => {
      peerManager.addPeerToRoom('socket1', 'room1', {});
      peerManager.addRoomToPeer('socket1', 'room2');
      peerManager.removePeerFromRoom('socket1', 'room2');
      const peer = peerManager.getPeer('socket1');
      assert.strictEqual(peer.currentRoom, 'room1');
    });

    it('should get peers in room', () => {
      peerManager.addPeer('socket2', { clientIp: '192.168.1.2' });
      peerManager.addPeerToRoom('socket1', 'room1', {});
      peerManager.addPeerToRoom('socket2', 'room1', {});
      const peers = peerManager.getPeersInRoom('room1');
      assert.strictEqual(peers.length, 2);
      assert.ok(peers.some(p => p.socketId === 'socket1'));
      assert.ok(peers.some(p => p.socketId === 'socket2'));
    });

    it('should return empty array for room with no peers', () => {
      const peers = peerManager.getPeersInRoom('emptyRoom');
      assert.deepStrictEqual(peers, []);
    });
  });

  describe('socket connection tracking', () => {
    it('should add connection', () => {
      peerManager.addConnection('socket1', { remoteAddress: '192.168.1.1' });
      const conn = peerManager.getConnection('socket1');
      assert.ok(conn);
      assert.strictEqual(conn.remoteAddress, '192.168.1.1');
      assert.ok(conn.connectedAt);
    });

    it('should remove connection', () => {
      peerManager.addConnection('socket1', { remoteAddress: '192.168.1.1' });
      const removed = peerManager.removeConnection('socket1');
      assert.ok(removed);
      assert.strictEqual(removed.remoteAddress, '192.168.1.1');
      assert.strictEqual(peerManager.getConnection('socket1'), undefined);
    });

    it('should return null when removing non-existent connection', () => {
      const removed = peerManager.removeConnection('nonexistent');
      assert.strictEqual(removed, null);
    });
  });

  describe('stream mapping', () => {
    it('should add stream mapping', () => {
      peerManager.addStreamMapping('stream1', { producerId: 'producer1', kind: 'video' });
      const mapping = peerManager.getStreamMapping('stream1');
      assert.ok(mapping);
      assert.strictEqual(mapping.producerId, 'producer1');
      assert.strictEqual(mapping.kind, 'video');
    });

    it('should remove stream mapping', () => {
      peerManager.addStreamMapping('stream1', { producerId: 'producer1', kind: 'video' });
      const removed = peerManager.removeStreamMapping('stream1');
      assert.ok(removed);
      assert.strictEqual(removed.producerId, 'producer1');
      assert.strictEqual(peerManager.getStreamMapping('stream1'), undefined);
    });

    it('should return null when removing non-existent mapping', () => {
      const removed = peerManager.removeStreamMapping('nonexistent');
      assert.strictEqual(removed, null);
    });

    it('should get all stream mappings', () => {
      peerManager.addStreamMapping('stream1', { producerId: 'producer1', kind: 'video' });
      peerManager.addStreamMapping('stream2', { producerId: 'producer2', kind: 'audio' });
      const mappings = peerManager.getAllStreamMappings();
      assert.strictEqual(mappings.length, 2);
      assert.ok(mappings.some(([id]) => id === 'stream1'));
      assert.ok(mappings.some(([id]) => id === 'stream2'));
    });
  });

  describe('getConnectionStats', () => {
    it('should aggregate transports/producers/consumers across peers', () => {
      peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
      peerManager.addPeer('socket2', { clientIp: '192.168.1.2' });
      peerManager.addTransportToPeer('socket1', 'transport1');
      peerManager.addTransportToPeer('socket2', 'transport2');
      peerManager.addProducerToPeer('socket1', 'producer1');
      peerManager.addProducerToPeer('socket1', 'producer2');
      peerManager.addConsumerToPeer('socket2', 'consumer1');

      const stats = peerManager.getConnectionStats();
      assert.strictEqual(stats.activePeers, 2);
      assert.strictEqual(stats.totalTransports, 2);
      assert.strictEqual(stats.totalProducers, 2);
      assert.strictEqual(stats.totalConsumers, 1);
      assert.strictEqual(stats.totalConnections, 2);
      assert.strictEqual(stats.activeConnections, 2);
    });

    it('should return zero counts for empty manager', () => {
      const stats = peerManager.getConnectionStats();
      assert.strictEqual(stats.activePeers, 0);
      assert.strictEqual(stats.totalTransports, 0);
      assert.strictEqual(stats.totalProducers, 0);
      assert.strictEqual(stats.totalConsumers, 0);
    });
  });

  describe('getActivePeerCount', () => {
    it('should return active connection count', () => {
      peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
      peerManager.addPeer('socket2', { clientIp: '192.168.1.2' });
      assert.strictEqual(peerManager.getActivePeerCount(), 2);
      peerManager.removePeer('socket1');
      assert.strictEqual(peerManager.getActivePeerCount(), 1);
    });
  });

  describe('cleanupPeerResources', () => {
    it('should close all transports/producers/consumers for a peer', () => {
      const transports = new Map();
      const producers = new Map();
      const consumers = new Map();

      const mockTransport = { transport: { close: () => {} } };
      const mockProducer = { producer: { close: () => {} } };
      const mockConsumer = { consumer: { close: () => {} } };

      transports.set('transport1', mockTransport);
      producers.set('producer1', mockProducer);
      consumers.set('consumer1', mockConsumer);

      peerManager.addPeer('socket1', { clientIp: '192.168.1.1' });
      peerManager.addTransportToPeer('socket1', 'transport1');
      peerManager.addProducerToPeer('socket1', 'producer1');
      peerManager.addConsumerToPeer('socket1', 'consumer1');

      peerManager.cleanupPeerResources('socket1', transports, producers, consumers);

      assert.strictEqual(transports.size, 0);
      assert.strictEqual(producers.size, 0);
      assert.strictEqual(consumers.size, 0);
    });

    it('should handle cleanup for non-existent peer silently', () => {
      const transports = new Map();
      const producers = new Map();
      const consumers = new Map();
      assert.doesNotThrow(() => {
        peerManager.cleanupPeerResources('nonexistent', transports, producers, consumers);
      });
    });
  });
});
