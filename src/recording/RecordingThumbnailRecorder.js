'use strict';

// Interval thumbnails for active recordings (IVS thumbnailConfiguration,
// recordingMode INTERVAL). See ./thumbnailConfiguration.js for the
// configuration and the storage layout.
//
// Frame source. The channel's live snapshot pipeline (ThumbnailManager: one
// consumer → ffmpeg writing a single overwriting JPEG) is reused; this module
// never decodes the stream itself. Each recording registers a capture demand,
// which keeps that pipeline running at least as often as the recording's
// interval even when the channel's live thumbnails are off. For a per-peer
// recording the pipeline follows one participant: the first video producer
// in the room (earliest publisher still present, or a mesh-piped one), and
// the next one when that producer closes. There is no active-speaker source.
//
// Per recording, every tick (1 s):
//   - at most one capture in flight; when its slot comes up while the
//     previous capture or upload is still running, the slot is skipped
//     (counted, never queued);
//   - a capture uses a frame written after the recording started and after
//     the previous capture's frame; while none exists it waits, and a slot
//     that passes with no usable frame is skipped;
//   - the frame is scaled down to the configured resolution with a one-shot
//     ffmpeg on the still image (bounded pod-wide by
//     RECORDING_THUMBNAIL_MAX_CONCURRENT_ENCODES, timed out), or stored as is;
//   - it is written to <recording dir>/media/.capture.jpg, stored under each
//     configured key with the recording's own storage backend, then deleted.
//     A local destination's backend copies it into <recording dir>/media/...;
//     for S3 nothing stays on disk.
// Failures never touch the recording: they are counted in
// sfu_recording_interval_thumbnails_total and logged on the 1st, 2nd, 4th,
// 8th ... failure of each recording.
//
// RecordingManager.stopRecording calls finalize(session), which waits for an
// in-flight capture (bounded), drops the capture demand and returns the
// summary stored on the recording record as `intervalThumbnails`.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const log = require('../log').child({ subsystem: 'recording-thumbnails' });
const {
  effectiveThumbnailConfiguration,
  targetHeight,
  thumbnailKeyPrefix,
  sequentialThumbnailKey,
  latestThumbnailKey,
} = require('./thumbnailConfiguration');

const CAPTURE_FILE = '.capture.jpg';
const CAPTURE_SOURCE_FILE = '.capture-source.jpg';
const DEFAULT_TICK_MS = 1000;
const DEFAULT_ENCODE_TIMEOUT_MS = 5000;
const DEFAULT_FINALIZE_WAIT_MS = 10000;
// A state whose recording left activeRecordings without a finalize (a
// stopRecording that threw before reaching it) is dropped after this long.
const ORPHAN_STATE_MS = 60000;

const OUTCOMES = ['stored', 'skipped', 'failed'];
const REASONS = ['none', 'busy', 'no_source', 'no_frame', 'encode', 'upload'];

let _counter = null;
function counter() {
  if (_counter) return _counter;
  try {
    const promClient = require('../observability/_promClientStub');
    const { register } = require('../observability/metrics');
    _counter = (register && register.getSingleMetric && register.getSingleMetric('sfu_recording_interval_thumbnails_total'))
      || new promClient.Counter({
        name: 'sfu_recording_interval_thumbnails_total',
        help: 'Recording interval thumbnails by outcome: stored, skipped (a slot passed with the previous capture still running, or with no usable frame), failed (encode or upload error). reason names the cause.',
        labelNames: ['outcome', 'reason'],
        registers: [register],
      });
  } catch (_) {
    _counter = { inc() {} };
  }
  return _counter;
}

function countOutcome(outcome, reason) {
  if (!OUTCOMES.includes(outcome) || !REASONS.includes(reason)) return;
  try { counter().inc({ outcome, reason }); } catch (_) { /* metrics are best-effort */ }
}

function envInt(name, fallback, { min = 1 } = {}) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n >= min ? n : fallback;
}

/**
 * Size of a complete baseline/progressive JPEG: { width, height }, or null
 * when the buffer is not a whole JPEG (no SOI, or no EOI — a frame ffmpeg is
 * still writing). width/height are null when no SOF segment was found.
 */
function jpegInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  if (buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  if (buf[buf.length - 2] !== 0xFF || buf[buf.length - 1] !== 0xD9) return null;
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xFF) break;
    const marker = buf[i + 1];
    if (marker === 0xFF) { i += 1; continue; }
    if (marker === 0x01 || (marker >= 0xD0 && marker <= 0xD8)) { i += 2; continue; }
    if (marker === 0xD9 || marker === 0xDA) break;
    const len = buf.readUInt16BE(i + 2);
    const isSof = marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;
    if (isSof && i + 9 <= buf.length) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    if (len < 2) break;
    i += 2 + len;
  }
  return { width: null, height: null };
}

class RecordingThumbnailRecorder {
  /**
   * @param {object} opts
   * @param {object} opts.thumbnailManager  acquireCapture / releaseCapture /
   *                                        ensureChannel / latestFrame
   * @param {object} [opts.recordingManager]  activeRecordings; or bind() later
   * @param {Function} [opts.spawnImpl]     test seam; child_process.spawn
   * @param {Function} [opts.now]           test seam; Date.now
   * @param {object}  [opts.fsImpl]         test seam; node:fs
   */
  constructor({
    thumbnailManager,
    recordingManager = null,
    spawnImpl = spawn,
    now = () => Date.now(),
    fsImpl = fs,
    ffmpegBin = process.env.FFMPEG_BIN || 'ffmpeg',
    tickMs = DEFAULT_TICK_MS,
    encodeTimeoutMs = DEFAULT_ENCODE_TIMEOUT_MS,
    finalizeWaitMs = DEFAULT_FINALIZE_WAIT_MS,
    maxConcurrentEncodes = envInt('RECORDING_THUMBNAIL_MAX_CONCURRENT_ENCODES', 2),
  } = {}) {
    if (!thumbnailManager) throw new Error('RecordingThumbnailRecorder requires thumbnailManager');
    this.thumbnailManager = thumbnailManager;
    this.recordingManager = recordingManager;
    this.spawnImpl = spawnImpl;
    this.now = now;
    this.fs = fsImpl;
    this.ffmpegBin = ffmpegBin;
    this.tickMs = tickMs;
    this.encodeTimeoutMs = encodeTimeoutMs;
    this.finalizeWaitMs = finalizeWaitMs;
    this.maxConcurrentEncodes = maxConcurrentEncodes;
    this._encodesInFlight = 0;
    // recordingId -> state (see _createState); { disabled: true } for a
    // recording that records no interval thumbnails.
    this.states = new Map();
    this._timer = null;
    this._ticking = false;
  }

  bind(recordingManager) {
    this.recordingManager = recordingManager;
    return this;
  }

  start() {
    if (this._timer) return;
    this._timer = setInterval(() => { this.tick().catch(() => {}); }, this.tickMs);
    if (typeof this._timer.unref === 'function') this._timer.unref();
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
  }

  _createState(arn, session, cfg) {
    const startedAtMs = session.startedAt instanceof Date
      ? session.startedAt.getTime()
      : (Date.parse(session.startedAt) || this.now());
    const st = {
      arn,
      recordingId: session.recordingId,
      segDir: session.segDir,
      backend: session.backend,
      destination: (session.config && session.config.destination) || 'local',
      config: cfg,
      intervalMs: cfg.targetIntervalSeconds * 1000,
      keyPrefix: thumbnailKeyPrefix(arn, session.recordingId),
      perPeer: Array.isArray(session.legSessions),
      count: 0,
      lastSequentialKey: null,
      latestStored: false,
      latestHeightPx: null,
      firstCapturedAt: null,
      lastCapturedAt: null,
      failedCount: 0,
      skippedCount: 0,
      // Frames older than the recording are a previous stream's.
      lastSourceMtimeMs: startedAtMs - 1,
      nextDueAt: startedAtMs,
      inFlight: null,
      goneSince: null,
    };
    try { this.thumbnailManager.acquireCapture(arn, st.recordingId, cfg.targetIntervalSeconds); }
    catch (err) { log.warn({ arn, recordingId: st.recordingId, err: err.message }, 'thumbnail capture demand failed'); }
    log.info({ arn, recordingId: st.recordingId, intervalSeconds: cfg.targetIntervalSeconds,
      storage: cfg.storage, resolution: cfg.resolution || null }, 'recording interval thumbnails on');
    return st;
  }

  /** One pass over the active recordings. Never throws. */
  async tick() {
    if (this._ticking || !this.recordingManager) return;
    this._ticking = true;
    try {
      const now = this.now();
      const live = new Set();
      for (const [arn, session] of this.recordingManager.activeRecordings || []) {
        if (!session || !session.recordingId || session._stopping) continue;
        live.add(session.recordingId);
        let st = this.states.get(session.recordingId);
        if (!st) {
          const cfg = effectiveThumbnailConfiguration(session.config);
          st = cfg.recordingMode === 'INTERVAL' && session.segDir && session.backend
            ? this._createState(arn, session, cfg)
            : { disabled: true, arn, recordingId: session.recordingId, goneSince: null };
          this.states.set(session.recordingId, st);
        }
        st.goneSince = null;
        if (st.disabled || now < st.nextDueAt) continue;
        if (st.inFlight) {
          // The slot is due and the previous capture/upload still runs:
          // skip this slot rather than queue another capture behind it.
          this._skip(st, 'busy');
          continue;
        }
        st.inFlight = this._capture(st)
          .catch((err) => this._fail(st, 'upload', err))
          .finally(() => { st.inFlight = null; });
      }
      for (const [id, st] of this.states) {
        if (live.has(id) || st.finalizing) continue;
        if (st.goneSince == null) { st.goneSince = now; continue; }
        if (now - st.goneSince >= ORPHAN_STATE_MS && !st.inFlight) {
          this.states.delete(id);
          if (!st.disabled) this._release(st);
        }
      }
    } catch (err) {
      log.warn({ err: err && err.message }, 'recording thumbnail tick failed');
    } finally {
      this._ticking = false;
    }
  }

  _skip(st, reason) {
    st.skippedCount += 1;
    st.nextDueAt += st.intervalMs;
    // Never fall more than one slot behind the clock.
    const now = this.now();
    if (st.nextDueAt <= now) st.nextDueAt = now + st.intervalMs;
    countOutcome('skipped', reason);
  }

  _fail(st, reason, err) {
    st.failedCount += 1;
    countOutcome('failed', reason);
    const n = st.failedCount;
    if ((n & (n - 1)) === 0) {
      log.warn({ arn: st.arn, recordingId: st.recordingId, reason, failures: n, err: err && err.message },
        'recording interval thumbnail failed');
    }
  }

  // A slot with no usable frame waits for one until the slot is over.
  _waitOrSkip(st, reason) {
    if (this.now() - st.nextDueAt >= st.intervalMs) this._skip(st, reason);
  }

  async _capture(st) {
    const tm = this.thumbnailManager;
    let source;
    try { source = await tm.ensureChannel(st.arn); }
    catch (_) { source = null; }
    if (!source) return this._waitOrSkip(st, 'no_source');
    const frame = tm.latestFrame(st.arn);
    if (!frame || !(frame.mtimeMs > st.lastSourceMtimeMs)) return this._waitOrSkip(st, 'no_frame');
    let buf;
    try { buf = await this.fs.promises.readFile(frame.path); }
    catch (_) { return this._waitOrSkip(st, 'no_frame'); }
    const info = jpegInfo(buf);
    if (!info) return this._waitOrSkip(st, 'no_frame'); // still being written

    // This slot is taken now, whatever happens to the encode or upload.
    const slotAt = this.now();
    st.lastSourceMtimeMs = frame.mtimeMs;
    // Keep the cadence of the slots; after falling behind, restart it here.
    const next = st.nextDueAt + st.intervalMs;
    st.nextDueAt = next > slotAt ? next : slotAt + st.intervalMs;

    const mediaDir = path.join(st.segDir, 'media');
    const capturePath = path.join(mediaDir, CAPTURE_FILE);
    let heightPx = info.height;
    try {
      this.fs.mkdirSync(mediaDir, { recursive: true });
      const want = targetHeight(st.config.resolution);
      if (want && info.height && info.height > want) {
        if (this._encodesInFlight >= this.maxConcurrentEncodes) {
          st.skippedCount += 1;
          countOutcome('skipped', 'busy');
          return null;
        }
        const sourcePath = path.join(mediaDir, CAPTURE_SOURCE_FILE);
        this.fs.writeFileSync(sourcePath, buf);
        try {
          await this._scale(sourcePath, capturePath, want);
        } catch (err) {
          this._fail(st, 'encode', err);
          return null;
        } finally {
          try { this.fs.unlinkSync(sourcePath); } catch (_) {}
        }
        const scaled = jpegInfo(this.fs.readFileSync(capturePath));
        if (!scaled) { this._fail(st, 'encode', new Error('scaled thumbnail is not a JPEG')); return null; }
        heightPx = scaled.height;
      } else {
        this.fs.writeFileSync(capturePath, buf);
      }
      return await this._store(st, capturePath, heightPx, slotAt);
    } finally {
      try { this.fs.unlinkSync(capturePath); } catch (_) {}
    }
  }

  async _store(st, capturePath, heightPx, slotAt) {
    const storage = st.config.storage;
    let stored = false;
    let failure = null;
    if (storage.includes('SEQUENTIAL')) {
      const key = sequentialThumbnailKey(st.keyPrefix, st.count);
      try {
        await st.backend.putFile(key, capturePath, 'image/jpeg');
        // The index advances only once stored, so the sequence has no gaps
        // and a reader can name every key from the count.
        st.count += 1;
        st.lastSequentialKey = key;
        stored = true;
      } catch (err) { failure = err; }
    }
    if (storage.includes('LATEST')) {
      try {
        await st.backend.putFile(latestThumbnailKey(st.keyPrefix), capturePath, 'image/jpeg');
        st.latestStored = true;
        stored = true;
      } catch (err) { failure = failure || err; }
    }
    if (failure) this._fail(st, 'upload', failure);
    if (stored) {
      const at = new Date(slotAt).toISOString();
      if (!st.firstCapturedAt) st.firstCapturedAt = at;
      st.lastCapturedAt = at;
      if (heightPx) st.latestHeightPx = heightPx;
      countOutcome('stored', 'none');
    }
    return stored;
  }

  // One-shot downscale of a still JPEG. Rejects on a non-zero exit, a spawn
  // error or the timeout (the child is killed).
  _scale(input, output, height) {
    this._encodesInFlight += 1;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = (err) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this._encodesInFlight -= 1;
        if (err) reject(err); else resolve();
      };
      let proc;
      try {
        proc = this.spawnImpl(this.ffmpegBin, [
          '-loglevel', 'error', '-y',
          '-i', input,
          '-vf', `scale=-2:${height}`,
          '-frames:v', '1', '-q:v', '4',
          output,
        ], { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (err) {
        finish(err);
        return;
      }
      const timer = setTimeout(() => {
        try { proc.kill('SIGKILL'); } catch (_) {}
        finish(new Error(`thumbnail scale timed out after ${this.encodeTimeoutMs}ms`));
      }, this.encodeTimeoutMs);
      if (proc.stderr && typeof proc.stderr.on === 'function') proc.stderr.on('data', () => {});
      proc.on('error', (err) => finish(err));
      proc.on('exit', (code) => finish(code === 0 ? null : new Error(`ffmpeg exited ${code}`)));
    });
  }

  _release(st) {
    try { this.thumbnailManager.releaseCapture(st.arn, st.recordingId); } catch (_) {}
  }

  _summary(st) {
    const out = {
      recordingMode: 'INTERVAL',
      targetIntervalSeconds: st.config.targetIntervalSeconds,
      storage: [...st.config.storage],
      resolution: st.config.resolution || null,
      heightPx: st.latestHeightPx,
      keyPrefix: st.keyPrefix,
      count: st.count,
      latestKey: st.latestStored ? latestThumbnailKey(st.keyPrefix) : st.lastSequentialKey,
      firstCapturedAt: st.firstCapturedAt,
      lastCapturedAt: st.lastCapturedAt,
      skippedCount: st.skippedCount,
      failedCount: st.failedCount,
      source: st.perPeer ? 'first-video-publisher' : 'channel',
    };
    return out;
  }

  /**
   * The interval-thumbnail summary of a recording still running on this pod,
   * or null (not running here, or no interval thumbnails).
   */
  liveSummary(recordingId) {
    const st = this.states.get(recordingId);
    return st && !st.disabled ? this._summary(st) : null;
  }

  /**
   * Stop capturing for a recording that is being finalized and return its
   * summary for the record (null when it had no interval thumbnails). Waits
   * up to finalizeWaitMs for a capture in flight. Never throws.
   */
  async finalize(session) {
    const st = session && this.states.get(session.recordingId);
    if (!st) return null;
    st.finalizing = true;
    try {
      if (st.inFlight) {
        let timer;
        await Promise.race([
          st.inFlight,
          new Promise((r) => { timer = setTimeout(r, this.finalizeWaitMs); }),
        ]);
        clearTimeout(timer);
      }
    } catch (_) { /* counted where it failed */ }
    this.states.delete(session.recordingId);
    if (st.disabled) return null;
    this._release(st);
    // Off-pod destinations keep nothing local; the directory only ever held
    // the capture scratch files.
    if (st.destination !== 'local') {
      try { this.fs.rmSync(path.join(st.segDir, 'media'), { recursive: true, force: true }); } catch (_) {}
    }
    const summary = this._summary(st);
    log.info({ arn: st.arn, recordingId: st.recordingId, count: summary.count, latestKey: summary.latestKey,
      skipped: summary.skippedCount, failed: summary.failedCount }, 'recording interval thumbnails done');
    return summary;
  }
}

module.exports = { RecordingThumbnailRecorder, jpegInfo };
