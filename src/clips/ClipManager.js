const log = require('../log').child({ subsystem: 'clips' });
const path = require('path');
const fsp = require('fs').promises;
const crypto = require('crypto');
const { spawn } = require('child_process');
const { StoredMediaStage, getStage, pinRecording } = require('../recording/storedMediaStage');

/**
 * ClipManager: cut a VOD clip out of a finished recording.
 *
 *   createClip(arn, { recordingId, startSeconds, endSeconds, accurate?, name? })
 *     1. finds the recording in the channel's recordings list and picks its
 *        playable file: the composed grid (`composedSegment`) when there is
 *        one, else the single-file recording (`segments[0]`). A per-peer
 *        recording without a composed output is refused;
 *     2. reads that file from the recording directory on this pod's disk
 *        (pinned for the duration, so local-media release does not delete
 *        it mid-cut), or fetches it from the recording's storage backend
 *        into the scratch stage when it is not here (src/recording/
 *        storedMediaStage.js: one copy per object shared by concurrent
 *        readers, bounded by RECORDING_STAGE_MAX_BYTES);
 *     3. ffmpeg cuts [startSeconds, endSeconds): stream copy by default
 *        (fast; the cut starts at the keyframe at or before startSeconds),
 *        or a frame-accurate H.264/AAC re-encode with `accurate: true`;
 *     4. uploads the clip with `putFile` to the recording's storage backend
 *        under `clips/<channel>/<clipId>.mp4` (outside the recording's own
 *        prefix, so recording GC does not take clips with it);
 *     5. stores the clip record in Redis (`clip:<arn>:<clipId>` JSON, plus
 *        the `clips:<arn>` sorted set by creation time).
 *   listClips / getClip / openClipStream / deleteClip.
 *
 * Work happens in a fresh directory under the stage's per-process scratch
 * directory, removed in every outcome and, after a crash, when the next
 * process starts. ffmpeg and ffprobe run with a timeout and their spawn errors are
 * handled. At most one clip per channel is cut at a time (cluster-wide
 * through `coordination.lock` when one exists; a lock backend that is down
 * means the clip is refused, never cut unlocked) and at most
 * `maxConcurrency` per pod.
 *
 * Errors carry `code` and an HTTP `status` for the route.
 */

const RECORDING_ID_RE = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}$/;
const CLIP_ID_RE = /^clip_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_NAME_LENGTH = 128;
// ffprobe's container duration and the cut points are both rounded; allow
// an end offset this far past the probed end.
const DURATION_TOLERANCE_SECONDS = 0.1;

function clipError(message, code, status) {
  const err = new Error(message);
  err.code = code;
  err.status = status;
  return err;
}

function envInt(name, fallback) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function arnSafe(arn) {
  return String(arn).replace(/[^a-zA-Z0-9._-]/g, '_');
}

function isRecordingId(id) {
  return typeof id === 'string' && RECORDING_ID_RE.test(id);
}

function isClipId(id) {
  return typeof id === 'string' && CLIP_ID_RE.test(id);
}

/**
 * Run a process to completion. Resolves { stdout, stderr }; rejects with
 * FFMPEG_UNAVAILABLE (could not start), FFMPEG_TIMEOUT or FFMPEG_FAILED.
 */
function runProcess(spawnImpl, cmd, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    const settle = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    let child;
    try {
      child = spawnImpl(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (err) {
      reject(clipError(`${cmd} could not be started: ${err.message}`, 'FFMPEG_UNAVAILABLE', 503));
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch (_) { /* already gone */ }
    }, timeoutMs);
    if (child.stdout) {
      child.stdout.on('error', () => {});
      child.stdout.on('data', (d) => { if (stdout.length < 65536) stdout += d.toString(); });
    }
    if (child.stderr) {
      child.stderr.on('error', () => {});
      child.stderr.on('data', (d) => { stderr = (stderr + d.toString()).slice(-4096); });
    }
    child.on('error', (err) => {
      settle(reject, clipError(`${cmd} could not be started: ${err.message}`, 'FFMPEG_UNAVAILABLE', 503));
    });
    child.on('close', (code, signal) => {
      if (timedOut) {
        settle(reject, clipError(`${cmd} did not finish within ${timeoutMs} ms`, 'FFMPEG_TIMEOUT', 504));
      } else if (code !== 0) {
        const tail = stderr.trim().split('\n').slice(-3).join(' | ');
        settle(reject, clipError(`${cmd} failed (${signal || `exit ${code}`}): ${tail}`, 'FFMPEG_FAILED', 500));
      } else {
        settle(resolve, { stdout, stderr });
      }
    });
  });
}

class ClipManager {
  /**
   * @param {object} config
   * @param {object} config.channelStore      - `.get(arn)`
   * @param {object} config.recordingManager  - `.listRecordings(arn)`,
   *        `._backendForRecord(arn, record)`, `.outputDir`
   * @param {object} config.redis             - RedisMeshState: `{ client, connected }`
   * @param {object|function} [config.coordination] - coordination façade, or
   *        a function returning it (it is built after the clip manager)
   * @param {string} [config.nodeId]
   * @param {string} [config.tempDir]  - scratch root (default: the shared stage, RECORDING_STAGE_DIR)
   * @param {object} [config.stage]    - StoredMediaStage (tests)
   * @param {number} [config.maxDurationSeconds]  - CLIP_MAX_DURATION_SECONDS, default 60
   * @param {number} [config.maxConcurrency]      - CLIP_MAX_CONCURRENCY per pod, default 2
   * @param {number} [config.timeoutMs]           - CLIP_FFMPEG_TIMEOUT_MS per step, default 120000
   * @param {function} [config.spawnImpl]         - child_process.spawn (tests)
   */
  constructor(config = {}) {
    this.channelStore = config.channelStore;
    this.recordingManager = config.recordingManager;
    this.redis = config.redis;
    this._coordination = config.coordination || null;
    this.nodeId = config.nodeId || process.env.NODE_ID || null;
    this.tempDir = config.tempDir || null;
    this._stage = config.stage || (config.tempDir ? new StoredMediaStage({ root: config.tempDir }) : null);
    this.maxDurationSeconds = config.maxDurationSeconds || envInt('CLIP_MAX_DURATION_SECONDS', 60);
    this.maxConcurrency = config.maxConcurrency || envInt('CLIP_MAX_CONCURRENCY', 2);
    this.timeoutMs = config.timeoutMs || envInt('CLIP_FFMPEG_TIMEOUT_MS', 120000);
    this.spawnImpl = config.spawnImpl || spawn;
    this._active = 0;
    this._activeChannels = new Set();
  }

  get coordination() {
    return typeof this._coordination === 'function' ? this._coordination() : this._coordination;
  }

  _redisClient() {
    const r = this.redis;
    if (!r || !r.client || r.connected === false) {
      throw clipError('clip store (Redis) is not available', 'STORE_UNAVAILABLE', 503);
    }
    return r.client;
  }

  _validateCreate(input) {
    const { recordingId, startSeconds, endSeconds, accurate, name } = input || {};
    if (!isRecordingId(recordingId)) {
      throw clipError('recordingId must be a recording id', 'INVALID_INPUT', 400);
    }
    if (typeof startSeconds !== 'number' || typeof endSeconds !== 'number'
      || !Number.isFinite(startSeconds) || !Number.isFinite(endSeconds)) {
      throw clipError('startSeconds and endSeconds must be numbers', 'INVALID_INPUT', 400);
    }
    if (startSeconds < 0) throw clipError('startSeconds must be >= 0', 'INVALID_RANGE', 400);
    if (endSeconds <= startSeconds) throw clipError('endSeconds must be after startSeconds', 'INVALID_RANGE', 400);
    if (endSeconds - startSeconds > this.maxDurationSeconds) {
      throw clipError(`a clip can be at most ${this.maxDurationSeconds} seconds long`, 'DURATION_TOO_LONG', 400);
    }
    if (accurate !== undefined && typeof accurate !== 'boolean') {
      throw clipError('accurate must be a boolean', 'INVALID_INPUT', 400);
    }
    if (name !== undefined && (typeof name !== 'string' || name.length > MAX_NAME_LENGTH)) {
      throw clipError(`name must be a string of at most ${MAX_NAME_LENGTH} characters`, 'INVALID_INPUT', 400);
    }
    return { recordingId, startSeconds, endSeconds, accurate: accurate === true, name };
  }

  /**
   * The file a clip is cut from: { key, localPath, kind }. Throws
   * NOT_CLIPPABLE (409) for a recording that has no single playable file.
   */
  _sourceFor(rec) {
    const recDir = typeof rec.path === 'string' && rec.path ? path.resolve(rec.path) : null;
    const root = this.recordingManager && this.recordingManager.outputDir
      ? path.resolve(this.recordingManager.outputDir) : null;
    // Only read local files from inside the recordings root.
    const localDir = recDir && (!root || recDir.startsWith(root + path.sep)) ? recDir : null;
    const composed = rec.composedSegment;
    if (composed && typeof composed.key === 'string' && composed.key) {
      return { kind: 'composed', key: composed.key, size: composed.size, localPath: localDir && path.join(localDir, 'composed.mp4') };
    }
    if (Array.isArray(rec.tracks) && rec.tracks.length > 0) {
      throw clipError(
        `recording is per-participant and has no composed output (composeStatus: ${rec.composeStatus || 'none'}); compose it first`,
        'NOT_CLIPPABLE', 409);
    }
    const segs = Array.isArray(rec.segments) ? rec.segments.filter((s) => s && typeof s.key === 'string' && s.key) : [];
    if (segs.length === 1) {
      return { kind: 'recording', key: segs[0].key, size: segs[0].size, localPath: localDir && path.join(localDir, path.basename(segs[0].key)) };
    }
    if (segs.length === 0) throw clipError('recording has no stored media', 'NOT_CLIPPABLE', 409);
    throw clipError('recording is split into several files; clips need a single-file recording', 'NOT_CLIPPABLE', 409);
  }

  async _backend(arn, rec) {
    const rm = this.recordingManager;
    if (!rm || typeof rm._backendForRecord !== 'function') return null;
    try { return await rm._backendForRecord(arn, rec); } catch (err) {
      log.warn({ arn, recordingId: rec && rec.recordingId, err: err.message }, 'clip: storage backend unavailable');
      return null;
    }
  }

  async _acquire(arn) {
    if (this._activeChannels.has(arn)) {
      throw clipError('a clip is already being cut for this channel', 'CLIP_IN_PROGRESS', 409);
    }
    if (this._active >= this.maxConcurrency) {
      throw clipError('too many clips are being cut on this node; retry shortly', 'BUSY', 429);
    }
    // Reserve the local slot before awaiting the cluster lock, so two calls
    // on this pod cannot both pass the check above.
    this._activeChannels.add(arn);
    this._active += 1;
    const releaseLocal = () => {
      this._activeChannels.delete(arn);
      this._active -= 1;
    };
    let handle = null;
    const coord = this.coordination;
    const lock = coord && coord.lock;
    if (lock && typeof lock.isAvailable === 'function' && lock.isAvailable()) {
      try {
        handle = await lock.tryAcquire(`clip:${arn}`, { ttlMs: 30000 });
      } catch (err) {
        releaseLocal();
        // LOCK_UNAVAILABLE (Redis down) or any other lock failure: without
        // the lock another pod may be cutting the same channel, so refuse.
        throw clipError(`clip lock unavailable: ${err.message}`, 'LOCK_UNAVAILABLE', 503);
      }
      if (!handle) {
        releaseLocal();
        throw clipError('a clip is already being cut for this channel', 'CLIP_IN_PROGRESS', 409);
      }
    }
    return async () => {
      releaseLocal();
      if (handle) {
        try { await lock.release(handle); } catch (err) {
          log.warn({ arn, err: err.message }, 'clip lock release failed');
        }
      }
    };
  }

  async _probeDurationSeconds(file) {
    const { stdout } = await runProcess(this.spawnImpl, 'ffprobe',
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', file],
      this.timeoutMs);
    const d = parseFloat(stdout.trim());
    if (!Number.isFinite(d) || d <= 0) {
      throw clipError('source media has no readable duration', 'SOURCE_UNREADABLE', 422);
    }
    return d;
  }

  get stage() {
    return this._stage || getStage();
  }

  /**
   * A readable local path for the clip source: { path, release }. The local
   * recording file when it is here (the recording is pinned until release),
   * else a staged copy of the stored object.
   */
  async _openSource(arn, rec, source) {
    if (source.localPath) {
      const unpin = pinRecording(rec.recordingId);
      try {
        const st = await fsp.stat(source.localPath);
        if (st.isFile() && st.size > 0) return { path: source.localPath, release: unpin };
      } catch (_) { /* not on this pod: fetch from storage */ }
      unpin();
    }
    const backend = await this._backend(arn, rec);
    if (!backend || typeof backend.getReadStream !== 'function') {
      throw clipError('recording media is not on this node and its storage cannot be read', 'SOURCE_UNAVAILABLE', 409);
    }
    try {
      return await this.stage.acquire({ backend, key: source.key, size: source.size });
    } catch (err) {
      if (err.code === 'STAGE_FULL') {
        throw clipError(`recording media cannot be fetched right now: ${err.message}`, 'BUSY', 429);
      }
      const where = rec.nodeId && rec.nodeId !== this.nodeId ? ` (recorded on node ${rec.nodeId})` : '';
      const e = clipError(`recording media could not be read from storage${where}: ${err.message}`, 'SOURCE_UNAVAILABLE', 409);
      if (rec.nodeId) e.nodeId = rec.nodeId;
      throw e;
    }
  }

  _trimArgs(src, out, { startSeconds, endSeconds, accurate }) {
    const ss = startSeconds.toFixed(3);
    const t = (endSeconds - startSeconds).toFixed(3);
    const common = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-ss', ss, '-i', src, '-t', t,
      '-map', '0:v?', '-map', '0:a?'];
    const codec = accurate
      // Input seeking while transcoding is frame-accurate.
      ? ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k']
      // Stream copy starts at the keyframe at or before -ss.
      : ['-c', 'copy', '-avoid_negative_ts', 'make_zero'];
    return [...common, ...codec, '-movflags', '+faststart', '-f', 'mp4', '-y', out];
  }

  /**
   * Cut a clip from a recording. See the class comment.
   * @returns {Promise<object>} the stored clip record
   */
  async createClip(arn, input) {
    const req = this._validateCreate(input);
    const client = this._redisClient();
    const channel = await this.channelStore.get(arn);
    if (!channel) throw clipError('channel not found', 'CHANNEL_NOT_FOUND', 404);
    if (!this.recordingManager || typeof this.recordingManager.listRecordings !== 'function') {
      throw clipError('recordings are not available on this node', 'RECORDINGS_UNAVAILABLE', 503);
    }
    const rec = (await this.recordingManager.listRecordings(arn)).find((r) => r && r.recordingId === req.recordingId);
    if (!rec) throw clipError('recording not found', 'RECORDING_NOT_FOUND', 404);
    const source = this._sourceFor(rec);
    // Cheap check before any media is read: the recorded duration is
    // wall-clock, so allow a little slack; the probe below is exact.
    if (Number.isFinite(rec.durationMs) && rec.durationMs > 0 && req.startSeconds >= rec.durationMs / 1000) {
      throw clipError(`startSeconds is past the end of the recording (${(rec.durationMs / 1000).toFixed(1)} s)`, 'OUT_OF_RANGE', 400);
    }

    const release = await this._acquire(arn);
    let work = null;
    let opened = null;
    try {
      work = await this.stage.workDir('clip');
      const workDir = work.path;
      opened = await this._openSource(arn, rec, source);
      const src = opened.path;
      const sourceSeconds = await this._probeDurationSeconds(src);
      if (req.endSeconds > sourceSeconds + DURATION_TOLERANCE_SECONDS) {
        throw clipError(`endSeconds is past the end of the recording (${sourceSeconds.toFixed(3)} s)`, 'OUT_OF_RANGE', 400);
      }
      const out = path.join(workDir, 'clip.mp4');
      await runProcess(this.spawnImpl, 'ffmpeg', this._trimArgs(src, out, req), this.timeoutMs);
      const st = await fsp.stat(out).catch(() => null);
      if (!st || st.size === 0) throw clipError('ffmpeg produced no output', 'FFMPEG_FAILED', 500);
      const durationSeconds = await this._probeDurationSeconds(out);

      const backend = await this._backend(arn, rec);
      if (!backend || typeof backend.putFile !== 'function') {
        throw clipError('the recording\'s storage backend is not available', 'STORAGE_UNAVAILABLE', 503);
      }
      const clipId = `clip_${crypto.randomUUID()}`;
      const storageKey = `clips/${arnSafe(arn)}/${clipId}.mp4`;
      const put = await backend.putFile(storageKey, out, 'video/mp4');
      const now = new Date();
      const clip = {
        clipId,
        arn,
        recordingId: rec.recordingId,
        name: req.name || null,
        source: source.kind,
        startSeconds: req.startSeconds,
        endSeconds: req.endSeconds,
        durationSeconds: Math.round(durationSeconds * 1000) / 1000,
        mode: req.accurate ? 'accurate' : 'copy',
        sizeBytes: (put && put.size) || st.size,
        storageKey,
        destination: (rec._storage && rec._storage.destination) || rec.destination || 'local',
        storage: rec._storage || null,
        nodeId: this.nodeId,
        createdAt: now.toISOString(),
      };
      try {
        await client.set(`clip:${arn}:${clipId}`, JSON.stringify(clip));
        await client.zAdd(`clips:${arn}`, { score: now.getTime(), value: clipId });
      } catch (err) {
        try { await backend.delete(storageKey); } catch (_) { /* best effort */ }
        try { await client.del(`clip:${arn}:${clipId}`); } catch (_) { /* best effort */ }
        throw clipError(`clip could not be saved: ${err.message}`, 'STORE_UNAVAILABLE', 503);
      }
      log.info({ arn, clipId, recordingId: rec.recordingId, mode: clip.mode, durationSeconds: clip.durationSeconds }, 'clip created');
      return clip;
    } finally {
      if (opened) opened.release();
      if (work) await work.release();
      await release();
    }
  }

  /** Clips of a channel, newest first. */
  async listClips(arn) {
    const client = this._redisClient();
    const ids = await client.zRange(`clips:${arn}`, 0, -1);
    if (!ids || ids.length === 0) return [];
    const raws = await client.mGet(ids.map((id) => `clip:${arn}:${id}`));
    const clips = [];
    const missing = [];
    ids.forEach((id, i) => {
      try {
        const c = raws[i] ? JSON.parse(raws[i]) : null;
        if (c && c.clipId) clips.push(c); else missing.push(id);
      } catch (_) { missing.push(id); }
    });
    if (missing.length) await client.zRem(`clips:${arn}`, missing).catch(() => {});
    return clips.sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
  }

  /** One clip record, or null (also for an id that is not a clip id). */
  async getClip(arn, clipId) {
    if (!isClipId(clipId)) return null;
    const raw = await this._redisClient().get(`clip:${arn}:${clipId}`);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch (_) { return null; }
  }

  async _clipBackend(arn, clip) {
    return this._backend(arn, { recordingId: clip.recordingId, destination: clip.destination, _storage: clip.storage });
  }

  // A clip on local storage lives on the disk of the pod that cut it.
  _assertReachable(clip) {
    if (clip.destination === 'local' && clip.nodeId && this.nodeId && clip.nodeId !== this.nodeId) {
      const err = clipError(`clip is stored on node ${clip.nodeId}`, 'CLIP_ON_OTHER_NODE', 409);
      err.nodeId = clip.nodeId;
      throw err;
    }
  }

  /**
   * Readable stream of the clip's media: { clip, stream } or null when the
   * clip does not exist.
   */
  async openClipStream(arn, clipId) {
    const clip = await this.getClip(arn, clipId);
    if (!clip) return null;
    this._assertReachable(clip);
    const backend = await this._clipBackend(arn, clip);
    if (!backend || typeof backend.getReadStream !== 'function') {
      throw clipError('the clip\'s storage backend is not available', 'STORAGE_UNAVAILABLE', 503);
    }
    const stream = await backend.getReadStream(clip.storageKey);
    return { clip, stream };
  }

  /** Delete the clip's media and record. False when there is no such clip. */
  async deleteClip(arn, clipId) {
    const clip = await this.getClip(arn, clipId);
    if (!clip) return false;
    this._assertReachable(clip);
    const backend = await this._clipBackend(arn, clip);
    if (!backend || typeof backend.delete !== 'function') {
      throw clipError('the clip\'s storage backend is not available', 'STORAGE_UNAVAILABLE', 503);
    }
    await backend.delete(clip.storageKey);
    const client = this._redisClient();
    await client.del(`clip:${arn}:${clipId}`);
    await client.zRem(`clips:${arn}`, clipId);
    log.info({ arn, clipId }, 'clip deleted');
    return true;
  }
}

module.exports = ClipManager;
module.exports.isClipId = isClipId;
module.exports._internal = { runProcess, RECORDING_ID_RE, CLIP_ID_RE };
