'use strict';
/**
 * Auth for recording artifacts — the recording list, segment files (MP4s and
 * transcript.json) and the recording thumbnail under /api/channels/:arn/.
 *
 * Accepted, each scoped to :arn:
 *   - ADMIN_TOKEN as a Bearer header (platform-api's server-side reads)
 *   - the channel's stream key (Bearer)
 *   - a stage (participant) JWT minted for this arn (Bearer); chat tokens
 *     are refused
 *   - a playback token for this arn (Bearer, or `?token=` when the route
 *     allows it: a <video src> or <img src> cannot send headers)
 *
 * Only playback tokens are read from the query string: they are short-lived,
 * audience-bound and per-channel. The admin token, stream keys and
 * participant tokens never go in a URL.
 *
 * No credential → 401; a credential for something else → 403.
 */

const { channelAuth } = require('./channelAuth');

/**
 * @param {object} channelStore  needs resolveByKey(key) → channel | null
 * @param {object} [opts]
 * @param {boolean} [opts.allowQueryToken=false]  read a playback token from ?token=
 */
function recordingAuth(channelStore, { allowQueryToken = false } = {}) {
  return channelAuth(channelStore, { playback: true, queryToken: allowQueryToken });
}

module.exports = recordingAuth;
