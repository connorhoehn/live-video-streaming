// Where a compose source (a per-peer leg or a single-file segment) can be
// read from: this pod's recording directory, or object storage.
//
// A compose candidate is { legId, file, ... } with `file` the path the leg
// has (or had) in the recording directory. When that file is gone — local
// media released after upload, or the pod restarted and its emptyDir was
// wiped — the leg can still be composed if the record says storage holds it:
// a tracks[] or segments[] entry whose key has the same file name, a storage URL (not
// file://), a key, a positive size, and no upload outstanding for it.

'use strict';

const fs = require('fs');
const path = require('path');

function _isStoredUrl(url) {
  return typeof url === 'string' && url.length > 0 && !url.startsWith('file://');
}

function _basename(p) {
  return typeof p === 'string' && p ? path.posix.basename(p.replace(/\\/g, '/')) : null;
}

/**
 * The storage entry for `filename` according to `record` (tracks[] and
 * segments[]), or null when the record does not place that file in storage.
 * Returns { key, size }.
 */
function storedSourceFor(record, filename) {
  if (!record || !filename) return null;
  const outstanding = new Set([
    ...(Array.isArray(record.pendingUploads) ? record.pendingUploads : []),
    ...(Array.isArray(record.failedUploads) ? record.failedUploads : []),
  ]);
  const entries = [
    ...(Array.isArray(record.tracks) ? record.tracks : []),
    ...(Array.isArray(record.segments) ? record.segments : []),
  ];
  for (const e of entries) {
    if (!e || typeof e.key !== 'string' || !e.key) continue;
    if (_basename(e.key) !== filename) continue; // the stored object carries the leg's file name
    if (!_isStoredUrl(e.url)) continue;
    if (e.uploadStatus === 'pending' || e.uploadStatus === 'failed') continue;
    if (outstanding.has(e.key)) continue;
    if (!Number.isFinite(e.size) || e.size <= 0) continue;
    return { key: e.key, size: e.size };
  }
  return null;
}

function _localFile(file, fsImpl = fs) {
  try {
    const st = fsImpl.statSync(file);
    return st.isFile() && st.size > 0;
  } catch (_) {
    return false;
  }
}

/**
 * Split compose candidates by where they can be read from.
 *   local       — the file is on this pod's disk
 *   stored      — not on disk, but storage holds it ({ ...candidate, stored: { key, size } })
 *   unavailable — neither
 * `allStored` is true when every candidate can be read from storage, so the
 * compose does not depend on this pod's disk at all.
 */
function classifyComposeSources(record, candidates, { fsImpl = fs } = {}) {
  const local = [];
  const stored = [];
  const unavailable = [];
  let allStored = true;
  for (const c of (Array.isArray(candidates) ? candidates : [])) {
    const fromStorage = c && c.file ? storedSourceFor(record, path.basename(c.file)) : null;
    if (!fromStorage) allStored = false;
    if (c && c.file && _localFile(c.file, fsImpl)) local.push(c);
    else if (fromStorage) stored.push({ ...c, stored: fromStorage });
    else unavailable.push(c);
  }
  return { local, stored, unavailable, allStored: allStored && (local.length + stored.length) > 0 };
}

module.exports = { storedSourceFor, classifyComposeSources };
