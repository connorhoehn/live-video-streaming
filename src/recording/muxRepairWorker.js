// The mux-repair function RecordingRepair drains its queue with (hub#1275).
//
// For one queue entry — the first segment of a single-file recording, or one
// per-peer leg (`legId`):
//   1. Source: the local file when it is on this pod; otherwise, when the
//      entry carries the recording's S3 storage snapshot, a copy of the
//      stored object fetched into the scratch stage (storedMediaStage).
//   2. Re-mux: `ffmpeg -err_detect ignore_err -i src -c copy -movflags
//      +faststart out` — no re-encode; rebuilds the trailing index.
//   3. Verify the output with ffprobe. Still unreadable → give up
//      ({ repaired: false }); the queue marks the recording truncated.
//   4. Upload the output over the same key.
//   5. A local source is replaced by the repaired file (same directory, so
//      the rename is atomic); a staged copy is just released.
//   6. Record the result (RecordingManager.markRecordingIntegrity): the
//      leg's or recording's integrity, and the new stored size for the key.
//
// A thrown error is a transient failure (the queue retries with backoff).

'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { probeRecordingIntegrity } = require('./integrityProbe');
const { getStage, pinRecording } = require('./storedMediaStage');
const log = require('../log').child({ subsystem: 'recording-repair' });

function _remux(spawnImpl, src, out, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    let proc;
    try {
      proc = spawnImpl('ffmpeg', [
        '-y',
        '-err_detect', 'ignore_err',
        '-i', src,
        '-c', 'copy',
        '-movflags', '+faststart',
        out,
      ], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      reject(err);
      return;
    }
    const timer = setTimeout(() => {
      try { proc.kill('SIGKILL'); } catch (_) {}
      done(reject, new Error(`ffmpeg re-mux timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    if (timer.unref) timer.unref();
    let stderr = '';
    if (proc.stderr) {
      proc.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-2000); });
      proc.stderr.on('error', () => {});
    }
    proc.on('error', (err) => done(reject, err));
    proc.on('exit', (code) => {
      if (code === 0) done(resolve);
      else done(reject, new Error(`ffmpeg re-mux exit=${code}: ${stderr.slice(-300)}`));
    });
  });
}

/**
 * @param {object} deps
 * @param {object} deps.recordingManager  - markRecordingIntegrity, _backendForStorageSnapshot
 * @param {Function} deps.legacyBackend   - async (entry) => backend, for entries
 *        without a storage snapshot (built from the channel's current config)
 * @param {Function} [deps.spawnImpl]     - child_process.spawn
 * @param {Function} [deps.verify]        - async (file) => { ok, stderr?, spawnError? }
 * @param {object}   [deps.stage]         - StoredMediaStage
 * @param {number}   [deps.timeoutMs]     - re-mux budget (default 10 min)
 * @returns {(entry) => Promise<{ repaired: boolean, finalIntegrity?: string, message?: string }>}
 */
function createMuxRepairFn({
  recordingManager,
  legacyBackend,
  spawnImpl = spawn,
  verify = probeRecordingIntegrity,
  stage = null,
  timeoutMs = 10 * 60 * 1000,
} = {}) {
  const backendFor = async (entry) => {
    if (entry.storage && entry.storage.destination
        && recordingManager && typeof recordingManager._backendForStorageSnapshot === 'function') {
      return recordingManager._backendForStorageSnapshot(entry.arn, entry.storage);
    }
    if (typeof legacyBackend === 'function') return legacyBackend(entry);
    throw new Error('no storage backend for this entry');
  };

  return async function muxRepair(entry) {
    if (!entry || !entry.s3Key || (!entry.localPath && !entry.storage)) {
      return { repaired: false, message: 'malformed entry' };
    }
    const st = stage || getStage();
    const local = !!entry.localPath && fs.existsSync(entry.localPath);
    const fromStorage = !local && !!(entry.storage && entry.storage.destination === 's3');
    if (!local && !fromStorage) return { repaired: false, message: 'local file missing' };

    let backend = null;
    let staged = null;
    let work = null;
    let repairedPath = null;
    // Keep local-media release away from the file while it is re-muxed.
    const unpin = pinRecording(entry.recordingId);
    try {
      let source = entry.localPath;
      if (fromStorage) {
        backend = await backendFor(entry);
        staged = await st.acquire({ backend, key: entry.s3Key });
        source = staged.path;
        work = await st.workDir('repair');
        repairedPath = path.join(work.path, path.posix.basename(entry.s3Key).replace(/\.mp4$/, '') + '.repaired.mp4');
        log.info({ arn: entry.arn, recordingId: entry.recordingId, legId: entry.legId, key: entry.s3Key },
          'mux-repair source not on this pod — repairing a copy fetched from storage');
      } else {
        // Same directory as the original, so the final rename is atomic.
        repairedPath = path.join(path.dirname(source), `${path.basename(source, '.mp4')}.repaired.mp4`);
      }

      await _remux(spawnImpl, source, repairedPath, timeoutMs);
      const v = await verify(repairedPath);
      if (!v || !v.ok) {
        return { repaired: false, message: `verify failed: ${(v && (v.stderr || v.spawnError)) || 'unknown'}` };
      }
      if (!backend) backend = await backendFor(entry);
      const size = fs.statSync(repairedPath).size;
      await backend.putFile(entry.s3Key, repairedPath, 'video/mp4');
      if (local) {
        fs.renameSync(repairedPath, entry.localPath);
        repairedPath = null;
      }
      unpin(); // done with the files; the integrity update may release them
      if (recordingManager && typeof recordingManager.markRecordingIntegrity === 'function') {
        try {
          await recordingManager.markRecordingIntegrity(entry.arn, entry.recordingId, 'ok', {
            legId: entry.legId || null, s3Key: entry.s3Key, size,
          });
        } catch (_) { /* the upload landed; the record catches up on the next update */ }
      }
      return { repaired: true, finalIntegrity: 'ok' };
    } finally {
      unpin();
      if (repairedPath) { try { fs.unlinkSync(repairedPath); } catch (_) {} }
      if (staged) staged.release();
      if (work) await work.release();
    }
  };
}

module.exports = { createMuxRepairFn };
