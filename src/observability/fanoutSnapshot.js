// hub#1236 — per-pod consumer-wiring snapshot for the per-arn gauges.
//
// `expected` = sum over local producers of (room.participants.size - 1).
//   In a symmetric N-publisher room, each producer should be consumed by
//   the N-1 other peers. So total expected consumer-wirings on this pod
//   for the arn is producers * (N-1).
// `actual` = sum of appData.consumers.size across consumer transports
//   whose roomId === arn.
//
// We deliberately scope to LOCAL state: the per-pod gauge measures
// only what this pod is responsible for wiring — it is NOT a cluster
// fan-out balance signal. Cross-pod mesh fan-out is observed via
// MeshPipeManager's per-pipe "fanned out producer" log and the
// existing sfu_pipe_count / sfu_piped_producers gauges. The two
// surfaces compose during incident triage (see
// RUNBOOK-CONSUMER-WIRING-SKEW).

function _localProducerCount(roomManager, arn) {
  if (!roomManager || typeof roomManager.getRoom !== 'function') return 0;
  const room = roomManager.getRoom(arn);
  if (!room || !room.participants) return 0;
  let total = 0;
  for (const participant of room.participants.values()) {
    // participant.producers is a Map per RoomManager.joinRoom (line 106).
    if (participant && participant.producers && typeof participant.producers.size === 'number') {
      total += participant.producers.size;
    }
  }
  return total;
}

function _participantCount(roomManager, arn) {
  if (!roomManager || typeof roomManager.getRoom !== 'function') return 0;
  const room = roomManager.getRoom(arn);
  return room && room.participants ? room.participants.size : 0;
}

function _localConsumerCount(transportManager, arn) {
  if (!transportManager || !transportManager.transports) return 0;
  let total = 0;
  for (const entry of transportManager.transports.values()) {
    if (!entry || entry.roomId !== arn) continue;
    const t = entry.transport;
    if (t && t.appData && t.appData.consumers && typeof t.appData.consumers.size === 'number') {
      total += t.appData.consumers.size;
    }
  }
  return total;
}

function computeFanoutSnapshot({ roomManager, transportManager, arn }) {
  if (!arn) return { expected: 0, actual: 0, participants: 0, producers: 0 };
  const producers = _localProducerCount(roomManager, arn);
  const participants = _participantCount(roomManager, arn);
  // Each local producer is expected to reach (participants - 1) other peers
  // on this pod. If only one participant exists, expected is 0 (nothing to
  // fan out to) and the skew gauge stays at 1.0 — quiet rooms shouldn't
  // page on-call.
  const peers = Math.max(0, participants - 1);
  const expected = producers * peers;
  const actual = _localConsumerCount(transportManager, arn);
  return { expected, actual, participants, producers };
}

module.exports = {
  computeFanoutSnapshot
};
