// Per-channel watcher: as ffmpeg writes new HLS .ts segments, drain the
// timed-metadata queue and remux any pending entries' payloads as in-band
// ID3 frames spliced onto the front of the segment. AWS IVS Player binds
// to TEXT_METADATA_CUE specifically on in-band ID3 (DATERANGE doesn't
// trigger that event), so this is the path that lets unmodified
// `@amazon-ivs/player` consumers receive our ad / caption / event
// payloads.
//
// Pipeline:
//   1. fs.watch(segmentDir) for new `seg_NNNNN.ts` files.
//   2. On a new .ts: queue.drainForSegment(arn, now) returns due payloads
//      (and removes them so the playlist-DATERANGE injector won't
//      double-serve).
//   3. If any payloads, write a one-shot `id3-<seg>.bin` containing the
//      ID3v2 frame, then `ffmpeg -i seg.ts -f data -i id3.bin
//      -map 0:v? -map 0:a? -map 1:0 -c copy -muxpreload 0 -muxdelay 0
//      -f mpegts seg-out.ts`. Atomic-rename seg-out.ts over seg.ts.
//
// Operator-facing flag `HLS_INBAND_METADATA_ENABLED=true` flips this on.
// The HLS playlist handler skips DATERANGE injection when the flag is on
// so each payload reaches the consumer exactly once.
//
// Verification gap: the exact ffmpeg recipe to mux ID3 onto an mpegts
// private PID such that hls.js / @amazon-ivs/player's TEXT_METADATA_CUE
// listener fires is fragile across ffmpeg versions. The lifecycle below
// is unit-tested; the wire-format correctness wants a real-cluster smoke
// test (see follow-up filed as hub#XXX in the mark_task_done summary).

'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const log = require('../log').child({ subsystem: 'id3-injector' });

const SEGMENT_RE = /^(seg_\d+|playlist|.*\.tmp)\.(ts|m4s)$/;
const DEBOUNCE_MS = 250;

/**
 * Build a minimal ID3v2.4 buffer containing one TXXX frame per entry.
 * Each TXXX frame carries `description="X-COM-LIVE-VIDEO-PAYLOAD"` and
 * `value=<payload>`. Pure-binary helper, exported for testability.
 */
function buildId3v2(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return null;

  const frames = entries.map((e) => {
    const desc = Buffer.from('X-COM-LIVE-VIDEO-PAYLOAD', 'utf8');
    const value = Buffer.from(String(e.payload || ''), 'utf8');
    // TXXX body: encoding (0x03 = utf8) + description + 0x00 + value.
    const body = Buffer.concat([
      Buffer.from([0x03]),
      desc,
      Buffer.from([0x00]),
      value,
    ]);
    const frameId = Buffer.from('TXXX', 'ascii');
    const sizeBuf = Buffer.alloc(4);
    sizeBuf.writeUInt32BE(body.length, 0);
    const flags = Buffer.from([0x00, 0x00]);
    return Buffer.concat([frameId, sizeBuf, flags, body]);
  });

  const framesBuf = Buffer.concat(frames);
  // ID3v2 header: "ID3" + version (2.4.0) + flags (0) + synchsafe size.
  const synchsafe = (n) => {
    const out = Buffer.alloc(4);
    out[0] = (n >> 21) & 0x7f;
    out[1] = (n >> 14) & 0x7f;
    out[2] = (n >> 7) & 0x7f;
    out[3] = n & 0x7f;
    return out;
  };
  const header = Buffer.concat([
    Buffer.from('ID3', 'ascii'),
    Buffer.from([0x04, 0x00, 0x00]),
    synchsafe(framesBuf.length),
  ]);
  return Buffer.concat([header, framesBuf]);
}

class Id3SegmentInjector {
  /**
   * @param {object} opts
   * @param {string} opts.segmentDir - per-channel dir (where ffmpeg writes
   *   seg_*.ts).
   * @param {string} opts.arn
   * @param {object} opts.queue - TimedMetadataQueue.
   * @param {string} [opts.ffmpegPath='ffmpeg']
   * @param {function} [opts.spawnImpl=spawn] - test seam.
   * @param {object}   [opts.fsImpl=fs]       - test seam.
   * @param {function} [opts.now=Date.now]    - test seam.
   * @param {function} [opts.onError]         - logger for non-fatal errors.
   */
  constructor({
    segmentDir,
    arn,
    queue,
    ffmpegPath = 'ffmpeg',
    spawnImpl = spawn,
    fsImpl = fs,
    now = Date.now,
    onError,
  } = {}) {
    if (!segmentDir) throw new TypeError('segmentDir required');
    if (!arn) throw new TypeError('arn required');
    if (!queue || typeof queue.drainForSegment !== 'function') {
      throw new TypeError('queue with drainForSegment() required');
    }
    this.segmentDir = segmentDir;
    this.arn = arn;
    this.queue = queue;
    this.ffmpegPath = ffmpegPath;
    this._spawn = spawnImpl;
    this._fs = fsImpl;
    this._now = now;
    this._onError = onError || ((err) => log.warn({ err: err && err.message }, 'unhandled error'));
    this._watcher = null;
    this._pending = new Map(); // segName -> setTimeout id
    this._processed = new Set();
  }

  start() {
    if (this._watcher) return;
    if (!this._fs.existsSync(this.segmentDir)) return;
    try {
      this._watcher = this._fs.watch(this.segmentDir, (event, name) => {
        if (event !== 'rename' || !name) return;
        if (this._processed.has(name)) return;
        if (!SEGMENT_RE.test(name) || !name.endsWith('.ts')) return;
        // Debounce: ffmpeg writes the segment in chunks; wait briefly
        // before processing so we operate on a settled file.
        if (this._pending.has(name)) clearTimeout(this._pending.get(name));
        const timer = setTimeout(() => {
          this._pending.delete(name);
          this._processSegment(name).catch(this._onError);
        }, DEBOUNCE_MS);
        if (typeof timer.unref === 'function') timer.unref();
        this._pending.set(name, timer);
      });
    } catch (err) {
      this._onError(err);
    }
  }

  async _processSegment(segName) {
    const segPath = path.join(this.segmentDir, segName);
    if (!this._fs.existsSync(segPath)) return;
    const entries = this.queue.drainForSegment(this.arn, this._now());
    if (entries.length === 0) {
      this._processed.add(segName);
      return;
    }
    const id3 = buildId3v2(entries);
    if (!id3) {
      this._processed.add(segName);
      return;
    }
    const id3Path = path.join(this.segmentDir, `id3-${segName}.bin`);
    const outPath = path.join(this.segmentDir, `${segName}.id3-out`);
    this._fs.writeFileSync(id3Path, id3);

    // ffmpeg recipe — see file header for caveats. The exact incantation
    // for in-band ID3 on mpegts varies across ffmpeg versions; this is
    // the canonical "data input mapped onto a fresh stream, copy through".
    const args = [
      '-y',
      '-loglevel', 'error',
      '-i', segPath,
      '-f', 'data',
      '-i', id3Path,
      '-map', '0',
      '-map', '1:0',
      '-c', 'copy',
      '-muxpreload', '0',
      '-muxdelay', '0',
      '-metadata:s:d:0', 'handler_name=id3',
      '-f', 'mpegts',
      outPath,
    ];
    await this._runFfmpeg(args);

    // Atomic rename + cleanup. If the remux failed _runFfmpeg threw and
    // we never reach here.
    try { this._fs.renameSync(outPath, segPath); }
    catch (err) {
      this._onError(err);
      try { this._fs.unlinkSync(outPath); } catch (_) {}
    }
    try { this._fs.unlinkSync(id3Path); } catch (_) {}
    this._processed.add(segName);
  }

  _runFfmpeg(args) {
    return new Promise((resolve, reject) => {
      let child;
      try { child = this._spawn(this.ffmpegPath, args, { stdio: 'pipe' }); }
      catch (err) { return reject(err); }
      let stderr = '';
      if (child.stderr) child.stderr.on('data', (d) => { stderr += d; });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(0, 200)}`));
      });
    });
  }

  stop() {
    if (this._watcher) {
      try { this._watcher.close(); } catch (_) {}
      this._watcher = null;
    }
    for (const t of this._pending.values()) clearTimeout(t);
    this._pending.clear();
  }
}

module.exports = Id3SegmentInjector;
module.exports.Id3SegmentInjector = Id3SegmentInjector;
module.exports.buildId3v2 = buildId3v2;
module.exports.DEBOUNCE_MS = DEBOUNCE_MS;
