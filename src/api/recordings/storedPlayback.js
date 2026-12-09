'use strict';

// Recording playback from object storage.
//
// The recording media routes (GET /api/channels/:arn/recordings/:id/
// segments/:file and .../thumbnail.jpg) serve the pod's local copy when it
// has one. Every other pod — and the recording pod itself after a restart,
// the recording directory being an emptyDir — has no local copy. For a
// recording stored in S3 those routes answer with a redirect to a
// short-lived presigned GET URL for the object instead.
//
// What may be redirected to is decided from the persisted recording record
// alone (RecordingManager.listRecordings: the Redis index, readable from any
// pod), never from request input: the URL only names which of the
// recording's files is wanted, and the key is taken from the record entry
// for that file. The key must sit directly in the recording's own directory
// and end in the requested file name.
//
//   recording_NNNNN.mp4  record.segments[].key
//   peer_leg-NNN.mp4     record.tracks[].key
//   composed.mp4         record.composedSegment.key
//   thumbnail.jpg        record.thumbnailKey
//   transcript.json      <arnSafe>/<recordingId>/transcript.json — written by
//                        the transcription worker beside the legs; not on the
//                        record, so derived the way the worker and the GC
//                        derive it.
//
// An entry counts as stored when its URL is a storage URL (not file://), its
// own uploadStatus is not pending/failed and its key is not listed in the
// record's pendingUploads/failedUploads.
//
// RECORDING_PRESIGN_EXPIRES_SECONDS sets the URL lifetime (default 300).

const { createBackend } = require('../../storage');

const DEFAULT_PRESIGN_EXPIRES_SECONDS = 300;
const MAX_PRESIGN_EXPIRES_SECONDS = 604800; // SigV4 ceiling (7 days)

function presignExpiresSeconds() {
  const n = parseInt(process.env.RECORDING_PRESIGN_EXPIRES_SECONDS, 10);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_PRESIGN_EXPIRES_SECONDS;
  return Math.min(n, MAX_PRESIGN_EXPIRES_SECONDS);
}

// Same mapping as RecordingManager's arnSafe().
function arnSafe(arn) {
  return String(arn).replace(/[^a-zA-Z0-9._-]/g, '_');
}

function contentTypeFor(filename) {
  if (filename.endsWith('.json')) return 'application/json';
  if (filename.endsWith('.jpg')) return 'image/jpeg';
  return 'video/mp4';
}

function basenameOf(key) {
  return typeof key === 'string' ? key.split('/').pop() : null;
}

function isStorageUrl(url) {
  return typeof url === 'string' && url !== '' && !url.startsWith('file://');
}

function isOutstanding(status) {
  return status === 'pending' || status === 'failed';
}

/**
 * Where `filename` of this recording lives in object storage, according to
 * the record.
 *
 * @returns {{ key: string, storage: object, contentType: string }
 *   | { unavailable: 'pending' | 'failed' }
 *   | null}  null: the record does not place this file in object storage.
 */
function storedObjectFor(record, { arn, recordingId, filename }) {
  if (!record || record.recordingId !== recordingId) return null;
  if (record.arn && record.arn !== arn) return null;
  const storage = record._storage;
  if (!storage || storage.destination !== 's3' || !storage.s3 || !storage.s3.bucket) return null;

  let key = null;
  let url = null;
  let entryStatus = null;
  if (filename === 'thumbnail.jpg') {
    key = record.thumbnailKey || null;
    url = record.thumbnailUrl;
  } else if (filename === 'composed.mp4') {
    const cs = record.composedSegment;
    if (cs) { key = cs.key; url = cs.url; entryStatus = cs.uploadStatus; }
  } else if (filename === 'transcript.json') {
    key = `${arnSafe(arn)}/${recordingId}/transcript.json`;
    url = null; // not recorded; the worker writes it straight to storage
  } else if (/^peer_leg-\d{3}\.mp4$/.test(filename)) {
    const t = (Array.isArray(record.tracks) ? record.tracks : []).find((x) => x && basenameOf(x.key) === filename);
    if (t) { key = t.key; url = t.url; entryStatus = t.uploadStatus; }
  } else if (/^recording_\d{5}\.mp4$/.test(filename)) {
    const s = (Array.isArray(record.segments) ? record.segments : []).find((x) => x && basenameOf(x.key) === filename);
    if (s) { key = s.key; url = s.url; }
  }
  if (typeof key !== 'string' || !key) return null;

  // The key must be <...>/<recordingId>/<filename>, with no dot segments.
  const parts = key.replace(/^\/+/, '').split('/');
  if (parts.length < 2 || parts.some((p) => !p || p === '.' || p === '..')) return null;
  if (parts[parts.length - 1] !== filename || parts[parts.length - 2] !== recordingId) return null;

  const listed = (name) => Array.isArray(record[name]) && record[name].includes(key);
  if (entryStatus === 'pending' || listed('pendingUploads')) return { unavailable: 'pending' };
  if (isOutstanding(entryStatus) || listed('failedUploads')) return { unavailable: 'failed' };
  if (filename !== 'transcript.json' && !isStorageUrl(url)) return null;

  return { key, storage, contentType: contentTypeFor(filename) };
}

// One backend per storage snapshot (S3 client construction is not free).
// Credentials come from the environment, as for every other backend built
// from a record's credential-free snapshot.
const _backends = new Map();
function backendFor(storage, factory = createBackend) {
  const id = JSON.stringify(storage.s3);
  let b = factory === createBackend ? _backends.get(id) : null;
  if (!b) {
    b = factory({ destination: 's3', s3: storage.s3 });
    if (factory === createBackend) {
      if (_backends.size >= 64) _backends.delete(_backends.keys().next().value);
      _backends.set(id, b);
    }
  }
  return b;
}

/**
 * Resolve a recording file that is not on this pod's disk.
 *
 * @param {object} args
 * @param {{ listRecordings(arn): Promise<object[]> }} args.recordingManager
 * @param {string} args.arn
 * @param {string} args.recordingId  already validated by the route
 * @param {string} args.filename     already validated by the route
 * @param {Function} [args.backendFactory]  test seam; createBackend
 * @returns {Promise<{ location: string, expiresSeconds: number }
 *   | { status: 403 | 404 | 503, reason: string }>}
 */
async function resolveStoredPlayback({ recordingManager, arn, recordingId, filename, backendFactory }) {
  if (!recordingManager || typeof recordingManager.listRecordings !== 'function') {
    return { status: 404, reason: 'not found' };
  }
  const all = await recordingManager.listRecordings(arn);
  const record = (all || []).find((r) => r && r.recordingId === recordingId) || null;
  const obj = storedObjectFor(record, { arn, recordingId, filename });
  if (!obj) return { status: 404, reason: 'not found' };
  if (obj.unavailable === 'pending') return { status: 503, reason: 'upload pending' };
  if (obj.unavailable) return { status: 404, reason: 'not in storage' };
  let backend;
  try {
    backend = backendFor(obj.storage, backendFactory);
  } catch (err) {
    // SEC-10: a bucket the pod's credentials may not reach (a recording
    // stored before RECORDING_BUCKET_ALLOWLIST existed).
    if (err && (err.code === 'BUCKET_NOT_ALLOWED' || err.code === 'ENDPOINT_NOT_ALLOWED')) {
      return { status: 403, reason: err.code === 'BUCKET_NOT_ALLOWED' ? 'bucket not allowed' : 'endpoint not allowed' };
    }
    throw err;
  }
  if (!backend || typeof backend.presignGet !== 'function') {
    throw new Error('storage backend cannot presign');
  }
  const expiresSeconds = presignExpiresSeconds();
  const location = await backend.presignGet(obj.key, { expiresSeconds, responseContentType: obj.contentType });
  return { location, expiresSeconds };
}

/**
 * Answer a recording media request whose file is not on local disk: 302 to
 * the presigned URL (never cached — it expires), 503 + Retry-After while the
 * upload is still queued, else 404 with `notFoundText`.
 */
async function sendStoredPlayback(res, args, notFoundText) {
  const r = await resolveStoredPlayback(args);
  if (r.location) {
    res.setHeader('Cache-Control', 'private, no-store');
    return res.redirect(302, r.location);
  }
  if (r.status === 503) {
    res.setHeader('Retry-After', '30');
    res.setHeader('Cache-Control', 'no-store');
    return res.status(503).type('text/plain').send('recording upload pending');
  }
  if (r.status === 403) {
    return res.status(403).type('text/plain').send('recording storage bucket is not allowed (RECORDING_BUCKET_ALLOWLIST)');
  }
  return res.status(404).type('text/plain').send(notFoundText);
}

module.exports = {
  storedObjectFor,
  resolveStoredPlayback,
  sendStoredPlayback,
  presignExpiresSeconds,
  DEFAULT_PRESIGN_EXPIRES_SECONDS,
};
