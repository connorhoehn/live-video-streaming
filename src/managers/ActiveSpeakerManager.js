'use strict';

/**
 * Server-side active-speaker detection and audio levels for stage rooms.
 *
 * One mediasoup AudioLevelObserver + ActiveSpeakerObserver pair per ROOM
 * (channel arn), created on the room's router when the room gets its first
 * observable audio producer and closed when its last one goes. Routers are
 * per WORKER and shared by every room placed on that worker (WorkerPool), so
 * the pair cannot be per-router: an observer only reports producers added to
 * it, which is what keeps two rooms on one router apart.
 *
 * Only producers created on THIS pod through TransportManager.createProducer
 * are observed. A remote publisher reaches this pod as a piped producer and
 * is observed on its origin pod instead; the frames travel cluster-wide on
 * streamEventsHub. Observing piped copies as well would make every pod that
 * holds a copy emit its own frames for the same room.
 *
 * Frames (delivered through the sink, normally streamEventsHub.emit):
 *
 *   'active-speaker.changed'  { participantId, producerId[, userId] }
 *       Sent only when the reported dominant speaker changes. Both ids are
 *       null when nobody is dominant (dominant producer closed or muted).
 *
 *   'audio.level'             { levels: [{ participantId, producerId,
 *                                          volume, level }] }
 *       At most once per observer interval (default 500 ms), loudest first,
 *       capped at maxEntries, only producers above the threshold. `volume`
 *       is mediasoup's averaged dBov (-127..0); `level` is the same as a
 *       linear 0..1 amplitude (10^(dBov/20)) — the scale browsers use for
 *       RTCInboundRtpStreamStats.audioLevel. An empty `levels` array is the
 *       "nobody speaking" transition and is sent once per transition.
 *
 * Not reported as speaking: paused producers (server mute and the
 * producer-state PATCH both pause the producer; mediasoup's observers skip
 * paused producers and this class filters them again), and screen-share
 * audio (`<pid>:screen` publishers are never added — a shared video playing
 * sound must not make its sharer the featured speaker or light up their
 * speaking ring).
 */

const EventEmitter = require('events');
const log = require('../log').child({ subsystem: 'active-speaker' });

const FRAME_ACTIVE_SPEAKER = 'active-speaker.changed';
const FRAME_AUDIO_LEVEL = 'audio.level';

function _int(env, name, fallback, min, max) {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Read the feature's settings from the environment.
 *
 * mediasoup's own defaults are AudioLevelObserver { maxEntries: 1,
 * threshold: -80, interval: 1000 } and ActiveSpeakerObserver
 * { interval: 300 }. LVS keeps the active-speaker interval, and changes the
 * level observer: 10 entries (a speaking ring per participant, not just the
 * loudest one), -60 dBov (at -80 any open mic with room noise counts as
 * speaking) and 500 ms (2 frames/s — smooth enough for an indicator, and the
 * floor of 350 ms keeps it under 3 frames/s per room whatever is set).
 *
 * @param {Record<string, string|undefined>} [env]
 */
function readActiveSpeakerConfig(env = process.env) {
  const flag = String(env.LVS_ACTIVE_SPEAKER_ENABLED || '').trim().toLowerCase();
  return {
    enabled: !(flag === 'false' || flag === '0' || flag === 'off' || flag === 'no'),
    audioLevelIntervalMs: _int(env, 'LVS_AUDIO_LEVEL_INTERVAL_MS', 500, 350, 10000),
    audioLevelThresholdDbov: _int(env, 'LVS_AUDIO_LEVEL_THRESHOLD_DBOV', -60, -127, 0),
    audioLevelMaxEntries: _int(env, 'LVS_AUDIO_LEVEL_MAX_ENTRIES', 10, 1, 50),
    activeSpeakerIntervalMs: _int(env, 'LVS_ACTIVE_SPEAKER_INTERVAL_MS', 300, 100, 10000),
  };
}

function isScreenParticipant(participantId) {
  return typeof participantId === 'string' && participantId.endsWith(':screen');
}

function isMuted(producer) {
  if (!producer) return true;
  if (producer.paused) return true;
  const state = producer.appData && producer.appData.state;
  return Boolean(state && state.muted === true);
}

/** dBov (-127..0) → linear amplitude 0..1, 3 decimals. */
function dbovToLevel(volume) {
  const n = Number(volume);
  const v = Number.isFinite(n) ? Math.max(-127, Math.min(0, n)) : -127;
  return Math.round(Math.pow(10, v / 20) * 1000) / 1000;
}

class ActiveSpeakerManager extends EventEmitter {
  /**
   * @param {object} [opts]
   * @param {ReturnType<typeof readActiveSpeakerConfig>} [opts.config]
   * @param {(arn: string, type: string, data: object) => void} [opts.sink]
   */
  constructor({ config, sink } = {}) {
    super();
    this.config = { ...readActiveSpeakerConfig(), ...(config || {}) };
    this._sink = typeof sink === 'function' ? sink : null;
    // roomId -> room state (see _createRoom)
    this._rooms = new Map();
  }

  /**
   * Where frames go. Nothing is observed until a sink is set — without a
   * consumer the observers would only cost worker CPU.
   */
  setSink(sink) {
    this._sink = typeof sink === 'function' ? sink : null;
  }

  get active() {
    return Boolean(this.config.enabled && this._sink);
  }

  /** Number of rooms with live observers (tests / diagnostics). */
  roomCount() {
    return this._rooms.size;
  }

  /**
   * The dominant speaker this pod last reported for the room, or null.
   * Used to brief a stage socket that subscribes mid-call.
   */
  getDominantSpeaker(roomId) {
    const room = this._rooms.get(roomId);
    if (!room || !room.reportedDominantId) return null;
    const entry = room.producers.get(room.reportedDominantId);
    return entry ? this._speakerPayload(room.reportedDominantId, entry) : null;
  }

  /**
   * Start observing a local audio producer. Never throws: a failure only
   * means this producer is not reported.
   *
   * @param {object} args
   * @param {string} args.roomId          channel arn
   * @param {object} args.router          the mediasoup Router the producer lives on
   * @param {object} args.producer        mediasoup Producer
   * @param {string} [args.participantId] wire participant id (the WHIP identity)
   * @param {string} [args.userId]        application user id, when the token had one
   * @returns {Promise<boolean>} true when the producer is now observed
   */
  async addProducer({ roomId, router, producer, participantId, userId } = {}) {
    if (!this.active) return false;
    if (!roomId || !router || !producer || producer.kind !== 'audio') return false;
    if (isScreenParticipant(participantId)) return false;
    if (producer.closed || router.closed) return false;

    let room = this._rooms.get(roomId);
    if (room && (room.router !== router || room.router.closed)) {
      // The room moved to another router (its worker died and the room was
      // placed afresh). The old pair belongs to a router that is gone.
      this._dropRoom(room, 'router-changed');
      room = null;
    }
    if (!room) room = this._createRoom(roomId, router);

    try {
      await room.ready;
    } catch (err) {
      return false;
    }
    if (this._rooms.get(roomId) !== room || producer.closed) {
      this._maybeCloseEmptyRoom(room);
      return false;
    }

    const entry = { producer, participantId: participantId || null, userId: userId || null };
    room.producers.set(producer.id, entry);
    const onClose = () => this._onProducerClosed(room, producer.id);
    const onPauseChange = () => this._recomputeDominant(room);
    producer.observer.once('close', onClose);
    producer.observer.on('pause', onPauseChange);
    producer.observer.on('resume', onPauseChange);
    entry.detach = () => {
      producer.observer.removeListener('close', onClose);
      producer.observer.removeListener('pause', onPauseChange);
      producer.observer.removeListener('resume', onPauseChange);
    };

    try {
      await room.levelObserver.addProducer({ producerId: producer.id });
      await room.speakerObserver.addProducer({ producerId: producer.id });
    } catch (err) {
      // Producer closed (or the router died) between the checks above and
      // the worker request. The close handler cleans up the bookkeeping.
      if (!producer.closed && this._rooms.get(roomId) === room) {
        log.warn({ arn: roomId, producerId: producer.id, err: err && err.message },
          'could not add producer to audio observers');
        entry.detach();
        room.producers.delete(producer.id);
        this._maybeCloseEmptyRoom(room);
      }
      return false;
    }
    log.debug({ arn: roomId, producerId: producer.id, participantId }, 'audio producer observed');
    return true;
  }

  /** Close every room's observers (shutdown). */
  closeAll() {
    for (const room of [...this._rooms.values()]) this._dropRoom(room, 'shutdown');
  }

  // ── internals ──────────────────────────────────────────────────────

  _createRoom(roomId, router) {
    const room = {
      roomId,
      router,
      levelObserver: null,
      speakerObserver: null,
      producers: new Map(), // producerId -> { producer, participantId, userId, detach }
      // What mediasoup last named dominant, and what we last told clients
      // (null while mediasoup's pick is muted).
      observedDominantId: null,
      reportedDominantId: null,
      lastLevelsSig: '',
      closed: false,
      ready: null,
    };
    this._rooms.set(roomId, room);
    room.ready = (async () => {
      const { audioLevelIntervalMs, audioLevelThresholdDbov, audioLevelMaxEntries,
        activeSpeakerIntervalMs } = this.config;
      try {
        room.levelObserver = await router.createAudioLevelObserver({
          maxEntries: audioLevelMaxEntries,
          threshold: audioLevelThresholdDbov,
          interval: audioLevelIntervalMs,
          appData: { roomId, purpose: 'audio-level' },
        });
        room.speakerObserver = await router.createActiveSpeakerObserver({
          interval: activeSpeakerIntervalMs,
          appData: { roomId, purpose: 'active-speaker' },
        });
      } catch (err) {
        log.warn({ arn: roomId, err: err && err.message }, 'could not create audio observers');
        this._dropRoom(room, 'create-failed');
        this._closeObservers(room);
        throw err;
      }
      if (room.closed) {
        // Dropped while the worker was creating the pair.
        this._closeObservers(room);
        throw new Error('room dropped');
      }
      room.levelObserver.on('volumes', (volumes) => this._onVolumes(room, volumes));
      room.levelObserver.on('silence', () => this._emitLevels(room, []));
      room.speakerObserver.on('dominantspeaker', ({ producer }) => {
        room.observedDominantId = producer ? producer.id : null;
        this._recomputeDominant(room);
      });
      const onRouterClose = () => this._dropRoom(room, 'router-closed');
      room.levelObserver.on('routerclose', onRouterClose);
      room.speakerObserver.on('routerclose', onRouterClose);
      log.debug({ arn: roomId, routerId: router.id }, 'audio observers created');
    })();
    // A failed create is reported to each awaiting addProducer; keep the
    // promise itself from surfacing as unhandled.
    room.ready.catch(() => {});
    return room;
  }

  _onVolumes(room, volumes) {
    if (room.closed) return;
    const levels = [];
    for (const { producer, volume } of volumes || []) {
      if (!producer) continue;
      const entry = room.producers.get(producer.id);
      if (!entry || isMuted(entry.producer)) continue;
      levels.push({
        participantId: entry.participantId,
        producerId: producer.id,
        volume: Math.round(volume),
        level: dbovToLevel(volume),
      });
      if (levels.length >= this.config.audioLevelMaxEntries) break;
    }
    this._emitLevels(room, levels);
  }

  _emitLevels(room, levels) {
    if (room.closed) return;
    // Identical consecutive frames (most often repeated silence) carry no
    // news; skip them.
    const sig = levels.map((l) => `${l.producerId}:${l.volume}`).join(',');
    if (sig === room.lastLevelsSig) return;
    // Nothing reported yet and nothing to report: no transition.
    if (sig === '' && room.lastLevelsSig === '') return;
    room.lastLevelsSig = sig;
    this._send(room.roomId, FRAME_AUDIO_LEVEL, { levels });
  }

  _recomputeDominant(room) {
    if (room.closed) return;
    const id = room.observedDominantId;
    const entry = id ? room.producers.get(id) : null;
    const next = entry && !isMuted(entry.producer) ? id : null;
    if (next === room.reportedDominantId) return;
    room.reportedDominantId = next;
    this._send(room.roomId, FRAME_ACTIVE_SPEAKER,
      next ? this._speakerPayload(next, entry) : { participantId: null, producerId: null });
  }

  _speakerPayload(producerId, entry) {
    return {
      participantId: entry.participantId,
      producerId,
      ...(entry.userId ? { userId: entry.userId } : {}),
    };
  }

  _onProducerClosed(room, producerId) {
    const entry = room.producers.get(producerId);
    if (!entry) return;
    entry.detach();
    room.producers.delete(producerId);
    if (room.closed) return;
    if (room.observedDominantId === producerId) room.observedDominantId = null;
    this._recomputeDominant(room);
    this._maybeCloseEmptyRoom(room);
  }

  _maybeCloseEmptyRoom(room) {
    if (room.closed || room.producers.size > 0) return;
    // Still being created for a producer that is awaiting it.
    if (!room.levelObserver || !room.speakerObserver) return;
    this._dropRoom(room, 'empty');
  }

  _dropRoom(room, reason) {
    if (room.closed) return;
    room.closed = true;
    if (this._rooms.get(room.roomId) === room) this._rooms.delete(room.roomId);
    // Final transitions, so no client is left showing a speaker for a room
    // this pod no longer observes.
    if (room.lastLevelsSig !== '') {
      room.lastLevelsSig = '';
      this._send(room.roomId, FRAME_AUDIO_LEVEL, { levels: [] });
    }
    if (room.reportedDominantId) {
      room.reportedDominantId = null;
      this._send(room.roomId, FRAME_ACTIVE_SPEAKER, { participantId: null, producerId: null });
    }
    for (const entry of room.producers.values()) entry.detach();
    room.producers.clear();
    this._closeObservers(room);
    log.debug({ arn: room.roomId, reason }, 'audio observers closed');
  }

  _closeObservers(room) {
    for (const o of [room.levelObserver, room.speakerObserver]) {
      if (o && !o.closed) {
        try { o.close(); } catch (_) { /* router already gone */ }
      }
    }
  }

  _send(roomId, type, data) {
    if (!this._sink) return;
    try {
      this._sink(roomId, type, data);
    } catch (err) {
      log.warn({ arn: roomId, type, err: err && err.message }, 'active-speaker frame delivery failed');
    }
  }
}

module.exports = {
  ActiveSpeakerManager,
  readActiveSpeakerConfig,
  dbovToLevel,
  FRAME_ACTIVE_SPEAKER,
  FRAME_AUDIO_LEVEL,
};
