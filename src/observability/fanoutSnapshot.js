// hub#1236 — per-pod consumer-wiring snapshot for the per-arn gauges.
//
// `expected` = sum over local producers of (room.participants.size - 1).
//   In a symmetric N-publisher room, each producer should be consumed by
//   the N-1 other peers. So total expected consumer-wirings on this pod
//   for the arn is producers * (N-1).
// `actual` = sum of appData.consumers.size across consumer transports
//   whose roomId === arn.
// `byKind` = same `actual` count, decomposed by track kind
//   {audio, video, screen} for the per-(arn × pod × kind) gauge
//   `sfu_session_consumers_per_pod`. `screen` is detected via the
//   producer participantId sub-pid (`alice:screen`), mirroring the
//   first-frame SLI convention in src/api/channels/whep.js.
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

// Build a producerId → { participantId, kind } index for the room. Used
// to classify consumers as 'audio' | 'video' | 'screen' — screen is the
// producer whose participantId ends with `:screen` (the same convention
// used by the WHIP first-media path in src/api/channels/index.js and the
// WHEP subscriber path in src/api/channels/whep.js).
function _buildProducerIndex(roomManager, arn) {
  const idx = new Map();
  if (!roomManager || typeof roomManager.getRoom !== 'function') return idx;
  const room = roomManager.getRoom(arn);
  if (!room || !room.participants) return idx;
  for (const [participantId, participant] of room.participants.entries()) {
    if (!participant || !participant.producers || typeof participant.producers.entries !== 'function') continue;
    for (const [producerId, producerInfo] of participant.producers.entries()) {
      idx.set(producerId, {
        participantId,
        kind: producerInfo && producerInfo.kind ? producerInfo.kind : 'unknown'
      });
    }
  }
  return idx;
}

function _localConsumerCountByKind(transportManager, arn, producerIndex) {
  const counts = { audio: 0, video: 0, screen: 0 };
  if (!transportManager || !transportManager.transports) return counts;
  for (const entry of transportManager.transports.values()) {
    if (!entry || entry.roomId !== arn) continue;
    const t = entry.transport;
    if (!t || !t.appData || !t.appData.consumers || typeof t.appData.consumers.values !== 'function') continue;
    for (const consumer of t.appData.consumers.values()) {
      if (!consumer) continue;
      // Resolve the producer this consumer is wired to so we can decide
      // 'video' vs 'screen'. Audio is unambiguous from the consumer kind.
      const producerInfo = consumer.producerId ? producerIndex.get(consumer.producerId) : null;
      const baseKind = consumer.kind || (producerInfo && producerInfo.kind) || 'unknown';
      let resolvedKind;
      if (baseKind === 'audio') {
        resolvedKind = 'audio';
      } else if (baseKind === 'video') {
        const pid = producerInfo && producerInfo.participantId;
        resolvedKind = (typeof pid === 'string' && pid.endsWith(':screen')) ? 'screen' : 'video';
      } else {
        // Closed-set discipline: setConsumersPerPod will collapse unknown
        // kinds to 'other' and bump the dropped-label counter, but only
        // when the value is > 0. Track it here so a leak shows up.
        resolvedKind = baseKind;
      }
      if (counts[resolvedKind] == null) counts[resolvedKind] = 0;
      counts[resolvedKind]++;
    }
  }
  return counts;
}

function computeFanoutSnapshot({ roomManager, transportManager, arn }) {
  if (!arn) return { expected: 0, actual: 0, participants: 0, producers: 0, byKind: { audio: 0, video: 0, screen: 0 } };
  const producers = _localProducerCount(roomManager, arn);
  const participants = _participantCount(roomManager, arn);
  // Each local producer is expected to reach (participants - 1) other peers
  // on this pod. If only one participant exists, expected is 0 (nothing to
  // fan out to) and the skew gauge stays at 1.0 — quiet rooms shouldn't
  // page on-call.
  const peers = Math.max(0, participants - 1);
  const expected = producers * peers;
  const actual = _localConsumerCount(transportManager, arn);
  const producerIndex = _buildProducerIndex(roomManager, arn);
  const byKind = _localConsumerCountByKind(transportManager, arn, producerIndex);
  return { expected, actual, participants, producers, byKind };
}

module.exports = {
  computeFanoutSnapshot
};
