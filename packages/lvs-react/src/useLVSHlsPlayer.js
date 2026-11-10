// useLVSHlsPlayer — the LVS DVR playlist URL for a time window of a channel.
//
// LVS synthesizes an HLS playlist from the channel's past recordings that
// overlap [from, to]: `GET /api/channels/:arn/dvr/playlist.m3u8?from&to`
// (src/api/channels/index.js). Hand the URL to `<video src>` (Safari) or
// hls.js. No DOM work here — the playback chrome is the app's (e.g.
// ui-components' RecordingPlayer).
//
// Auth: the route takes the channel credential as `?token=` (a playback
// token from `POST /api/channels/:arn/playback-tokens`, or another token
// valid for the arn), because a <video> element cannot send headers. The
// segment URLs inside the playlist are resolved by LVS.
//
// Same signature and result as realtime-modules/client/video's hook of the
// same name, so a consumer swap is an import change.

import { useMemo } from 'react';
import { useSafeLVSContext } from './LVSProvider.js';
import { jwtSecondsRemaining } from './jwt.js';

/**
 * Pure URL builder behind useLVSHlsPlayer.
 *
 * @param {{ baseUrl: string, channelArn: string|null, fromIso: string|null, toIso: string|null, playbackToken?: string|null }} opts
 * @returns {{ playlistUrl: string|null, tokenExpiresInSec: number|null, ready: boolean }}
 */
export function buildDvrPlayback(opts) {
  const { baseUrl, channelArn, fromIso, toIso, playbackToken } = opts || {};
  if (!channelArn || !fromIso || !toIso || !baseUrl) {
    return { playlistUrl: null, tokenExpiresInSec: null, ready: false };
  }
  const params = new URLSearchParams({ from: fromIso, to: toIso });
  if (playbackToken) params.set('token', playbackToken);
  const origin = String(baseUrl).replace(/\/+$/, '');
  const playlistUrl = `${origin}/api/channels/${encodeURIComponent(channelArn)}/dvr/playlist.m3u8?${params}`;
  const tokenExpiresInSec = playbackToken ? jwtSecondsRemaining(playbackToken) : null;
  return { playlistUrl, tokenExpiresInSec, ready: true };
}

export function useLVSHlsPlayer(opts) {
  const ctx = useSafeLVSContext();
  const baseUrl = (opts && opts.baseUrl) ?? (ctx && ctx.baseUrl) ?? '';
  const channelArn = opts ? opts.channelArn : null;
  const fromIso = opts ? opts.fromIso : null;
  const toIso = opts ? opts.toIso : null;
  const playbackToken = opts ? opts.playbackToken : null;
  return useMemo(
    () => buildDvrPlayback({ baseUrl, channelArn, fromIso, toIso, playbackToken }),
    [baseUrl, channelArn, fromIso, toIso, playbackToken],
  );
}
