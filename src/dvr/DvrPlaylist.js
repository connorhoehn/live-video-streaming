// DVR playlist synthesizer (Phase F6).
// Builds a VOD-style HLS m3u8 from past recordings overlapping a [from, to] window.
//
// Two recording shapes are tolerated:
//   1) Single fragmented MP4 per recording (current RecordingManager). Each recording
//      becomes one #EXTINF entry with duration = endedAt - startedAt (or window cap).
//      Most HLS players treat this as a single-segment VOD.
//   2) Segmented MP4 (Phase F4) — when a recording.path is a directory, every .m4s/.mp4
//      file inside becomes its own #EXTINF line ordered by mtime.
//
// Ongoing recordings (no endedAt) are also picked up by listing files in
// recordingDir/<arn-safe>/ that were modified inside the window.
//
// Returns: { body, segments } where segments[i] = { path, durationSec } so the route
// handler can serve `/dvr/segments/:idx` from disk.

const fs = require('fs');
const path = require('path');

function arnSafe(arn) {
  return arn.replace(/[^a-zA-Z0-9._-]/g, '_');
}

// `<recordingDir>/<arnSafe(arn)>`, or null when that is the root itself or
// lies outside it — an arn of '.' or '..' survives arnSafe(). Same rule as
// channelRecordingPath() in src/api/channels/index.js.
function channelDir(recordingDir, arn) {
  const base = path.resolve(recordingDir);
  const dir = path.resolve(base, arnSafe(String(arn)));
  if (dir === base || path.dirname(dir) !== base) return null;
  return dir;
}

function parseIso(s, fallback) {
  if (!s) return fallback;
  const t = Date.parse(s);
  return Number.isFinite(t) ? new Date(t) : fallback;
}

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart <= bEnd && bStart <= aEnd;
}

// Walk recordingDir/<arnSafe>/ for any .mp4/.m4s file mtime-inside the window
// that wasn't already represented by a Redis recordings entry (path match).
function discoverFiles({ recordingDir, arn, fromMs, toMs, knownPaths }) {
  if (!recordingDir) return [];
  const root = channelDir(recordingDir, arn);
  if (!root) return [];
  // Layout (Phase F4): root/<recordingId>/recording_NNNNN.mp4 — walk one level.
  // Legacy layout: root/<recordingId>.mp4 — also tolerated.
  const out = [];
  function visit(dir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        visit(full);
        continue;
      }
      if (!/\.(mp4|m4s)$/.test(e.name)) continue;
      if (knownPaths.has(full)) continue;
      let stat;
      try { stat = fs.statSync(full); } catch (_) { continue; }
      if (stat.size <= 0) continue;
      const mtime = stat.mtimeMs;
      if (mtime >= fromMs && mtime <= toMs + 60_000) {
        out.push({ path: full, mtime, size: stat.size });
      }
    }
  }
  visit(root);
  out.sort((a, b) => a.mtime - b.mtime);
  return out;
}

async function synthesize({ arn, fromIso, toIso, channelStore, recordingDir }) {
  const safe = arnSafe(String(arn || ''));
  if (safe === '' || safe === '.' || safe === '..' || (recordingDir && !channelDir(recordingDir, arn))) {
    const err = new Error('invalid channel arn');
    err.code = 'BAD_ARN';
    throw err;
  }
  const now = new Date();
  const from = parseIso(fromIso, new Date(now.getTime() - 60 * 60 * 1000));
  const to = parseIso(toIso, now);
  if (from > to) {
    const err = new Error('from must be <= to');
    err.code = 'BAD_RANGE';
    throw err;
  }
  const fromMs = from.getTime();
  const toMs = to.getTime();

  // 1. Pull persisted recordings from Redis.
  const redis = channelStore && channelStore.redis;
  let raw = [];
  if (redis && redis.connected) {
    try {
      raw = await redis.client.lRange(`recordings:${arn}`, 0, -1);
    } catch (_) {}
  }
  const known = new Set();
  const segments = [];
  for (const item of raw) {
    let rec;
    try { rec = JSON.parse(item); } catch (_) { continue; }
    if (!rec || !rec.path) continue;
    known.add(rec.path);
    const start = rec.startedAt ? Date.parse(rec.startedAt) : null;
    const end = rec.endedAt ? Date.parse(rec.endedAt) : toMs; // ongoing → now
    if (start == null || !Number.isFinite(start)) continue;
    if (!overlaps(start, end, fromMs, toMs)) continue;

    // S3-backed (or any non-local) record — the segment files don't exist
    // on this pod's filesystem, so we can't `fs.statSync(rec.path)`. Walk
    // the record's `segments[]` instead (populated at upload time with
    // {key, url, size}) and emit URL-shaped entries. The segments route
    // detects `seg.url` and 302-redirects to the public URL rather than
    // range-streaming from disk. Without this branch the local statSync
    // fails and the record falls into `continue`, producing NO_SEGMENTS
    // for any S3-only recording even though the data is fine in the
    // bucket.
    const storageDest = (rec._storage && rec._storage.destination)
      || rec.destination
      || 'local';
    if (storageDest !== 'local') {
      const list = Array.isArray(rec.segments) ? rec.segments.filter(s => s && s.url) : [];
      if (list.length === 0) continue;
      const totalSec = Math.max(1, Math.round((end - start) / 1000));
      const perSeg = Math.max(1, Math.round(totalSec / list.length));
      // Stripe the segments evenly across [start, end] so they sort
      // alongside other recordings on `startedAt`.
      list.forEach((s, i) => {
        segments.push({
          url: s.url,
          durationSec: perSeg,
          startedAt: start + i * perSeg * 1000,
        });
      });
      continue;
    }

    let stat;
    try { stat = fs.statSync(rec.path); } catch (_) { continue; }

    if (stat.isDirectory()) {
      // Phase F4 segmented layout — recording.path is a directory of
      // .m4s/.mp4 fragments. Expand to one segment per file ordered by
      // mtime so the player can step through them. Without this branch
      // the route handler would try to stream the directory as a file
      // (EISDIR) and crash the process.
      let entries;
      try { entries = fs.readdirSync(rec.path, { withFileTypes: true }); } catch (_) { continue; }
      const files = [];
      for (const e of entries) {
        if (!e.isFile()) continue;
        if (!/\.(mp4|m4s)$/.test(e.name)) continue;
        const full = require('path').join(rec.path, e.name);
        let fStat;
        try { fStat = fs.statSync(full); } catch (_) { continue; }
        if (fStat.size <= 0) continue;
        files.push({ path: full, mtime: fStat.mtimeMs, size: fStat.size });
        known.add(full);
      }
      files.sort((a, b) => a.mtime - b.mtime);
      // Split duration evenly across the expanded fragments.
      const totalSec = Math.max(1, Math.round((end - start) / 1000));
      const perSeg = files.length > 0 ? Math.max(1, Math.round(totalSec / files.length)) : totalSec;
      for (const f of files) {
        segments.push({ path: f.path, durationSec: perSeg, startedAt: f.mtime });
      }
      continue;
    }

    if (stat.size <= 0) continue;
    const durationSec = Math.max(1, Math.round((end - start) / 1000));
    segments.push({ path: rec.path, durationSec, startedAt: start });
  }

  // 2. Discover any in-flight files not yet persisted to Redis.
  const discovered = discoverFiles({ recordingDir, arn, fromMs, toMs, knownPaths: known });
  for (const f of discovered) {
    segments.push({ path: f.path, durationSec: 10, startedAt: f.mtime });
  }

  segments.sort((a, b) => a.startedAt - b.startedAt);

  if (segments.length === 0) {
    const err = new Error('no recordings overlap the requested window');
    err.code = 'NO_SEGMENTS';
    throw err;
  }

  const targetDuration = segments.reduce((m, s) => Math.max(m, s.durationSec), 1);
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0'
  ];
  // Propagate the from/to window to each segment URI so the segments
  // endpoint re-synthesizes the SAME segment list and idx N stays stable.
  // Without these params the segment route falls back to `from=now-1h,
  // to=now`, which (for any non-default window — e.g. the playback-token
  // route's window of [recording.startedAt, recording.endedAt]) yields a
  // different segments[] ordering. Players that resolve relative URIs
  // strip the parent query string (RFC 3986), so the playlist must embed
  // from/to explicitly. Symptom pre-fix: GET …/dvr/segments/0 → 404
  // "segment index out of range" / "no segments" when the recording is
  // older than 1h or the window was non-default.
  const fromOut = from.toISOString();
  const toOut = to.toISOString();
  const segQuery = `?from=${encodeURIComponent(fromOut)}&to=${encodeURIComponent(toOut)}`;
  segments.forEach((s, i) => {
    lines.push(`#EXTINF:${s.durationSec.toFixed(3)},`);
    lines.push(`segments/${i}${segQuery}`);
  });
  lines.push('#EXT-X-ENDLIST');

  return { body: lines.join('\n') + '\n', segments };
}

module.exports = { synthesize, arnSafe, channelDir };
