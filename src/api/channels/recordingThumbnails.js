'use strict';

// Interval thumbnails of a recording (IVS thumbnailConfiguration INTERVAL;
// written by src/recording/RecordingThumbnailRecorder.js).
//
//   GET /:arn/recordings/:recordingId/thumbnails
//       Paginated listing: the recording's interval-thumbnail settings, the
//       latest thumbnail and one page of the sequential ones, oldest first,
//       each with a URL. `maxResults` (1-100, default 50) and `nextToken` as
//       on the other list routes; the response is always the envelope
//       { ..., thumbnails: [...], nextToken? }.
//   GET /:arn/recordings/:recordingId/media/thumbnails/thumb<N>.jpg
//   GET /:arn/recordings/:recordingId/media/latest_thumbnail/thumb.jpg
//       One thumbnail: this pod's file when it has one (local destination),
//       else a 302 to a presigned URL when the recording is in S3, else 404.
//
// Which thumbnails exist comes from the recording record only (Redis, any
// pod) — or, for a recording still running, from the recorder on this pod:
// sequential keys are gapless, so `count` names them all. A finished
// recording can be read on any pod; a running one only on the pod recording
// it (the channel owner).
//
// URLs: for S3 a presigned GET (RECORDING_PRESIGN_EXPIRES_SECONDS, default
// 300 s); for a local destination the media route above, relative to the
// API origin (add ?token=<playback token> for an <img src>).
//
// Auth: recordingAuth scoped to :arn — Bearer for the listing, Bearer or a
// playback token in ?token= for the media routes.

const express = require('express');
const fs = require('fs');
const log = require('../../log').child({ subsystem: 'api-recording-thumbnails' });
const recordingAuth = require('../../auth/recordingAuth');
const { createBackend } = require('../../storage');
const { presignExpiresSeconds } = require('../recordings/storedPlayback');
const { channelRecordingPath } = require('./teardown');
const pagination = require('./pagination');
const {
  sequentialThumbnailKey,
  latestThumbnailKey,
  thumbnailKeyPrefix,
} = require('../../recording/thumbnailConfiguration');

// Same format check as the channels router's isRecordingId().
const RECORDING_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/;
const SEQUENTIAL_FILE_RE = /^thumb(0|[1-9]\d{0,8})\.jpg$/;

function storageSnapshotOf(config) {
  const cfg = config || {};
  if (cfg.destination === 's3') {
    const s3 = cfg.s3 || {};
    return {
      destination: 's3',
      s3: { bucket: s3.bucket || null, region: s3.region || null, endpoint: s3.endpoint || null, prefix: s3.prefix || null },
    };
  }
  return { destination: 'local' };
}

/**
 * The recording's interval-thumbnail summary and storage, from the recorder
 * on this pod while it runs, else from the persisted record.
 * @returns {Promise<null | { summary: object|null, storage: object, inProgress: boolean }>}
 *   null when no such recording is known here.
 */
async function findIntervalThumbnails(recordingManager, arn, recordingId) {
  if (!recordingManager) return null;
  for (const [liveArn, s] of (recordingManager.activeRecordings || [])) {
    if (!s || s.recordingId !== recordingId || liveArn !== arn) continue;
    const rec = recordingManager.thumbnailRecorder;
    const summary = rec && typeof rec.liveSummary === 'function' ? rec.liveSummary(recordingId) : null;
    return { summary, storage: storageSnapshotOf(s.config), inProgress: true };
  }
  if (typeof recordingManager.listRecordings !== 'function') return null;
  const all = await recordingManager.listRecordings(arn);
  const record = (all || []).find((r) => r && r.recordingId === recordingId);
  if (!record || (record.arn && record.arn !== arn)) return null;
  return {
    summary: record.intervalThumbnails || null,
    storage: record._storage || storageSnapshotOf({ destination: record.destination }),
    inProgress: false,
  };
}

// Keys a summary may name: under this recording's own prefix only.
function trustedPrefix(summary, arn, recordingId) {
  const expected = thumbnailKeyPrefix(arn, recordingId);
  return summary && summary.keyPrefix === expected ? expected : null;
}

const _backends = new Map();
function s3BackendFor(storage, factory) {
  if (factory) return factory({ destination: 's3', s3: storage.s3 });
  const id = JSON.stringify(storage.s3);
  let b = _backends.get(id);
  if (!b) {
    b = createBackend({ destination: 's3', s3: storage.s3 });
    if (_backends.size >= 64) _backends.delete(_backends.keys().next().value);
    _backends.set(id, b);
  }
  return b;
}

function inS3(storage) {
  return !!(storage && storage.destination === 's3' && storage.s3 && storage.s3.bucket);
}

function mediaRoute(arn, recordingId, key, prefix) {
  return `/api/channels/${encodeURIComponent(arn)}/recordings/${recordingId}/${key.slice(prefix.length - 'media'.length)}`;
}

/**
 * URLs for a recording's interval thumbnails.
 *
 * @param {object} args
 * @param {string} args.arn
 * @param {string} args.recordingId
 * @param {object} args.summary   record.intervalThumbnails (or a live summary)
 * @param {object} args.storage   record._storage
 * @param {number} [args.start=0] first sequential index of the page
 * @param {number} [args.limit=0] sequential entries to include (0: none)
 * @param {Function} [args.backendFactory] test seam; createBackend
 * @returns {Promise<{ latest: {key,url}|null, thumbnails: {index,key,url}[], next: number|null }>}
 */
async function intervalThumbnailUrls({ arn, recordingId, summary, storage, start = 0, limit = 0, backendFactory }) {
  const prefix = trustedPrefix(summary, arn, recordingId);
  if (!prefix) return { latest: null, thumbnails: [], next: null };
  const s3 = inS3(storage) ? s3BackendFor(storage, backendFactory) : null;
  const expiresSeconds = presignExpiresSeconds();
  const urlFor = async (key) => (s3
    ? s3.presignGet(key, { expiresSeconds, responseContentType: 'image/jpeg' })
    : mediaRoute(arn, recordingId, key, prefix));

  const count = Number.isInteger(summary.count) && summary.count > 0 ? summary.count : 0;
  const end = Math.min(count, start + Math.max(0, limit));
  const thumbnails = [];
  for (let i = start; i < end; i += 1) {
    const key = sequentialThumbnailKey(prefix, i);
    thumbnails.push({ index: i, key, url: await urlFor(key) });
  }
  let latest = null;
  const allowedLatest = summary.latestKey === latestThumbnailKey(prefix)
    || (count > 0 && summary.latestKey === sequentialThumbnailKey(prefix, count - 1));
  if (allowedLatest) latest = { key: summary.latestKey, url: await urlFor(summary.latestKey) };
  return { latest, thumbnails, next: end < count ? end : null };
}

function listHandler(deps) {
  return async (req, res) => {
    const arn = decodeURIComponent(req.params.arn);
    const recordingId = req.params.recordingId;
    try {
      if (!RECORDING_ID_RE.test(recordingId)) return res.status(400).json({ error: 'invalid recording id' });
      const page = pagination.parsePageRequest(req.query, 'thumbnails', {
        validatePosition: (p) => Number.isInteger(p.i) && p.i >= 0,
      });
      if (!page.ok) return res.status(400).json({ error: page.error });
      const found = await findIntervalThumbnails(deps.recordingManager, arn, recordingId);
      if (!found) return res.status(404).json({ error: 'recording not found' });
      const { summary, storage, inProgress } = found;
      if (!summary || !trustedPrefix(summary, arn, recordingId)) {
        return res.status(404).json({ error: 'recording has no interval thumbnails' });
      }
      const start = page.position ? page.position.i : 0;
      const limit = page.paginated ? page.maxResults : pagination.DEFAULT_PAGE_SIZE;
      const urls = await intervalThumbnailUrls({
        arn, recordingId, summary, storage, start, limit, backendFactory: deps.thumbnailBackendFactory,
      });
      const body = {
        recordingId,
        inProgress,
        recordingMode: summary.recordingMode,
        targetIntervalSeconds: summary.targetIntervalSeconds,
        storage: summary.storage,
        resolution: summary.resolution,
        heightPx: summary.heightPx,
        keyPrefix: summary.keyPrefix,
        count: summary.count,
        firstCapturedAt: summary.firstCapturedAt,
        lastCapturedAt: summary.lastCapturedAt,
        latest: urls.latest,
        thumbnails: urls.thumbnails,
      };
      if (urls.next != null) body.nextToken = pagination.encodeNextToken('thumbnails', { i: urls.next });
      res.setHeader('Cache-Control', 'private, no-store');
      return res.json(body);
    } catch (err) {
      log.error({ arn, recordingId, err: err.message }, 'interval thumbnail listing failed');
      return res.status(500).json({ error: 'internal error' });
    }
  };
}

// `which(req)` names the requested thumbnail: { key(prefix), localParts }.
function mediaHandler(deps, which) {
  return async (req, res) => {
    const arn = decodeURIComponent(req.params.arn);
    const recordingId = req.params.recordingId;
    try {
      if (!RECORDING_ID_RE.test(recordingId)) return res.status(400).type('text/plain').send('invalid recording id');
      const want = which(req);
      if (!want) return res.status(400).type('text/plain').send('invalid thumbnail name');
      const found = await findIntervalThumbnails(deps.recordingManager, arn, recordingId);
      const summary = found && found.summary;
      const prefix = trustedPrefix(summary, arn, recordingId);
      if (!prefix) return res.status(404).type('text/plain').send('thumbnail not found');
      const key = want.key(prefix);
      const exists = want.latest
        ? summary.latestKey === key
        : Number.isInteger(summary.count) && want.index < summary.count;
      if (!exists) return res.status(404).type('text/plain').send('thumbnail not found');

      const dir = deps.recordingDir || (deps.recordingManager && deps.recordingManager.outputDir);
      const local = dir ? channelRecordingPath(dir, arn, recordingId, ...want.localParts) : null;
      if (local && fs.existsSync(local)) {
        res.setHeader('Content-Type', 'image/jpeg');
        res.setHeader('Cache-Control', 'private, no-store');
        return fs.createReadStream(local).on('error', () => res.destroy()).pipe(res);
      }
      if (inS3(found.storage)) {
        const backend = s3BackendFor(found.storage, deps.thumbnailBackendFactory);
        const location = await backend.presignGet(key, {
          expiresSeconds: presignExpiresSeconds(), responseContentType: 'image/jpeg',
        });
        res.setHeader('Cache-Control', 'private, no-store');
        return res.redirect(302, location);
      }
      return res.status(404).type('text/plain').send('thumbnail not found');
    } catch (err) {
      log.error({ arn, recordingId, err: err.message }, 'interval thumbnail serve failed');
      return res.status(500).type('text/plain').send('internal error');
    }
  };
}

/**
 * Router for the routes above, to mount inside the channels router
 * (paths start at /:arn).
 */
function recordingThumbnailsRouter(deps) {
  const r = express.Router();
  const listAuth = recordingAuth(deps.channelStore);
  const mediaAuth = recordingAuth(deps.channelStore, { allowQueryToken: true });
  r.get('/:arn/recordings/:recordingId/thumbnails', listAuth, listHandler(deps));
  r.get('/:arn/recordings/:recordingId/media/thumbnails/:file', mediaAuth, mediaHandler(deps, (req) => {
    const m = SEQUENTIAL_FILE_RE.exec(req.params.file);
    if (!m) return null;
    const index = Number(m[1]);
    return { index, key: (prefix) => sequentialThumbnailKey(prefix, index), localParts: ['media', 'thumbnails', req.params.file] };
  }));
  r.get('/:arn/recordings/:recordingId/media/latest_thumbnail/thumb.jpg', mediaAuth, mediaHandler(deps, () => ({
    latest: true, key: (prefix) => latestThumbnailKey(prefix), localParts: ['media', 'latest_thumbnail', 'thumb.jpg'],
  })));
  return r;
}

module.exports = recordingThumbnailsRouter;
module.exports.intervalThumbnailUrls = intervalThumbnailUrls;
module.exports.findIntervalThumbnails = findIntervalThumbnails;
