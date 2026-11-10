'use strict';

// DVR playlist and segments for recordings whose media is in object storage.
//
// DvrPlaylist.synthesize (src/dvr/DvrPlaylist.js) lists a stored (S3)
// recording by the URLs on its record's segments[], and separately walks the
// recording directory for in-flight files. Two consequences this module
// corrects:
//
//   - While a stored recording's local files are still on the pod, the walk
//     lists them a second time (DvrPlaylist only skips paths equal to a
//     record's `path`, which is the directory, not its files). Releasing
//     those files after upload then shifts every later segment index between
//     the playlist fetch and the segment fetch, so a player gets the wrong
//     segment. Local files inside a stored recording's directory are dropped
//     whenever that recording is already listed by its stored segments.
//   - The segment route redirected to the URL on the record: `s3://bucket/key`
//     (no player can fetch it) or an unsigned endpoint URL (only works for a
//     public bucket). A stored segment is now answered like the recording
//     media routes: 302 to a short-lived presigned URL
//     (src/api/recordings/storedPlayback.js), 503 while its upload is
//     pending. A record without a storage snapshot (older recordings) keeps
//     the old redirect when its URL is http(s), else 404.
//
// Local-destination recordings and in-flight files are unchanged: they are
// served from this pod's disk, which is where they live.

const path = require('path');
const DvrPlaylist = require('../../dvr/DvrPlaylist');
const { resolveStoredPlayback } = require('../recordings/storedPlayback');

async function _records(channelStore, arn) {
  const redis = channelStore && channelStore.redis;
  if (!redis || !redis.connected) return [];
  let raw = [];
  try { raw = await redis.client.lRange(`recordings:${arn}`, 0, -1); } catch (_) { return []; }
  const out = [];
  for (const item of raw) {
    try { const r = JSON.parse(item); if (r) out.push(r); } catch (_) { /* skip */ }
  }
  return out;
}

function _isStoredRecord(rec) {
  const dest = (rec._storage && rec._storage.destination) || rec.destination || 'local';
  return dest !== 'local';
}

function _inside(file, dirs) {
  const resolved = path.resolve(file);
  for (const d of dirs) {
    if (resolved.startsWith(d + path.sep)) return true;
  }
  return false;
}

/**
 * DvrPlaylist.synthesize, corrected as described above. Same arguments and
 * the same { body, segments } result (and the same NO_SEGMENTS / BAD_RANGE /
 * BAD_ARN errors); a stored segment also carries { recordingId, filename }.
 */
async function synthesizeDvr({ arn, fromIso, toIso, channelStore, recordingDir }) {
  const result = await DvrPlaylist.synthesize({ arn, fromIso, toIso, channelStore, recordingDir });
  const records = await _records(channelStore, arn);
  const listedStoredDirs = [];
  const sourceByUrl = new Map();
  for (const rec of records) {
    if (!_isStoredRecord(rec)) continue;
    const segs = Array.isArray(rec.segments) ? rec.segments.filter((s) => s && s.url) : [];
    if (segs.length === 0) continue; // listed by its local files, if any
    if (typeof rec.path === 'string' && rec.path) listedStoredDirs.push(path.resolve(rec.path));
    for (const s of segs) {
      if (typeof s.key === 'string' && s.key) {
        sourceByUrl.set(s.url, { recordingId: rec.recordingId, filename: path.posix.basename(s.key) });
      }
    }
  }
  const segments = result.segments
    .filter((s) => !(s.path && _inside(s.path, listedStoredDirs)))
    .map((s) => (s.url && sourceByUrl.has(s.url) ? { ...s, ...sourceByUrl.get(s.url) } : s));
  if (segments.length === result.segments.length) return { body: result.body, segments };
  if (segments.length === 0) {
    const err = new Error('no recordings overlap the requested window');
    err.code = 'NO_SEGMENTS';
    throw err;
  }
  // Re-render with the same header and the same from/to on every segment URI.
  const m = /^segments\/\d+(\?.*)$/m.exec(result.body);
  const segQuery = m ? m[1] : '';
  const targetDuration = segments.reduce((max, s) => Math.max(max, s.durationSec), 1);
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    `#EXT-X-TARGETDURATION:${targetDuration}`,
    '#EXT-X-MEDIA-SEQUENCE:0',
  ];
  segments.forEach((s, i) => {
    lines.push(`#EXTINF:${s.durationSec.toFixed(3)},`);
    lines.push(`segments/${i}${segQuery}`);
  });
  lines.push('#EXT-X-ENDLIST');
  return { body: lines.join('\n') + '\n', segments };
}

/**
 * Answer GET .../dvr/segments/:idx for one synthesized segment. A stored
 * segment: 302 to a presigned URL, 503 + Retry-After while its upload is
 * pending. A local one: `serveFile(req, res, path, contentType)`.
 */
async function sendDvrSegment(req, res, { arn, seg, recordingManager, serveFile, backendFactory }) {
  if (seg.url) {
    if (seg.recordingId && seg.filename && recordingManager) {
      const r = await resolveStoredPlayback({
        recordingManager, arn, recordingId: seg.recordingId, filename: seg.filename, backendFactory,
      });
      if (r.location) {
        res.setHeader('Cache-Control', 'private, no-store');
        return res.redirect(302, r.location);
      }
      if (r.status === 503) {
        res.setHeader('Retry-After', '30');
        res.setHeader('Cache-Control', 'no-store');
        return res.status(503).type('text/plain').send('recording upload pending');
      }
    }
    if (/^https?:\/\//i.test(seg.url)) return res.redirect(302, seg.url);
    return res.status(404).type('text/plain').send('segment not found');
  }
  const ext = path.extname(seg.path).toLowerCase();
  const ctype = ext === '.m4s' || ext === '.mp4' ? 'video/mp4' : 'application/octet-stream';
  return serveFile(req, res, seg.path, ctype);
}

module.exports = { synthesizeDvr, sendDvrSegment };
