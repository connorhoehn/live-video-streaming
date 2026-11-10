'use strict';

/**
 * One member, one publisher (2026-09-30).
 *
 * WHIP keys a publisher's producers under its participantId — the memberId,
 * a uuidv5 of `${arn}#${userId}` — so the same person publishing again in the
 * same channel lands on the SAME participant. When their previous publisher
 * went away without a DELETE (tab killed, crash, a context closed by a test)
 * its transport lingers until ICE consent expires (~30–45 s), and until then
 * the participant carries TWO video producers: the dead one first.
 *
 * WHEP's findProducerOfKind used to return a participant's first producer of
 * a kind (it now prefers the newest session), so every subscriber made in
 * that window consumed the dead producer and the person's tile stayed blank — measured in realtime-examples as "apply B&W
 * right after the call connects and the peer sees nothing" (e2e
 * calls/media-effects-lifecycle T2/T4, audit A10): the previous test in the
 * worker had hard-closed the same two identities in the same DM channel
 * seconds earlier. A refresh-and-rejoin inside the consent window hits it too.
 *
 * A new publish from a participant therefore supersedes that participant's
 * other producer transports on this channel: they are closed, which closes
 * their producers (producer.removed fans out, and subscribers re-subscribe to
 * the live producer). A `:screen` share is its own participantId, so a camera
 * publish never touches it. A stream-key encoder on a single-publisher
 * channel publishes under one stable id (index.js STREAM_KEY_PUBLISHER_ID),
 * so its reconnect supersedes the previous session the same way. Call AFTER the new producers are registered, so
 * the participant never drops to zero producers and leaves the room.
 *
 * @param {object} args
 * @param {{ transports: Map<string, { transport: any, type?: string, roomId?: string, participantId?: string }> }} args.transportManager
 * @param {string} args.arn
 * @param {string} args.participantId
 * @param {string} args.keepTransportId the new publisher's transport
 * @param {{ info?: Function, warn?: Function }} [args.log]
 * @returns {string[]} the transport ids that were closed
 */
function supersedeStalePublishers({ transportManager, arn, participantId, keepTransportId, log }) {
  if (!transportManager || !transportManager.transports || !participantId) return [];
  const stale = [];
  for (const [id, entry] of transportManager.transports) {
    if (id === keepTransportId || !entry) continue;
    if (entry.type !== 'producer') continue;
    if (entry.roomId !== arn || entry.participantId !== participantId) continue;
    stale.push([id, entry]);
  }
  const closed = [];
  for (const [id, entry] of stale) {
    try {
      entry.transport.close();
      closed.push(id);
    } catch (err) {
      if (log && log.warn) log.warn({ err: err && err.message, transportId: id }, 'WHIP supersede: close failed');
    }
  }
  if (closed.length && log && log.info) {
    log.info({ participantId, superseded: closed }, 'WHIP superseded the participant\'s previous publisher(s)');
  }
  return closed;
}

module.exports = { supersedeStalePublishers };
