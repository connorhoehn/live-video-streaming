// Releasing local recording media once object storage verifiably holds it.
//
// ffmpeg writes every recording to the pod's recording directory
// (RECORDING_DIR, a small emptyDir in k8s). For an S3 destination those files
// are only a staging copy, but nothing used to delete them, so the disk
// filled up. This module decides which local files may go, and removes them.
//
// A file is deleted only when ALL of these hold:
//   - the recording's destination is S3 (for `local` the file IS the
//     recording and is never touched here);
//   - the record says nothing is outstanding: no upload pending or failed,
//     no mux-repair waiting on the local file, no compose queued or running
//     (and none the compose reaper would start), and a composed output that
//     exists only locally has not been uploaded, so its legs stay too;
//   - the record lists the file as stored — a segment, a leg or the composed
//     output with a non-file:// URL — and the size storage reported equals
//     the file's size on disk now (a file rewritten after upload, e.g. by
//     the mux-repair rename, is kept).
// Anything not positively accounted for stays.
//
// Two modes:
//   'after-upload' — run by RecordingManager right after the last work that
//     reads the local media for this recording (finalize when there is no
//     compose, the compose job, a retried upload). Removes stored media only.
//     A failed or degraded compose blocks it: a user is likely to re-run
//     compose, and reading the legs from local disk saves fetching them.
//   'janitor' — run by LocalRecordingJanitor on every pod after a grace
//     period. A failed or degraded compose no longer blocks; it also removes
//     ffmpeg scratch (SDP, stderr logs, leftover repaired legs) and an
//     uploaded thumbnail, and removes the directory with its record.json
//     once nothing else is left.
//
// Who reads a finished recording's local media, and what each does once the
// file is gone (so what releasing it costs):
//   - recording media routes (segments, legs, composed, thumbnail,
//     transcript) redirect to a presigned storage URL
//     (src/api/recordings/storedPlayback.js);
//   - compose — after finalize, on demand, and the compose reaper — fetches
//     a missing leg the record places in storage into the scratch stage
//     (src/recording/storedMediaStage.js, composeSources.js);
//   - mux-repair re-muxes a copy fetched from storage when the entry carries
//     the storage snapshot (src/recording/muxRepairWorker.js); release also
//     waits for a queued repair;
//   - clips fetch the source from storage the same way (src/clips);
//   - DVR lists a stored recording by its storage segments and redirects to
//     presigned URLs (src/api/channels/dvr.js, once the DVR routes call it).
// A reader using local files right now pins the recording
// (storedMediaStage.pinRecording) and release skips it.
//
// Both modes stay off by default (RECORDING_DELETE_LOCAL_AFTER_UPLOAD,
// RECORDING_LOCAL_JANITOR_ENABLED); docs/CONFIGURATION.md says what is safe
// to enable and what still needs the local files.

'use strict';

const fs = require('fs');
const path = require('path');
const log = require('../log').child({ subsystem: 'recording-local-release' });

const RECORD_FILE = 'record.json';

// ffmpeg side files: the SDP fed to ffmpeg and its stderr capture, and a
// re-muxed leg the repair pass of a compose job (`<leg>.repaired-<job>.mp4`)
// or a mux-repair (`<leg>.repaired.mp4`) left behind. Those jobs remove
// their own on the way out; one still here when the janitor runs belongs to
// a job that died, since a running compose or a queued repair blocks the
// janitor (isBusy, releaseBlocker).
const SCRATCH_FILES = [
  /^input\.sdp$/,
  /^ffmpeg\.stderr\.log$/,
  /^peer_[A-Za-z0-9._-]+\.sdp$/,
  /^peer_[A-Za-z0-9._-]+\.stderr\.log$/,
  /^peer_[A-Za-z0-9._-]+\.repaired(-[A-Za-z0-9-]+)?\.mp4$/,
];

function _envBool(name, dflt) {
  const v = process.env[name];
  if (v == null || v === '') return dflt;
  return !/^(0|false|off|no)$/i.test(v.trim());
}

function _envInt(name, dflt) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

// Off by default; see the header and docs/CONFIGURATION.md.
function deleteAfterUploadEnabled() {
  return _envBool('RECORDING_DELETE_LOCAL_AFTER_UPLOAD', false);
}

function _isStoredUrl(url) {
  return typeof url === 'string' && url.length > 0 && !url.startsWith('file://');
}

function _isS3(record) {
  if (!record) return false;
  const dest = record.destination;
  const snap = record._storage && record._storage.destination;
  if (dest && dest !== 's3') return false;
  if (snap && snap !== 's3') return false;
  return dest === 's3' || snap === 's3';
}

/**
 * Why the recording's local media must stay, or null when it may be
 * released. `repairQueued` overrides the inference from the record (finalize
 * knows whether it enqueued a mux-repair; a reader of record.json does not).
 */
function releaseBlocker(record, { mode = 'after-upload', repairQueued } = {}) {
  if (!record || typeof record !== 'object') return 'no-record';
  if (!_isS3(record)) return 'not-s3-destination';
  if (!record.endedAt) return 'not-finalized';
  if (record.uploadStatus && record.uploadStatus !== 'ok') return `upload-${record.uploadStatus}`;
  if ((record.pendingUploads || []).length > 0) return 'uploads-pending';
  if ((record.failedUploads || []).length > 0) return 'uploads-failed';

  const segments = Array.isArray(record.segments) ? record.segments : [];
  const tracks = Array.isArray(record.tracks) ? record.tracks : [];
  // Finalize enqueues mux-repair of the first segment when it grades the
  // recording `degraded` and stamps `muxRepair` ('queued' | 'none'); the
  // queue re-muxes the local file and flips the grade to ok/truncated when
  // done. Records from before the stamp: assume a repair if one could have
  // been enqueued (degraded with an uploaded segment).
  let repairPending;
  if (typeof repairQueued === 'boolean') repairPending = repairQueued;
  else if (record.integrity !== 'degraded') repairPending = false;
  else if (record.muxRepair === 'queued') repairPending = true;
  else if (record.muxRepair === 'none') repairPending = false;
  else repairPending = segments.length > 0;
  if (repairPending) return 'repair-pending';

  const cs = record.composeStatus;
  if (cs === 'queued' || cs === 'running') return 'compose-pending';
  // The compose reaper (startComposeReaper) re-composes 'skipped' records
  // that have legs.
  if (cs === 'skipped' && tracks.length > 0) return 'compose-pending';
  if ((cs === 'failed' || cs === 'degraded') && mode !== 'janitor') return 'compose-unsettled';
  if (cs === 'ok' || cs === 'degraded') {
    const c = record.composedSegment;
    // The composed output reached only local disk (e.g. the compose reaper
    // runs without a backend). Its legs are what a re-compose would read.
    if (!c || !_isStoredUrl(c.url)) return 'composed-not-stored';
  }
  return null;
}

// basename -> size storage reported, for every file the record says is stored.
function _storedFiles(record) {
  const out = new Map();
  const add = (name, size, url) => {
    if (!name || !_isStoredUrl(url)) return;
    if (!Number.isFinite(size) || size <= 0) return;
    out.set(name, size);
  };
  for (const seg of (Array.isArray(record.segments) ? record.segments : [])) {
    if (seg && seg.key) add(path.posix.basename(seg.key), seg.size, seg.url);
  }
  for (const t of (Array.isArray(record.tracks) ? record.tracks : [])) {
    if (!t || !t.key) continue;
    add(path.basename(t.file || t.key), t.size, t.url);
  }
  const c = record.composedSegment;
  if (c && c.key) add(path.posix.basename(c.key), c.size, c.url);
  return out;
}

/**
 * Decide, without touching anything, which files in `segDir` may be deleted.
 * Returns { blocker, remove: [name], keep: [{ name, reason }] }.
 */
function planLocalRelease(record, segDir, { mode = 'after-upload', repairQueued, fsImpl = fs } = {}) {
  const blocker = releaseBlocker(record, { mode, repairQueued });
  const remove = [];
  const keep = [];
  if (blocker) return { blocker, remove, keep };

  let names;
  try { names = fsImpl.readdirSync(segDir); } catch (_) { return { blocker: 'no-directory', remove, keep }; }
  const stored = _storedFiles(record);
  for (const name of names.sort()) {
    if (name === RECORD_FILE) continue; // decided after everything else
    let st;
    try { st = fsImpl.statSync(path.join(segDir, name)); } catch (_) { continue; }
    if (!st.isFile()) { keep.push({ name, reason: 'not-a-file' }); continue; }
    if (stored.has(name)) {
      if (stored.get(name) === st.size) remove.push(name);
      else keep.push({ name, reason: 'size-differs-from-stored' });
      continue;
    }
    if (mode === 'janitor') {
      if (name === 'thumbnail.jpg' && record.thumbnailKey) { remove.push(name); continue; }
      if (SCRATCH_FILES.some((re) => re.test(name))) { remove.push(name); continue; }
    }
    keep.push({ name, reason: 'not-in-storage' });
  }
  return { blocker: null, remove, keep };
}

/**
 * Apply planLocalRelease. `root` is the recording directory root; segDir
 * must be `<root>/<channel>/<recordingId>` for the record's recordingId or
 * nothing is deleted.
 */
function releaseLocalMedia(record, segDir, { mode = 'after-upload', repairQueued, root, fsImpl = fs } = {}) {
  const result = { blocker: null, removed: [], kept: [], dirRemoved: false };
  const resolved = path.resolve(segDir || '');
  const rootResolved = root ? path.resolve(root) : null;
  if (!rootResolved
      || path.dirname(path.dirname(resolved)) !== rootResolved
      || !record || path.basename(resolved) !== record.recordingId) {
    result.blocker = 'path-mismatch';
    return result;
  }
  const plan = planLocalRelease(record, resolved, { mode, repairQueued, fsImpl });
  result.blocker = plan.blocker;
  result.kept = plan.keep;
  if (plan.blocker) return result;
  for (const name of plan.remove) {
    try {
      fsImpl.unlinkSync(path.join(resolved, name));
      result.removed.push(name);
    } catch (err) {
      result.kept.push({ name, reason: `unlink-failed: ${err.message}` });
    }
  }
  if (mode === 'janitor' && result.kept.length === 0) {
    let rest = [];
    try { rest = fsImpl.readdirSync(resolved); } catch (_) {}
    if (rest.length === 0 || (rest.length === 1 && rest[0] === RECORD_FILE)) {
      try {
        fsImpl.rmSync(resolved, { recursive: true, force: true });
        result.dirRemoved = true;
      } catch (err) {
        log.warn({ segDir: resolved, err: err.message }, 'recording dir removal failed');
      }
      // Drop the channel directory too once its last recording is gone.
      try { fsImpl.rmdirSync(path.dirname(resolved)); } catch (_) {}
    }
  }
  return result;
}

/**
 * Per-pod sweep of the local recording directory. Runs on every pod (not
 * behind the GC leader lease): each pod's disk holds only what that pod
 * recorded. For each `<root>/<channel>/<recordingId>/record.json` whose
 * recording finished more than `graceMs` ago (by endedAt and by the last
 * write to record.json), applies releaseLocalMedia in 'janitor' mode.
 * Directories without a record.json (recording in progress, or a crash
 * before finalize) are never touched.
 */
class LocalRecordingJanitor {
  constructor({
    outputDir,
    graceMs = _envInt('RECORDING_LOCAL_JANITOR_GRACE_MS', 60 * 60 * 1000),
    intervalMs = _envInt('RECORDING_LOCAL_JANITOR_INTERVAL_MS', 10 * 60 * 1000),
    isBusy = () => false,
    now = () => Date.now(),
    fsImpl = fs,
  } = {}) {
    if (!outputDir) throw new Error('LocalRecordingJanitor requires outputDir');
    this.outputDir = outputDir;
    this.graceMs = graceMs;
    this.intervalMs = Math.max(1000, intervalMs);
    this.isBusy = isBusy;
    this.now = now;
    this.fs = fsImpl;
    this._timer = null;
    this._running = false;
  }

  runOnce() {
    const summary = { scanned: 0, released: 0, dirsRemoved: 0, filesRemoved: 0, blocked: 0, young: 0, busy: 0 };
    if (this._running) return summary;
    this._running = true;
    try {
      let channels;
      try { channels = this.fs.readdirSync(this.outputDir); } catch (_) { return summary; }
      for (const channel of channels) {
        const chanDir = path.join(this.outputDir, channel);
        let recs;
        try { recs = this.fs.readdirSync(chanDir); } catch (_) { continue; }
        for (const rec of recs) {
          const segDir = path.join(chanDir, rec);
          const jsonPath = path.join(segDir, RECORD_FILE);
          let record;
          let mtimeMs;
          try {
            mtimeMs = this.fs.statSync(jsonPath).mtimeMs;
            record = JSON.parse(this.fs.readFileSync(jsonPath, 'utf8'));
          } catch (_) { continue; }
          summary.scanned += 1;
          if (!record || record.recordingId !== rec) { summary.blocked += 1; continue; }
          if (this.isBusy(record.recordingId)) { summary.busy += 1; continue; }
          const endedMs = Date.parse(record.endedAt);
          if (!Number.isFinite(endedMs)) { summary.blocked += 1; continue; }
          if (this.now() - Math.max(endedMs, mtimeMs || 0) < this.graceMs) { summary.young += 1; continue; }
          const r = releaseLocalMedia(record, segDir, { mode: 'janitor', root: this.outputDir, fsImpl: this.fs });
          if (r.blocker) { summary.blocked += 1; continue; }
          summary.filesRemoved += r.removed.length;
          if (r.removed.length > 0 || r.dirRemoved) summary.released += 1;
          if (r.dirRemoved) summary.dirsRemoved += 1;
          if (r.kept.length > 0) {
            log.info({ recordingId: record.recordingId, kept: r.kept }, 'local recording files kept — not verifiably in storage');
          }
        }
      }
    } finally {
      this._running = false;
    }
    if (summary.released > 0) log.info({ ...summary, outputDir: this.outputDir }, 'local recording janitor pass');
    return summary;
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => {
      try { this.runOnce(); } catch (err) { log.warn({ err: err && err.message }, 'janitor pass failed'); }
    }, this.intervalMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  stop() {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }
}

module.exports = {
  releaseBlocker,
  planLocalRelease,
  releaseLocalMedia,
  deleteAfterUploadEnabled,
  LocalRecordingJanitor,
};
