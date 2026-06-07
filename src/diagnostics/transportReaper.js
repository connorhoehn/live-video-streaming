const log = require('../log').child({ subsystem: 'reaper' });

const REAP_INTERVAL_MS = 30000;
const STUCK_THRESHOLD_MS = 90000; // 90s in 'new' or 'connecting' = stuck

let _timer = null;

function startTransportReaper({ transportManager, roomManager }) {
  if (_timer) return;
  _timer = setInterval(() => {
    reap(transportManager, roomManager);
  }, REAP_INTERVAL_MS);
  _timer.unref();
}

function stopTransportReaper() {
  if (_timer) {
    clearInterval(_timer);
    _timer = null;
  }
}

function reap(transportManager, roomManager) {
  const now = Date.now();
  let reaped = 0;

  for (const [id, info] of transportManager.transports.entries()) {
    const t = info.transport;
    if (!t || t.closed) {
      transportManager.transports.delete(id);
      reaped++;
      continue;
    }

    const created = info.createdAt instanceof Date ? info.createdAt.getTime() : (info.createdAt || now);
    const age = now - created;
    const dtls = t.dtlsState;

    // Stuck in 'new' or 'connecting' for too long
    if ((dtls === 'new' || dtls === 'connecting') && age > STUCK_THRESHOLD_MS) {
      log.warn({ transportId: id, dtlsState: dtls, ageMs: age }, 'reaping stuck transport');
      try { t.close(); } catch (_) {}
      transportManager.transports.delete(id);
      reaped++;
    }
  }

  // Reap empty rooms with no active participants
  if (roomManager && roomManager.rooms) {
    for (const [roomId, room] of roomManager.rooms.entries()) {
      if (!room.participants || room.participants.size === 0) {
        const roomAge = now - (room.createdAt || now);
        if (roomAge > 60000) {
          log.info({ roomId, ageMs: roomAge }, 'reaping empty room');
          roomManager.rooms.delete(roomId);
          reaped++;
        }
      }
    }
  }

  if (reaped > 0) {
    log.info({ reaped }, 'reaper cycle complete');
  }
}

module.exports = { startTransportReaper, stopTransportReaper, reap };
