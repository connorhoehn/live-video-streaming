'use strict';

// Channel teardown shared by `DELETE /api/channels/:arn` and
// `POST /api/sessions/:id/end` (hard end).
//
// Both end a channel: whatever this pod runs for it must stop, and the
// channel row goes. They differ in one thing: deleting a channel also
// deletes its recordings (the Redis recording list and the channel's
// recording directory on this pod), while ending a session keeps them —
// a call that ends must keep its recording, which platform-api fetches
// afterwards (playback token, recording.completed webhook).
//
// Owner routing is the caller's job: the teardown acts on THIS pod's state
// (recording, taps, transports, room, ownership lease), so callers route
// the request to the channel's owner pod first (channel DELETE through the
// OWNED_PATTERNS middleware in ./index.js, session end through
// ./ownerRouting.js). Chat state and the channel row live in Redis and are
// cluster-wide.

const fs = require('fs');
const path = require('path');
const defaultLog = require('../../log').child({ subsystem: 'channel-teardown' });
const { streamSessionsFor } = require('../../services/streamSessionStore');

// Resolve `<root>/<arn's directory>/...segments` (same arn → directory
// mapping as RecordingManager), or null when the result would leave the
// channel's directory, or the channel directory would be the root or outside
// it (an arn of '.' or '..' survives the character filter). Route params are
// already percent-decoded, so `..%2F` arrives here as `../`.
function channelRecordingPath(root, arn, ...segments) {
  const base = path.resolve(root);
  const channelDir = path.resolve(base, String(arn).replace(/[^a-zA-Z0-9._-]/g, '_'));
  if (path.dirname(channelDir) !== base || channelDir === base) return null;
  const p = path.resolve(channelDir, ...segments);
  if (p !== channelDir && !p.startsWith(channelDir + path.sep)) return null;
  return p;
}

/**
 * Tear a channel down on this pod and remove its row.
 *
 * Steps, in order: stop tracking the channel's stream session, stop the active recording (awaited, so ffmpeg finalizes
 * and the recording record is persisted before anything else goes), delete
 * the channel's taps, close its transports (closing a transport closes its
 * producers and consumers), tear down the room, release the ownership
 * lease, optionally remove recordings, purge chat state, delete the row.
 * Every step but the last is best-effort and logged.
 *
 * The caller checks the channel exists first.
 *
 * @param {object} deps            the API dependency bag
 * @param {string} arn
 * @param {object} [opts]
 * @param {boolean} [opts.removeRecordings=false]  also delete the Redis
 *        recording list and this pod's recording directory for the channel
 * @param {object} [opts.log]
 * @returns {Promise<{ deleted: boolean, recordingStopped: boolean,
 *   tapsDeleted: number, transportsClosed: number }>}
 *   `deleted` is false when the row was already gone.
 */
async function teardownChannel(deps, arn, { removeRecordings = false, log = defaultLog } = {}) {
  const out = { deleted: false, recordingStopped: false, tapsDeleted: 0, transportsClosed: 0 };

  // 0. Stop recording stream session history for the channel on this pod:
  //    the track closes below must not write into the history that the
  //    channel row's deletion (ChannelStore.delete) purges.
  try { streamSessionsFor(deps).forgetChannel(arn); } catch (_) { /* best-effort */ }

  // 1. Stop any active recording first so ffmpeg finalizes before the
  //    transports feeding it close (and, for a channel delete, before its
  //    output files are removed).
  if (deps.recordingManager && typeof deps.recordingManager.stopRecording === 'function') {
    try {
      const stopped = await deps.recordingManager.stopRecording(arn);
      out.recordingStopped = Boolean(stopped);
    } catch (e) {
      log.warn({ arn, err: e && e.message }, 'channel teardown: stopping the recording failed');
    }
  }

  // 2. Delete this channel's taps on this pod: deleteTap() kills the tap's
  //    ffmpeg, closes its plain transports (which are not in the arn
  //    transport index closeRoomTransports() walks) and removes the
  //    persisted tap record.
  const tapManager = deps.tapManager;
  if (tapManager && typeof tapManager.listTaps === 'function') {
    for (const tap of tapManager.listTaps(arn) || []) {
      try {
        if (await tapManager.deleteTap(tap.tapId)) out.tapsDeleted += 1;
      } catch (e) {
        log.warn({ arn, tapId: tap.tapId, err: e && e.message }, 'channel teardown: deleting tap failed');
      }
    }
  }

  // 3. Close this channel's publisher and viewer transports.
  const tm = deps.transportManager;
  if (tm && typeof tm.closeRoomTransports === 'function') {
    try { out.transportsClosed = (await tm.closeRoomTransports(arn)) || 0; } catch (e) {
      log.warn({ arn, err: e && e.message }, 'channel teardown: closing transports failed');
    }
  }

  // 4. Tear down the room (participants + producer map).
  const rm = deps.roomManager;
  if (rm && typeof rm.getRoom === 'function') {
    try {
      const room = rm.getRoom(arn);
      if (room) {
        for (const pid of [...(room.participants ? room.participants.keys() : [])]) {
          try { await rm.leaveRoom(pid, arn); } catch (_) { /* best-effort */ }
        }
        if (typeof rm.deleteRoom === 'function') {
          try { await rm.deleteRoom(arn); } catch (_) { /* best-effort */ }
        }
      }
    } catch (_) { /* best-effort */ }
  }

  // 5. Release the ownership lease so the next claim does not see a
  //    phantom owner.
  if (deps.channelRouter && typeof deps.channelRouter.release === 'function') {
    try { await deps.channelRouter.release(arn); } catch (_) { /* best-effort */ }
  }

  // 6. Recordings: only when asked (channel delete).
  if (removeRecordings) {
    const channelStore = deps.channelStore;
    const redisClient = channelStore && channelStore.redis && channelStore.redis.client;
    if (redisClient && redisClient.connected !== false) {
      try { await redisClient.del(`recordings:${arn}`); } catch (_) { /* best-effort */ }
    }
    const recordingDir = deps.recordingDir
      || (deps.recordingManager && deps.recordingManager.outputDir);
    // channelRecordingPath() is null when the arn maps to the root or
    // outside it (e.g. '..'), so this never removes more than one channel.
    const channelDir = recordingDir && channelRecordingPath(recordingDir, arn);
    if (channelDir) {
      try { fs.rmSync(channelDir, { recursive: true, force: true }); } catch (_) { /* best-effort */ }
    }
  }

  // 7. Chat state stored for the channel (history, slow mode, bans).
  if (deps.chatHub && typeof deps.chatHub.purgeChannel === 'function') {
    try { await deps.chatHub.purgeChannel(arn); } catch (e) {
      log.warn({ arn, err: e && e.message }, 'channel teardown: purging chat state failed');
    }
  }

  // 8. Finally remove the channel itself.
  out.deleted = Boolean(await deps.channelStore.delete(arn));
  return out;
}

module.exports = { teardownChannel, channelRecordingPath };
