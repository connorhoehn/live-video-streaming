// Scratch copies of recording media fetched from object storage.
//
// A finished S3 recording's media may no longer be on the pod's recording
// disk (local files are released after upload, or the emptyDir was wiped by
// a restart). Readers that need a real file — compose, mux-repair, clips —
// fetch the object into this scratch area instead of buffering it in memory.
//
// Rules:
//   - One copy per object per process. Concurrent acquire() calls for the
//     same object share one download and one file; the file is deleted when
//     the last holder releases it (reference counted), never while another
//     holder is using it.
//   - Bounded. The bytes held by all staged copies may not exceed `maxBytes`
//     (RECORDING_STAGE_MAX_BYTES, default 8 GiB); an acquire that would pass
//     it fails with code STAGE_FULL before anything is written, and a
//     download that grows past the budget is aborted. Free space on the
//     filesystem is checked too.
//   - Cleaned up. A failed download removes its partial file. Every process
//     works in its own directory `<root>/lvs-stage-<pid>-<startMs>-<rand>`; when a
//     stage is created it removes the directories of processes that are no
//     longer running (a crash or restart), so nothing outlives its process.
//     The directory itself is removed whenever it becomes empty.
//
// The root is RECORDING_STAGE_DIR, default the OS temp directory — kept out
// of RECORDING_DIR so the recording janitor, GC and compose reaper never see
// scratch files.
//
// Also here: a per-process registry of recordings whose LOCAL files a reader
// is using right now (pinRecording / isRecordingPinned). Local-media release
// skips a pinned recording, so a file is not deleted between a reader's
// existence check and its open.

'use strict';

const fs = require('fs');
const fsp = require('fs').promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const log = require('../log').child({ subsystem: 'recording-stage' });

const DIR_PREFIX = 'lvs-stage-';
const DIR_RE = /^lvs-stage-(\d+)-(\d+)(?:-[0-9a-f]+)?$/;
const PROCESS_STARTED_MS = Date.now() - Math.round(process.uptime() * 1000);

function _envInt(name, dflt) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : dflt;
}

function stageError(message, code) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function _pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

class StoredMediaStage {
  /**
   * @param {object} [opts]
   * @param {string} [opts.root]       RECORDING_STAGE_DIR, else os.tmpdir()
   * @param {number} [opts.maxBytes]   RECORDING_STAGE_MAX_BYTES, else 8 GiB
   * @param {number} [opts.timeoutMs]  per-download budget; RECORDING_STAGE_TIMEOUT_MS, else 10 min
   */
  constructor({ root, maxBytes, timeoutMs } = {}) {
    this.root = path.resolve(root || process.env.RECORDING_STAGE_DIR || os.tmpdir());
    this.maxBytes = maxBytes || _envInt('RECORDING_STAGE_MAX_BYTES', 8 * 1024 * 1024 * 1024);
    this.timeoutMs = timeoutMs || _envInt('RECORDING_STAGE_TIMEOUT_MS', 10 * 60 * 1000);
    this.dir = path.join(this.root, `${DIR_PREFIX}${process.pid}-${PROCESS_STARTED_MS}-${crypto.randomBytes(3).toString('hex')}`);
    // id -> { promise, refs, bytes, dir, file }
    this._entries = new Map();
    this._bytes = 0; // bytes reserved by entries (expected or actual size)
    this.sweepStale();
  }

  /** Bytes currently reserved by staged copies. */
  bytesInUse() { return this._bytes; }

  /** Number of staged objects currently held. */
  size() { return this._entries.size; }

  /**
   * Remove scratch directories left by processes that are no longer
   * running. Returns the number removed.
   */
  sweepStale() {
    let names;
    try { names = fs.readdirSync(this.root); } catch (_) { return 0; }
    let removed = 0;
    for (const name of names) {
      const m = DIR_RE.exec(name); // lvs-stage-<pid>-<startMs>-<rand>
      if (!m) continue;
      const pid = Number(m[1]);
      const startMs = Number(m[2]);
      const full = path.join(this.root, name);
      if (full === this.dir) continue;
      // Same pid but another start time is an earlier process whose pid was
      // reused (pid 1 in a restarted container).
      const stale = !_pidAlive(pid) || (pid === process.pid && startMs !== PROCESS_STARTED_MS);
      if (!stale) continue;
      try { fs.rmSync(full, { recursive: true, force: true }); removed += 1; } catch (_) {}
    }
    if (removed > 0) log.info({ root: this.root, removed }, 'removed scratch left by earlier processes');
    return removed;
  }

  _removeDirIfEmpty() {
    try { fs.rmdirSync(this.dir); } catch (_) { /* not empty, or gone */ }
  }

  _checkFree(bytes) {
    if (!Number.isFinite(bytes) || bytes <= 0 || typeof fs.statfsSync !== 'function') return;
    let st;
    try { st = fs.statfsSync(this.root); } catch (_) { return; }
    const free = Number(st.bavail) * Number(st.bsize);
    if (Number.isFinite(free) && free < bytes) {
      throw stageError(`not enough free disk in ${this.root} for ${bytes} bytes`, 'STAGE_FULL');
    }
  }

  /**
   * A fresh private directory for a job's own outputs, under this process's
   * scratch directory (so a crash leaves nothing behind after restart).
   * Returns { path, release }.
   */
  async workDir(label = 'work') {
    await fsp.mkdir(this.dir, { recursive: true });
    const dir = await fsp.mkdtemp(path.join(this.dir, `${String(label).replace(/[^a-z0-9-]/gi, '')}-`));
    let released = false;
    return {
      path: dir,
      release: async () => {
        if (released) return;
        released = true;
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
        this._removeDirIfEmpty();
      },
    };
  }

  /**
   * A local copy of `key` from `backend`. Returns { path, size, release }.
   * `size` (optional) is the size storage reported for the object; it is
   * reserved against the byte budget up front and checked after download.
   * Rejects with code STAGE_FULL or the backend's error.
   */
  async acquire({ backend, key, size = null }) {
    if (!backend || typeof backend.getReadStream !== 'function') {
      throw stageError('storage backend cannot be read', 'STAGE_NO_BACKEND');
    }
    if (typeof key !== 'string' || !key) throw stageError('no storage key', 'STAGE_NO_KEY');
    const scope = [backend.bucket || '', backend.prefix || '', backend.outputDir || ''].join('\u0000');
    const id = crypto.createHash('sha256').update(`${scope}\u0000${key}`).digest('hex').slice(0, 24);

    let entry = this._entries.get(id);
    if (!entry) {
      const expected = Number.isFinite(size) && size > 0 ? size : null;
      if (expected != null && this._bytes + expected > this.maxBytes) {
        throw stageError(`staging ${key} (${expected} bytes) would exceed RECORDING_STAGE_MAX_BYTES (${this.maxBytes}; ${this._bytes} in use)`, 'STAGE_FULL');
      }
      if (expected != null) this._checkFree(expected);
      entry = {
        refs: 0,
        bytes: expected || 0,
        dir: path.join(this.dir, id),
        file: path.join(this.dir, id, path.posix.basename(key) || 'object'),
        promise: null,
      };
      this._bytes += entry.bytes;
      this._entries.set(id, entry);
      entry.promise = this._download(entry, backend, key, expected).catch((err) => {
        this._drop(id, entry);
        throw err;
      });
    }
    entry.refs += 1;
    try {
      await entry.promise;
    } catch (err) {
      entry.refs -= 1;
      throw err;
    }
    let released = false;
    return {
      path: entry.file,
      size: entry.bytes,
      release: () => {
        if (released) return;
        released = true;
        entry.refs -= 1;
        if (entry.refs <= 0 && this._entries.get(id) === entry) this._drop(id, entry);
      },
    };
  }

  _drop(id, entry) {
    if (this._entries.get(id) === entry) this._entries.delete(id);
    this._bytes = Math.max(0, this._bytes - entry.bytes);
    entry.bytes = 0;
    try { fs.rmSync(entry.dir, { recursive: true, force: true }); } catch (_) {}
    this._removeDirIfEmpty();
  }

  async _download(entry, backend, key, expected) {
    await fsp.mkdir(entry.dir, { recursive: true });
    const part = `${entry.file}.part`;
    // `expected` is reserved up front. Bytes beyond it (the object is bigger
    // than the record says, or its size was not known) are reserved as they
    // arrive, and the download is aborted once they would pass the budget.
    let seen = 0;
    const counter = new Transform({
      transform: (chunk, _enc, cb) => {
        seen += chunk.length;
        const over = seen - entry.bytes;
        if (over > 0) {
          if (this._bytes + over > this.maxBytes) {
            cb(stageError(`${key}: larger than the space left in RECORDING_STAGE_MAX_BYTES (${this.maxBytes})`, 'STAGE_FULL'));
            return;
          }
          entry.bytes += over;
          this._bytes += over;
        }
        cb(null, chunk);
      },
    });
    const started = Date.now();
    try {
      const rs = await backend.getReadStream(key);
      if (!rs || typeof rs.pipe !== 'function') throw new Error(`${key}: storage returned no stream`);
      await pipeline(rs, counter, fs.createWriteStream(part), { signal: AbortSignal.timeout(this.timeoutMs) });
      if (seen === 0) throw new Error(`${key}: storage returned an empty object`);
      await fsp.rename(part, entry.file);
    } catch (err) {
      await fsp.rm(part, { force: true }).catch(() => {});
      throw err;
    }
    // Give back what was reserved but not used.
    if (seen < entry.bytes) {
      this._bytes = Math.max(0, this._bytes - (entry.bytes - seen));
      entry.bytes = seen;
    }
    if (expected != null && seen !== expected) {
      log.warn({ key, expected, bytes: seen }, 'staged object size differs from the size on the record');
    }
    log.info({ key, bytes: seen, ms: Date.now() - started }, 'staged recording media from storage');
  }
}

let _shared = null;

/** The process-wide stage (created, and stale scratch swept, on first use). */
function getStage() {
  if (!_shared) _shared = new StoredMediaStage();
  return _shared;
}

// recordingId -> number of readers using its local files.
const _pins = new Map();

/** Mark a recording's local files as in use. Returns the matching unpin(). */
function pinRecording(recordingId) {
  if (!recordingId) return () => {};
  _pins.set(recordingId, (_pins.get(recordingId) || 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    const n = (_pins.get(recordingId) || 1) - 1;
    if (n > 0) _pins.set(recordingId, n); else _pins.delete(recordingId);
  };
}

function isRecordingPinned(recordingId) {
  return _pins.has(recordingId);
}

module.exports = {
  StoredMediaStage,
  getStage,
  pinRecording,
  isRecordingPinned,
  DIR_PREFIX,
  DIR_RE,
};
