'use strict';

// Per-room audio level observer (hub#1180).
// Creates a mediasoup AudioLevelObserver on a router, adds all audio producers
// for the room, and emits `active_speaker { participantId }` chat events at
// 250ms intervals when a dominant speaker is detected.

const log = require('../log').child({ subsystem: 'audio-level-observer' });

const THRESHOLD_DB = parseInt(process.env.AUDIO_LEVEL_THRESHOLD, 10) || -70;
const INTERVAL_MS = parseInt(process.env.AUDIO_LEVEL_INTERVAL_MS, 10) || 250;
const SILENCE_TIMEOUT_MS = parseInt(process.env.AUDIO_LEVEL_SILENCE_MS, 10) || 1500;

// roomId -> { observer, timer, lastSpeakerId }
const observers = new Map();

async function ensureObserver({ router, roomId, roomManager, transportManager, chatHub }) {
  if (observers.has(roomId)) return observers.get(roomId).observer;

  if (!router || typeof router.createAudioLevelObserver !== 'function') return null;

  try {
    const observer = await router.createAudioLevelObserver({
      maxEntries: 1,
      threshold: THRESHOLD_DB,
      interval: INTERVAL_MS,
    });

    let lastSpeakerId = null;
    let silenceTimer = null;

    observer.on('volumes', (volumes) => {
      if (!volumes || volumes.length === 0) return;
      const { producer } = volumes[0];
      // Resolve participantId from roomManager
      const participantId = resolveParticipant(roomManager, roomId, producer.id) || producer.id;
      if (participantId !== lastSpeakerId) {
        lastSpeakerId = participantId;
        if (chatHub) {
          chatHub.sendSystemMessage(roomId, { type: 'active_speaker', participantId }).catch(() => {});
        }
      }
      // Reset silence timer
      if (silenceTimer) clearTimeout(silenceTimer);
      silenceTimer = setTimeout(() => {
        lastSpeakerId = null;
        if (chatHub) {
          chatHub.sendSystemMessage(roomId, { type: 'active_speaker', participantId: null }).catch(() => {});
        }
      }, SILENCE_TIMEOUT_MS);
    });

    observer.on('silence', () => {
      if (lastSpeakerId !== null) {
        lastSpeakerId = null;
        if (silenceTimer) clearTimeout(silenceTimer);
        if (chatHub) {
          chatHub.sendSystemMessage(roomId, { type: 'active_speaker', participantId: null }).catch(() => {});
        }
      }
    });

    observer.observer.once('close', () => {
      observers.delete(roomId);
    });

    const entry = { observer, silenceTimer: null, lastSpeakerId: null };
    observers.set(roomId, entry);

    // Add existing audio producers
    await attachAudioProducers({ observer, roomId, roomManager, transportManager });

    log.info({ roomId }, 'audio level observer created');
    return observer;
  } catch (err) {
    log.error({ roomId, err: err.message }, 'audio level observer creation failed');
    return null;
  }
}

async function attachAudioProducers({ observer, roomId, roomManager, transportManager }) {
  const room = roomManager && roomManager.getRoom(roomId);
  if (!room) return;
  const participants = room.participants || {};
  for (const participant of Object.values(participants)) {
    const prods = participant.producers instanceof Map
      ? [...participant.producers.entries()]
      : Object.entries(participant.producers || {});
    for (const [producerId, meta] of prods) {
      if (meta && meta.kind !== 'audio') continue;
      const producer = transportManager && transportManager.getProducer(producerId);
      if (!producer) continue;
      try {
        await observer.addProducer({ producerId: producer.id });
      } catch (_) {}
    }
  }
}

async function addProducer({ roomId, producerId, observer: obs }) {
  const entry = observers.get(roomId);
  const observer = obs || (entry && entry.observer);
  if (!observer) return;
  try {
    await observer.addProducer({ producerId });
  } catch (_) {}
}

function resolveParticipant(roomManager, roomId, producerId) {
  const room = roomManager && roomManager.getRoom(roomId);
  if (!room) return null;
  for (const [participantId, participant] of Object.entries(room.participants || {})) {
    const prods = participant.producers instanceof Map
      ? participant.producers
      : new Map(Object.entries(participant.producers || {}));
    if (prods.has(producerId)) return participantId;
  }
  return null;
}

function closeObserver(roomId) {
  const entry = observers.get(roomId);
  if (!entry) return;
  try { entry.observer.close(); } catch (_) {}
  observers.delete(roomId);
}

module.exports = { ensureObserver, addProducer, closeObserver, attachAudioProducers };
