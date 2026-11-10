const log = require('../log').child({ subsystem: 'room' });
/**
 * Room Manager - Handles room lifecycle and participant management
 * Integrated from sample_cluster architecture
 */

const EventEmitter = require('events');

class RoomManager extends EventEmitter {
  constructor() {
    super();
    this.rooms = new Map();
    // participantId -> Set<roomId>. A participant id is only unique within a
    // room (two channels can each have a `host`), so membership is keyed by
    // room AND participant: each room's own `participants` map is the roster,
    // and this index only answers "which rooms is this id in" for callers
    // that do not name the room.
    this.participantRooms = new Map();
    this.roomRouters = new Map(); // roomId -> routerId mapping
  }

  /**
   * Create a new room with MediaSoup router
   */
  async createRoom(roomOptions = {}) {
    const roomId = roomOptions.roomId || this.generateRoomId();
    
    const room = {
      id: roomId,
      routerId: null, // Will be set when router is created
      participants: new Map(),
      producers: new Map(), // participantId -> Set of producer IDs
      consumers: new Map(), // participantId -> Set of consumer IDs
      transports: new Map(), // transportId -> transport info
      metadata: roomOptions.metadata || {},
      createdAt: new Date(),
      settings: {
        maxParticipants: roomOptions.maxParticipants || 100,
        allowProducers: roomOptions.allowProducers !== false,
        allowConsumers: roomOptions.allowConsumers !== false,
        ...roomOptions.settings
      }
    };

    this.rooms.set(roomId, room);
    log.info({ roomId, triggeredBy: roomOptions.participantId || null }, 'room created');

    this.emit('roomCreated', { roomId, room });
    return room;
  }

  /**
   * Get room by ID
   */
  getRoom(roomId) {
    return this.rooms.get(roomId);
  }

  /**
   * Get all rooms
   */
  getAllRooms() {
    const rooms = {};
    for (const [roomId, room] of this.rooms.entries()) {
      rooms[roomId] = {
        id: room.id,
        routerId: room.routerId,
        participants: Object.fromEntries(room.participants),
        producers: Object.fromEntries(room.producers),
        consumers: Object.fromEntries(room.consumers),
        transports: Object.fromEntries(room.transports),
        metadata: room.metadata,
        createdAt: room.createdAt,
        settings: room.settings
      };
    }
    return rooms;
  }
  
  /**
   * Get participant from a room
   */
  getParticipant(roomId, participantId) {
    const room = this.getRoom(roomId);
    if (!room) return null;
    return room.participants.get(participantId);
  }

  /**
   * Join a participant to a room
   */
  async joinRoom(roomId, participantId, participantInfo = {}) {
    const room = this.getRoom(roomId);
    if (!room) {
      throw new Error(`Room ${roomId} not found`);
    }

    // Bug 5 (H6) — last-participant close race. If leaveRoom has begun the
    // close sequence (participants emptied + _closing flag set + about to
    // run closeRoom + rooms.delete), a concurrent joinRoom previously could
    // land a participant in the dying room, leaving an orphan
    // participantRooms entry that pointed at a roomId rooms.get(roomId)
    // no longer returned. Subsequent leaveRoom for that participant would
    // silently return null and skip all producer/consumer cleanup.
    if (room._closing) {
      throw new Error(`Room ${roomId} is closing — retry join after close completes`);
    }

    if (room.participants.size >= room.settings.maxParticipants) {
      throw new Error(`Room ${roomId} is full`);
    }

    if (room.participants.has(participantId)) {
      throw new Error(`Participant ${participantId} already in room ${roomId}`);
    }

    const participant = {
      id: participantId,
      roomId,
      joinedAt: new Date(),
      transports: new Map(), // Changed from Set to Map
      producers: new Map(),  // Changed from Set to Map
      consumers: new Map(),  // Changed from Set to Map
      metadata: participantInfo.metadata || {},
      ...participantInfo
    };

    room.participants.set(participantId, participant);
    this._indexAdd(participantId, roomId);
    room.producers.set(participantId, new Map()); // Changed from Set to Map
    room.consumers.set(participantId, new Map()); // Changed from Set to Map

    log.info({ roomId, participantId, participantCount: room.participants.size }, 'participant joined');
    this.emit('participantJoined', { roomId, participantId, participant });

    return participant;
  }

  _indexAdd(participantId, roomId) {
    let set = this.participantRooms.get(participantId);
    if (!set) {
      set = new Set();
      this.participantRooms.set(participantId, set);
    }
    set.add(roomId);
  }

  _indexRemove(participantId, roomId) {
    const set = this.participantRooms.get(participantId);
    if (!set) return;
    set.delete(roomId);
    if (set.size === 0) this.participantRooms.delete(participantId);
  }

  /**
   * Resolve which room a participant call refers to. With `roomId` the
   * answer is that room (if the participant is in it). Without it, the
   * answer is the participant's only room; when the same id is live in
   * several rooms there is no safe guess, so this returns null rather than
   * acting on another channel's participant.
   */
  _resolveRoomId(participantId, roomId) {
    const set = this.participantRooms.get(participantId);
    if (roomId !== undefined && roomId !== null) {
      return set && set.has(roomId) ? roomId : null;
    }
    if (!set || set.size === 0) return null;
    if (set.size > 1) {
      log.warn({ participantId, rooms: [...set] }, 'participant id is in several rooms and no room was named; ignoring');
      return null;
    }
    return set.values().next().value;
  }

  /**
   * Leave a participant from a room. Pass `roomId`: participant ids are only
   * unique within a room. Omitting it is accepted for older callers and
   * resolves only when the id is in exactly one room.
   */
  async leaveRoom(participantId, roomId) {
    roomId = this._resolveRoomId(participantId, roomId);
    if (!roomId) {
      return null;
    }

    const room = this.getRoom(roomId);
    if (!room) {
      return null;
    }

    const participant = room.participants.get(participantId);
    if (!participant) {
      return null;
    }

    // Clean up participant data
    room.participants.delete(participantId);
    room.producers.delete(participantId);
    room.consumers.delete(participantId);
    this._indexRemove(participantId, roomId);

    log.info({ roomId, participantId, remainingCount: room.participants.size }, 'participant left');
    this.emit('participantLeft', { roomId, participantId, participant });

    // Auto-close empty rooms. Set _closing BEFORE awaiting closeRoom so a
    // concurrent joinRoom on the same tick rejects rather than landing in
    // the dying room — closes the H6 race documented in
    // .agent/AUDIT-STATE-MACHINES-2026-06-13.md Bug 5.
    if (room.participants.size === 0) {
      room._closing = true;
      await this.closeRoom(roomId);
    }

    return participant;
  }

  /**
   * Close a room and clean up resources
   */
  async closeRoom(roomId, reason) {
    const room = this.getRoom(roomId);
    if (!room) {
      return false;
    }

    const closeReason = reason || (room.participants.size === 0 ? 'empty' : 'explicit-close');

    // Remove all participants
    for (const participantId of room.participants.keys()) {
      this._indexRemove(participantId, roomId);
    }

    this.rooms.delete(roomId);
    this.roomRouters.delete(roomId);

    log.info({ roomId, reason: closeReason }, 'room destroyed');
    this.emit('roomClosed', { roomId, room });

    return true;
  }

  /**
   * Add transport to room
   */
  addTransport(roomId, participantId, transportId, transportInfo) {
    const room = this.getRoom(roomId);
    if (!room) {
      throw new Error(`Room ${roomId} not found`);
    }

    const participant = room.participants.get(participantId);
    if (!participant) {
      throw new Error(`Participant ${participantId} not found in room ${roomId}`);
    }

    room.transports.set(transportId, {
      id: transportId,
      participantId,
      roomId,
      type: transportInfo.type, // 'producer' or 'consumer'
      createdAt: new Date(),
      ...transportInfo
    });

    // participant.transports is a Map (see joinRoom), not a Set — must use .set().
    // Legacy .add() call here threw `participant.transports.add is not a function`
    // on every invocation, silently caught by callers that ignored the error and
    // leaving room.transports populated but participant.transports empty (so
    // leaveRoom could never reverse-walk to clean up).
    participant.transports.set(transportId, {
      id: transportId,
      type: transportInfo.type,
      addedAt: new Date()
    });
    log.debug({ roomId, participantId, transportId, type: transportInfo.type }, 'transport added to room');
  }

  /**
   * Remove transport from room
   */
  removeTransport(roomId, transportId) {
    const room = this.getRoom(roomId);
    if (!room) {
      return false;
    }

    const transport = room.transports.get(transportId);
    if (!transport) {
      return false;
    }

    const participant = room.participants.get(transport.participantId);
    if (participant) {
      participant.transports.delete(transportId);
    }

    room.transports.delete(transportId);
    log.debug({ roomId, transportId }, 'transport removed from room');
    return true;
  }

  /**
   * Add producer to room
   */
  addProducer(roomId, participantId, producerId, producerInfo) {
    const room = this.getRoom(roomId);
    if (!room) {
      throw new Error(`Room ${roomId} not found`);
    }

    const participant = room.participants.get(participantId);
    if (!participant) {
      throw new Error(`Participant ${participantId} not found in room ${roomId}`);
    }

    const participantProducers = room.producers.get(participantId);
    // room.producers.get(participantId) is a Map (joinRoom L114) — not a Set.
    // Same fix as addTransport: legacy .add() always threw. Switch to .set()
    // with the producerInfo so downstream code (getRoomProducers, getStreams)
    // can read .kind off the value.
    const producerEntry = { id: producerId, ...(producerInfo || {}) };
    participantProducers.set(producerId, producerEntry);
    participant.producers.set(producerId, producerEntry);

    log.info({ roomId, participantId, producerId, kind: producerInfo && producerInfo.kind }, 'producer registered to participant');
    this.emit('producerAdded', { roomId, participantId, producerId, ...producerInfo });
  }

  /**
   * Remove producer from room
   */
  removeProducer(roomId, participantId, producerId) {
    const room = this.getRoom(roomId);
    if (!room) {
      return false;
    }

    const participant = room.participants.get(participantId);
    if (!participant) {
      return false;
    }

    const participantProducers = room.producers.get(participantId);
    participantProducers.delete(producerId);
    participant.producers.delete(producerId);

    log.info({ roomId, participantId, producerId }, 'producer removed from participant');
    this.emit('producerRemoved', { roomId, participantId, producerId });
    return true;
  }

  /**
   * Add consumer to room
   */
  addConsumer(roomId, participantId, consumerId, consumerInfo) {
    const room = this.getRoom(roomId);
    if (!room) {
      throw new Error(`Room ${roomId} not found`);
    }

    const participant = room.participants.get(participantId);
    if (!participant) {
      throw new Error(`Participant ${participantId} not found in room ${roomId}`);
    }

    const participantConsumers = room.consumers.get(participantId);
    // Same fix as addProducer: the inner container is a Map, not a Set.
    const consumerEntry = { id: consumerId, ...(consumerInfo || {}) };
    participantConsumers.set(consumerId, consumerEntry);
    participant.consumers.set(consumerId, consumerEntry);

    log.debug({ roomId, participantId, consumerId }, 'consumer registered to participant');
    this.emit('consumerAdded', { roomId, participantId, consumerId, ...consumerInfo });
  }

  /**
   * Remove consumer from room
   */
  removeConsumer(roomId, participantId, consumerId) {
    const room = this.getRoom(roomId);
    if (!room) {
      return false;
    }

    const participant = room.participants.get(participantId);
    if (!participant) {
      return false;
    }

    const participantConsumers = room.consumers.get(participantId);
    participantConsumers.delete(consumerId);
    participant.consumers.delete(consumerId);

    log.debug({ roomId, participantId, consumerId }, 'consumer removed from participant');
    this.emit('consumerRemoved', { roomId, participantId, consumerId });
    return true;
  }

  /**
   * Get room for participant. Same resolution as leaveRoom: pass `roomId`
   * to check membership of a specific room; without it, null when the id is
   * in more than one room.
   */
  getRoomForParticipant(participantId, roomId) {
    const resolved = this._resolveRoomId(participantId, roomId);
    return resolved ? (this.getRoom(resolved) || null) : null;
  }

  /**
   * Get all producers in a room (for consumers to subscribe to)
   */
  getRoomProducers(roomId, excludeParticipantId = null) {
    const room = this.getRoom(roomId);
    if (!room) {
      return [];
    }

    const producers = [];
    for (const [participantId, participant] of room.participants.entries()) {
      if (participantId === excludeParticipantId) continue;
      
      if (participant.producers && participant.producers.size > 0) {
        for (const [producerId, producerInfo] of participant.producers.entries()) {
          producers.push({
            id: producerId,
            participantId,
            kind: producerInfo.kind,
            // F4: producer records carry the JWT display name so
            // late-joiner replay labels tiles like live emits do.
            ...(producerInfo.displayName ? { displayName: producerInfo.displayName } : {}),
            // Same reasoning for the app userId: replay must carry the
            // identity mapping or a late joiner can never evict a tile by
            // application user id.
            ...(producerInfo.userId ? { userId: producerInfo.userId } : {}),
            // The publisher token's attributes (IVS participant attributes),
            // for snapshot / replay consumers.
            ...(producerInfo.attributes ? { attributes: producerInfo.attributes } : {}),
            participantMetadata: participant.metadata || {}
          });
        }
      }
    }

    return producers;
  }

  /**
   * Set router for a room
   */
  async setRoomRouter(roomId, routerId) {
    const room = this.getRoom(roomId);
    if (!room) {
      throw new Error(`Room ${roomId} not found`);
    }
    
    room.routerId = routerId;
    this.roomRouters.set(roomId, routerId);
    return true;
  }

  /**
   * Get router ID for a room
   */
  getRoomRouterId(roomId) {
    const room = this.getRoom(roomId);
    if (!room) {
      return null;
    }
    return room.routerId;
  }
  
  /**
   * Add transport to participant
   */
  async addTransportToParticipant(roomId, participantId, transportId, transportType) {
    const room = this.getRoom(roomId);
    if (!room) {
      throw new Error(`Room ${roomId} not found`);
    }
    
    const participant = room.participants.get(participantId);
    if (!participant) {
      throw new Error(`Participant ${participantId} not found in room ${roomId}`);
    }
    
    // Initialize participant's transports if needed
    if (!participant.transports) {
      participant.transports = new Map();
    }
    
    // Add transport
    participant.transports.set(transportId, {
      id: transportId,
      type: transportType,
      timestamp: new Date()
    });
    
    return true;
  }
  
  /**
   * Add producer to participant
   */
  async addProducerToParticipant(roomId, participantId, producerId, metadata = {}) {
    log.debug({ roomId, participantId, producerId, kind: metadata.kind }, 'adding producer to participant');
    
    const room = this.getRoom(roomId);
    if (!room) {
      throw new Error(`Room ${roomId} not found`);
    }
    
    const participant = room.participants.get(participantId);
    if (!participant) {
      throw new Error(`Participant ${participantId} not found in room ${roomId}`);
    }
    
    // Initialize room's producers map for this participant if needed
    if (!room.producers.has(participantId)) {
      room.producers.set(participantId, new Map()); // Changed from Set to Map
    }
    
    // Add producer to room
    room.producers.get(participantId).set(producerId, { // Changed from add to set
      id: producerId,
      ...metadata,
      timestamp: new Date()
    });
    
    // Initialize participant's producers if needed
    if (!participant.producers) {
      participant.producers = new Map();
    }
    
    // Add producer to participant
    participant.producers.set(producerId, {
      id: producerId,
      ...metadata,
      timestamp: new Date()
    });
    
    log.info({ roomId, participantId, producerId, kind: metadata.kind, producerCount: participant.producers.size }, 'producer registered to participant');

    // Emit the same event shape addProducer() does (line 268). This is the
    // path the WHIP handler uses; without the emit, listeners like
    // RecordingManager._wireProducerLifecycle never see a mid-call join
    // and the recording stays single-leg even when multiple participants
    // publish.
    this.emit('producerAdded', { roomId, participantId, producerId, ...metadata });

    return true;
  }
  
  /**
   * Add consumer to participant
   */
  async addConsumerToParticipant(roomId, participantId, consumerId, metadata = {}) {
    const room = this.getRoom(roomId);
    if (!room) {
      throw new Error(`Room ${roomId} not found`);
    }
    
    const participant = room.participants.get(participantId);
    if (!participant) {
      throw new Error(`Participant ${participantId} not found in room ${roomId}`);
    }
    
    // Initialize room's consumers map for this participant if needed
    if (!room.consumers.has(participantId)) {
      room.consumers.set(participantId, new Map()); // Changed from Set to Map
    }
    
    // Add consumer to room
    room.consumers.get(participantId).set(consumerId, { // Changed from add to set
      id: consumerId,
      ...metadata,
      timestamp: new Date()
    });
    
    // Initialize participant's consumers if needed
    if (!participant.consumers) {
      participant.consumers = new Map();
    }
    
    // Add consumer to participant
    participant.consumers.set(consumerId, {
      id: consumerId,
      ...metadata,
      timestamp: new Date()
    });
    
    return true;
  }
  
  /**
   * Generate a random room ID
   */
  generateRoomId() {
    return `room_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
  }

  /**
   * Get room statistics
   */
  getRoomStats(roomId) {
    const room = this.getRoom(roomId);
    if (!room) {
      return null;
    }

    return {
      id: room.id,
      participantCount: room.participants.size,
      transportCount: room.transports.size,
      producerCount: Array.from(room.producers.values()).reduce((sum, set) => sum + set.size, 0),
      consumerCount: Array.from(room.consumers.values()).reduce((sum, set) => sum + set.size, 0),
      createdAt: room.createdAt,
      uptime: Date.now() - room.createdAt.getTime(),
      metadata: room.metadata
    };
  }

  /**
   * Get global statistics
   */
  getGlobalStats() {
    const roomStats = Array.from(this.rooms.values()).map(room => this.getRoomStats(room.id));
    
    return {
      totalRooms: this.rooms.size,
      totalParticipants: Array.from(this.rooms.values()).reduce((sum, room) => sum + room.participants.size, 0),
      totalTransports: Array.from(this.rooms.values()).reduce((sum, room) => sum + room.transports.size, 0),
      totalProducers: Array.from(this.rooms.values()).reduce((sum, room) => 
        sum + Array.from(room.producers.values()).reduce((pSum, set) => pSum + set.size, 0), 0),
      totalConsumers: Array.from(this.rooms.values()).reduce((sum, room) => 
        sum + Array.from(room.consumers.values()).reduce((cSum, set) => cSum + set.size, 0), 0),
      roomStats
    };
  }

  /**
   * Get all streams (producers) across all rooms
   * Returns a Map-like object that can be iterated with .values()
   */
  getStreams() {
    const streams = new Map();
    
    this.rooms.forEach(room => {
      room.producers.forEach((producerMap, participantId) => {
        const participant = room.participants.get(participantId);
        if (participant && producerMap.size > 0) {
          const streamId = `${room.id}-${participantId}`;
          // producerMap is Map<producerId, { id, kind, ... }>. Previous code
          // did Array.from(producerMap).filter(p => p.kind === 'audio') which
          // yields [key, value] tuples — so p.kind was always undefined and
          // every stream got hasAudio=false / hasVideo=false.
          const producerValues = Array.from(producerMap.values());
          const audioProducers = producerValues.filter(p => p && p.kind === 'audio');
          const videoProducers = producerValues.filter(p => p && p.kind === 'video');

          streams.set(streamId, {
            id: streamId,
            name: participant.metadata?.displayName || participantId,
            roomId: room.id,
            participantId,
            hasAudio: audioProducers.length > 0,
            hasVideo: videoProducers.length > 0,
            audioProducerId: audioProducers[0]?.id,
            videoProducerId: videoProducers[0]?.id,
            active: true,
            createdAt: participant.joinedAt,
            producers: new Map([
              ...(audioProducers.length > 0 ? [['audio', audioProducers[0]]] : []),
              ...(videoProducers.length > 0 ? [['video', videoProducers[0]]] : [])
            ])
          });
        }
      });
    });
    
    return streams;
  }

  /**
   * Get all streams across all rooms
   */
  getAllStreams() {
    const streams = new Map();
    
    this.rooms.forEach((room, roomId) => {
      room.producers.forEach((producerMap, participantId) => {
        // producerMap is Map<producerId, producerInfo>. Map.prototype.forEach
        // passes (value, key) — old code captured value as `producerId` and
        // then called .includes('audio') on the object, which throws. Use
        // producerInfo.kind when present and fall back to the id string only
        // as a last resort.
        producerMap.forEach((producerInfo, producerId) => {
          const streamId = `${roomId}-${participantId}`;
          if (!streams.has(streamId)) {
            streams.set(streamId, {
              id: streamId,
              name: `${room.metadata.name || roomId} - ${participantId}`,
              roomId: roomId,
              participantId: participantId,
              producers: new Map(),
              active: true,
              createdAt: new Date()
            });
          }

          const stream = streams.get(streamId);
          const kind = (producerInfo && producerInfo.kind)
            || (typeof producerId === 'string' && producerId.includes('audio') ? 'audio' : 'video');
          stream.producers.set(kind, { id: producerId, ...(producerInfo || {}) });
        });
      });
    });
    
    return streams;
  }
}

module.exports = RoomManager;
