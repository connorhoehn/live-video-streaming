const crypto = require('crypto');
const log = require('../../log').child({ subsystem: 'api-channels' });
// GET /api/channels/:arn/hls/playlist.m3u8
// GET /api/channels/:arn/hls/master.m3u8   (ABR; same as playlist.m3u8 when ABR enabled)
// GET /api/channels/:arn/hls/:segment
// On playlist request: ensureChannel (idempotent spawn ffmpeg). Stream playlist file.
// When ABR is enabled, playlist.m3u8 transparently serves master.m3u8 and per-rendition
// playlists (e.g. 1080p.m3u8) flow through the :segment catch-all.
// On segment request: stream the .ts/.m4s/.mp4/.m3u8 file from disk. CORS open;
// Cache-Control short for playlists, long for media segments (immutable once written).
// LL-HLS blocking-playlist support: ?_HLS_msn=N[&_HLS_part=P] → poll until segment N
// (or partial P of segment N) is present in the playlist file before responding.

const fs = require('fs');
const fsp = require('fs').promises;
const path = require('path');
const { injectDateranges } = require('../../hls/TimedMetadata');
const { injectServerControl } = require('../../hls/llhlsUtils');

function corsHeaders(res, channel) {
  // hub#802: Private channels require origin whitelist
  if (channel && channel.type === 'PRIVATE') {
    const allowedOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);
    const origin = res.req.headers.origin;
    if (allowedOrigins.length > 0 && origin && allowedOrigins.includes(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    }
    // No wildcard for private channels
  } else {
    res.setHeader('Access-Control-Allow-Origin', '*');
  }
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
}

async function waitForFile(filePath, timeoutMs = 8000, intervalMs = 200) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const st = await fsp.stat(filePath);
      if (st.size > 0) return true;
    } catch (_) {
      // file not yet present — fall through to sleep
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return false;
}

// Parse #EXT-X-MEDIA-SEQUENCE and walk #EXTINF / #EXT-X-PART entries to compute the
// highest segment msn and partial index currently present in the playlist text.
function playlistHas(text, wantMsn, wantPart) {
  const lines = text.split('\n');
  let baseMsn = 0;
  let segIdx = -1;            // index relative to base (each #EXTINF advances segIdx)
  let partIdxInNext = -1;     // partials accumulate for the *next* upcoming segment
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      baseMsn = parseInt(line.slice('#EXT-X-MEDIA-SEQUENCE:'.length), 10) || 0;
    } else if (line.startsWith('#EXTINF')) {
      segIdx += 1;
      partIdxInNext = -1; // reset for next segment's partials
    } else if (line.startsWith('#EXT-X-PART')) {
      partIdxInNext += 1;
      if (wantPart != null) {
        // partial belongs to segment baseMsn + segIdx + 1 (next upcoming)
        const msnOfThisPart = baseMsn + segIdx + 1;
        if (msnOfThisPart === wantMsn && partIdxInNext >= wantPart) return true;
      }
    }
  }
  if (wantPart == null && wantMsn != null) {
    return baseMsn + segIdx >= wantMsn;
  }
  return false;
}

async function blockUntilReady(playlistPath, wantMsn, wantPart, maxWaitMs = 5000, intervalMs = 100) {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const text = await fsp.readFile(playlistPath, 'utf8');
      if (playlistHas(text, wantMsn, wantPart)) return text;
    } catch (_) {
      // file not yet written — fall through to sleep
    }
    await new Promise(r => setTimeout(r, intervalMs));
  }
  // Return whatever we have (best-effort) on timeout.
  try { return await fsp.readFile(playlistPath, 'utf8'); } catch (_) { return null; }
}

// Timed metadata reaches HLS playlists as DATERANGE unless the in-band ID3
// injector (HLS_INBAND_METADATA_ENABLED, hub#148) consumes the queue at
// segment-write time instead — injecting both would double-serve.
function dateRangeInjectionOn(deps) {
  return Boolean(deps.timedMetadataQueue)
    && !require('../../config/flags').HLS_INBAND_METADATA_ENABLED;
}

const playlist = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);

    // Phase 2: If distributed-core is active, redirect to owner if channel is on another node
    if (deps.clusterAdapter) {
      const entity = deps.clusterAdapter.roomScope.getEntity(arn);
      if (entity && !deps.clusterAdapter.roomScope.isLocal(arn)) {
        log.info({ arn, ownerNodeId: entity.ownerNodeId }, 'HLS playlist redirecting to owner');
        return res.status(307).json({
          redirect: true,
          nodeId: entity.ownerNodeId,
          channelArn: arn
        });
      }
    }

    const ch = await deps.channelStore.get(arn);
    if (!ch) return res.status(404).type('text/plain').send('channel not found');

    corsHeaders(res, ch);

    let dir;
    try {
      dir = await deps.hlsMuxer.ensureChannel(arn);
    } catch (err) {
      if (err.code === 'NO_PRODUCERS') {
        return res.status(503).type('text/plain').send('no active producers in channel');
      }
      if (err.code === 'HLS_COOLDOWN') {
        // Previous session start failed too recently — suppress the error log
        // to avoid noise from the retry storm and let the client back off.
        return res.status(503).type('text/plain').send('HLS session starting, please retry');
      }
      throw err;
    }

    // ABR: master.m3u8 is what HLS clients want to detect renditions. We write it
    // synchronously in HlsMuxer so it exists as soon as ensureChannel returns; the
    // per-rendition playlists are then fetched via the :segment catch-all.
    const abr = typeof deps.hlsMuxer.isAbrEnabled === 'function' && deps.hlsMuxer.isAbrEnabled();
    const playlistName = abr ? 'master.m3u8' : 'playlist.m3u8';
    const playlistPath = path.join(dir, playlistName);
    const ready = await waitForFile(playlistPath);
    if (!ready) return res.status(503).type('text/plain').send('playlist not ready yet');

    const msnRaw = req.query._HLS_msn;
    const partRaw = req.query._HLS_part;
    const hasBlocking = msnRaw != null;
    let body = null;
    if (hasBlocking) {
      const wantMsn = parseInt(msnRaw, 10);
      const wantPart = partRaw != null ? parseInt(partRaw, 10) : null;
      if (Number.isFinite(wantMsn)) {
        // LL-HLS blocking playlist request (hub#814): wait up to 5s for the
        // requested segment/partial to appear. This is the push-based update
        // mechanism that eliminates client polling and achieves sub-2s latency.
        body = await blockUntilReady(playlistPath, wantMsn, wantPart, 5000);
      }
    }

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Cache-Control', hasBlocking ? 'no-cache' : 'public, max-age=1');
    res.setHeader('X-SFU-Node', process.env.NODE_ID || 'unknown');
    // Add #EXT-X-SERVER-CONTROL tags to support delta playlists (hub#814)
    if (!hasBlocking) {
      res.setHeader('X-HLS-Can-Block-Reload', 'YES');
    }

    // hub#141: inject any pending timed-metadata entries as DATERANGE tags.
    // For the master playlist (ABR), entries belong on per-rendition playlists,
    // not on the master — skip injection there. When HLS_INBAND_METADATA_ENABLED
    // is on (hub#148), the segment-injector consumes the queue at segment-write
    // time, so DATERANGE injection here would double-serve. Skip in that mode.
    const injectAllowed = playlistName === 'playlist.m3u8' && dateRangeInjectionOn(deps);
    let outBody = body;
    if (outBody == null) {
      try { outBody = await fsp.readFile(playlistPath, 'utf8'); } catch (_) { outBody = null; }
    }
    if (injectAllowed && outBody != null) {
      const entries = deps.timedMetadataQueue.active(arn);
      if (entries.length > 0) {
        outBody = injectDateranges(outBody, entries);
      }
    }
    // Inject #EXT-X-SERVER-CONTROL for LL-HLS blocking reload support (hub#814)
    const llhlsEnabled = String(process.env.HLS_LOW_LATENCY || '').toLowerCase() === 'true';
    if (llhlsEnabled && outBody != null && playlistName === 'playlist.m3u8') {
      outBody = injectServerControl(outBody);
    }
    if (outBody != null) {
      res.send(outBody);
    } else {
      fs.createReadStream(playlistPath).pipe(res);
    }
  } catch (err) {
    log.error({ err: err.message }, 'HLS playlist failed');
    res.status(500).type('text/plain').send(err.message);
  }
};

const segment = (deps) => async (req, res) => {
  try {
    const arn = decodeURIComponent(req.params.arn);
    const seg = req.params.segment;
    if (!/^[a-zA-Z0-9._-]+\.(ts|m4s|mp4|m3u8)$/.test(seg)) {
      return res.status(400).type('text/plain').send('bad segment name');
    }

    // Fetch channel for CORS headers (hub#802)
    const ch = await deps.channelStore.get(arn);
    corsHeaders(res, ch);

    // Phase 2: If distributed-core is active, redirect to owner if channel is on another node
    if (deps.clusterAdapter) {
      const entity = deps.clusterAdapter.roomScope.getEntity(arn);
      if (entity && !deps.clusterAdapter.roomScope.isLocal(arn)) {
        log.info({ arn, ownerNodeId: entity.ownerNodeId }, 'HLS segment redirecting to owner');
        return res.status(307).json({
          redirect: true,
          nodeId: entity.ownerNodeId,
          channelArn: arn,
          segment: seg
        });
      }
    }
    const dir = deps.hlsMuxer.channelDir(arn);
    const segPath = path.join(dir, seg);
    try {
      await fsp.access(segPath);
    } catch (_) {
      return res.status(404).type('text/plain').send('segment not found');
    }
    let ctype = 'application/octet-stream';
    if (seg.endsWith('.ts')) ctype = 'video/mp2t';
    else if (seg === 'init.mp4') ctype = 'video/mp4';
    else if (seg.endsWith('.mp4') || seg.endsWith('.m4s')) ctype = 'video/mp4';
    else if (seg.endsWith('.m3u8')) ctype = 'application/vnd.apple.mpegurl';
    res.setHeader('Content-Type', ctype);
    // Playlists are short-lived; segments are immutable.
    res.setHeader('Cache-Control', seg.endsWith('.m3u8') ? 'public, max-age=1' : 'public, max-age=600');
    // ABR rendition playlists (1080p.m3u8, …) are media playlists served
    // through this catch-all: they get the same timed-metadata DATERANGE
    // tags as the single-rendition playlist route. The master playlist has
    // no segments, so injectDateranges() leaves it unchanged.
    if (seg.endsWith('.m3u8') && seg !== 'master.m3u8' && dateRangeInjectionOn(deps)) {
      const text = await fsp.readFile(segPath, 'utf8');
      const entries = deps.timedMetadataQueue.active(arn);
      return res.send(entries.length > 0 ? injectDateranges(text, entries) : text);
    }
    fs.createReadStream(segPath).pipe(res);
  } catch (err) {
    log.error({ err: err.message }, 'HLS segment failed');
    res.status(500).type('text/plain').send(err.message);
  }
};


/**
 * Count the viewer behind a playlist request.
 *
 * ViewerTracker had a full API — per-viewer keys, TTLs, a refresh loop — and
 * not one caller anywhere in the codebase. Nothing ever announced a viewer, so
 * "N watching" was structurally 0 for every channel, which for a broadcast is
 * the one number the audience is there to see.
 *
 * The playlist poll IS the heartbeat: an HLS player re-fetches the manifest
 * every few seconds for as long as it is watching, and stops the moment it is
 * not. ViewerTracker's presence is a last-seen timestamp, so re-announcing on
 * every poll is exactly right and a viewer who closes the tab ages out on
 * their own.
 *
 * Identity comes from the playback token when the channel has one. A public
 * channel has no token at all, so it falls back to the requester — coarse
 * (everyone behind one NAT with the same browser counts once) but stable,
 * which is what a concurrent count needs.
 *
 * Never blocks the response: the count is bookkeeping, the manifest is the
 * product.
 */
function countViewer(deps) {
  return function countViewerMiddleware(req, res, next) {
    next();
    try {
      const tracker = deps.viewerTracker;
      if (!tracker || typeof tracker.addViewer !== 'function') return;
      // Manifests only. With ABR the player fetches master.m3u8 once and then
      // polls a RENDITION playlist (1080p.m3u8), which reaches us through the
      // ':segment' catch-all — so counting only the two named routes would see
      // each viewer once and then let them age out mid-watch. Media segments
      // are excluded because they say nothing a manifest poll has not already
      // said, at ten times the write rate.
      if (!/\.m3u8$/.test(req.path)) return;
      const arn = decodeURIComponent(req.params.arn);
      const tok = req.playbackToken || {};
      // The playback token's viewer (viewerId, else viewerSession; set by
      // playbackAuth) identifies a private-channel viewer.
      const viewerId =
        (req.playbackViewer && req.playbackViewer.viewerId) ||
        tok.sessionId || tok.jti || tok.sub ||
        crypto.createHash('sha1')
          .update(`${req.ip || ''}|${req.headers['user-agent'] || ''}`)
          .digest('hex')
          .slice(0, 16);
      Promise.resolve(tracker.addViewer(arn, viewerId, 'hls')).catch(() => {});
    } catch (_) {
      // Bookkeeping must never take the stream down with it.
    }
  };
}

module.exports = { playlist, segment, countViewer };
// Exposed for unit tests in test/api/channels/hls-unit.test.js — see hub#1433.
module.exports._internal = { playlistHas, corsHeaders };
