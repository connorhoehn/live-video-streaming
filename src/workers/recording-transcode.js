'use strict';

// Post-recording transcode worker (hub#1206).
// Triggered via Redis queue `recording:transcode:queue` (pushed by RecordingManager._persistRecord).
// For each completed recording:
//   1. ffmpeg concat HLS frags -> MP4 (H.264 + AAC) + 9:16 vertical variant
//   2. Poster frame (1s in)
//   3. VTT thumbnail sprite (every 5s)
//   4. Upload to storage backend
//   5. Update Redis recording:<sessionId> HASH with status=available

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { createBackend } = require('../storage');
const log = require('../log').child({ subsystem: 'recording-transcode' });

const QUEUE_KEY = 'recording:transcode:queue';
const POLL_INTERVAL_MS = parseInt(process.env.TRANSCODE_POLL_MS, 10) || 5000;
const SPRITE_INTERVAL_SEC = parseInt(process.env.SPRITE_INTERVAL_SEC, 10) || 5;
const SPRITE_TILE_W = 5;

function spawnFfmpeg(args, label) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', ['-y', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const stderr = [];
    proc.stderr.on('data', d => stderr.push(d));
    proc.on('close', code => {
      if (code === 0) return resolve();
      reject(Object.assign(new Error(`ffmpeg ${label} exited ${code}`), { stderr: Buffer.concat(stderr).toString().slice(-2000) }));
    });
    proc.on('error', reject);
  });
}

async function transcodeRecording({ record, redisMesh, storageConfig, tempDir }) {
  const { arn, recordingId, path: segDir, segments } = record;
  const sessionId = record.sessionId || recordingId; // fallback

  if (!segments || segments.length === 0) {
    log.warn({ arn, recordingId }, 'no segments to transcode');
    return;
  }

  const workDir = path.join(tempDir || '/tmp/recordings', recordingId + '-transcode');
  try { fs.mkdirSync(workDir, { recursive: true }); } catch (_) {}

  // Build concat list from segment local paths
  const concatList = path.join(workDir, 'concat.txt');
  const segPaths = segments.map(s => s.localPath || s.path || s.url).filter(Boolean);
  if (segPaths.length === 0) {
    log.warn({ arn, recordingId }, 'no local segment paths for concat');
    return;
  }
  fs.writeFileSync(concatList, segPaths.map(p => `file '${p}'`).join('\n'));

  const mp4Out = path.join(workDir, 'output.mp4');
  const vertOut = path.join(workDir, 'vertical.mp4');
  const posterOut = path.join(workDir, 'poster.jpg');
  const spriteOut = path.join(workDir, 'sprite.jpg');
  const vttOut = path.join(workDir, 'thumbnails.vtt');

  log.info({ arn, recordingId, segCount: segPaths.length }, 'starting transcode');

  try {
    // 1. Concat to MP4
    await spawnFfmpeg([
      '-f', 'concat', '-safe', '0', '-i', concatList,
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '23',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart',
      mp4Out
    ], 'concat-mp4');

    // 2. 9:16 vertical variant
    await spawnFfmpeg([
      '-i', mp4Out,
      '-vf', "crop=ih*9/16:ih:(iw-ih*9/16)/2:0,scale=360:640",
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '25',
      '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+faststart',
      vertOut
    ], 'vertical-mp4').catch(err => { log.warn({ err: err.message }, 'vertical variant failed, skipping'); });

    // 3. Poster frame at 1s
    await spawnFfmpeg([
      '-ss', '00:00:01', '-i', mp4Out,
      '-vframes', '1', '-q:v', '3', posterOut
    ], 'poster').catch(err => { log.warn({ err: err.message }, 'poster failed, skipping'); });

    // 4. Thumbnail sprite (one frame every SPRITE_INTERVAL_SEC seconds, 5-col tile)
    await spawnFfmpeg([
      '-i', mp4Out,
      '-vf', `fps=1/${SPRITE_INTERVAL_SEC},scale=160:-1,tile=${SPRITE_TILE_W}x100`,
      '-frames:v', '1', '-q:v', '5',
      spriteOut
    ], 'sprite').catch(err => { log.warn({ err: err.message }, 'sprite failed, skipping'); });

    // 5. Generate VTT for sprite
    if (fs.existsSync(spriteOut)) {
      const durationMs = record.durationMs || 0;
      const totalSec = Math.ceil(durationMs / 1000);
      const lines = ['WEBVTT', ''];
      const spriteKey = `recordings/${recordingId}/sprite.jpg`;
      let t = 0, idx = 0;
      while (t < totalSec) {
        const col = idx % SPRITE_TILE_W;
        const row = Math.floor(idx / SPRITE_TILE_W);
        const end = Math.min(t + SPRITE_INTERVAL_SEC, totalSec);
        lines.push(fmtVttTime(t) + ' --> ' + fmtVttTime(end));
        lines.push(`${spriteKey}#xywh=${col * 160},${row * 90},160,90`);
        lines.push('');
        t += SPRITE_INTERVAL_SEC;
        idx++;
      }
      fs.writeFileSync(vttOut, lines.join('\n'));
    }

    // 6. Upload to storage
    const backend = createBackend(storageConfig || { destination: 'local', outputDir: path.dirname(workDir) });
    const mp4Key = `recordings/${recordingId}/output.mp4`;
    const vertKey = `recordings/${recordingId}/vertical.mp4`;
    const posterKey = `recordings/${recordingId}/poster.jpg`;
    const spriteKey = `recordings/${recordingId}/sprite.jpg`;
    const vttKey = `recordings/${recordingId}/thumbnails.vtt`;

    const [mp4Result] = await Promise.all([
      backend.putFile(mp4Key, mp4Out).catch(e => { log.warn({ e: e.message }, 'mp4 upload failed'); return null; }),
      fs.existsSync(vertOut) ? backend.putFile(vertKey, vertOut).catch(() => null) : null,
      fs.existsSync(posterOut) ? backend.putFile(posterKey, posterOut).catch(() => null) : null,
      fs.existsSync(spriteOut) ? backend.putFile(spriteKey, spriteOut).catch(() => null) : null,
      fs.existsSync(vttOut) ? backend.putFile(vttKey, vttOut).catch(() => null) : null,
    ]);

    // 7. Update Redis recording:<sessionId> HASH
    if (redisMesh && redisMesh.connected) {
      await redisMesh.client.hSet(`recording:${sessionId}`, {
        status: 'available',
        mp4Key,
        mp4Url: (mp4Result && mp4Result.url) || '',
        vertKey,
        posterKey,
        spriteKey,
        vttKey,
        arn,
        recordingId,
        updatedAt: new Date().toISOString(),
      });
    }

    log.info({ arn, recordingId, sessionId, mp4Key }, 'transcode complete');
  } catch (err) {
    log.error({ arn, recordingId, err: err.message }, 'transcode failed');
    if (redisMesh && redisMesh.connected) {
      await redisMesh.client.hSet(`recording:${sessionId}`, {
        status: 'failed',
        error: err.message,
        arn,
        recordingId,
        updatedAt: new Date().toISOString(),
      }).catch(() => {});
    }
  } finally {
    // Clean up work dir
    try { fs.rmSync(workDir, { recursive: true, force: true }); } catch (_) {}
  }
}

function fmtVttTime(sec) {
  const h = Math.floor(sec / 3600).toString().padStart(2, '0');
  const m = Math.floor((sec % 3600) / 60).toString().padStart(2, '0');
  const s = (sec % 60).toString().padStart(2, '0');
  return `${h}:${m}:${s}.000`;
}

class RecordingTranscodeWorker {
  constructor({ redisMesh, storageConfig, tempDir } = {}) {
    this.redisMesh = redisMesh;
    this.storageConfig = storageConfig;
    this.tempDir = tempDir;
    this._timer = null;
    this._running = false;
  }

  start() {
    if (this._timer) return;
    this._tick();
  }

  stop() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  }

  async _tick() {
    if (this._running) {
      this._timer = setTimeout(() => this._tick(), POLL_INTERVAL_MS);
      return;
    }
    this._running = true;
    try {
      if (this.redisMesh && this.redisMesh.connected) {
        const raw = await this.redisMesh.client.lPop(QUEUE_KEY);
        if (raw) {
          const record = JSON.parse(raw);
          await transcodeRecording({ record, redisMesh: this.redisMesh, storageConfig: this.storageConfig, tempDir: this.tempDir });
        }
      }
    } catch (err) {
      log.error({ err: err.message }, 'transcode worker tick failed');
    } finally {
      this._running = false;
      this._timer = setTimeout(() => this._tick(), POLL_INTERVAL_MS);
    }
  }

  // Direct call for testing or inline use
  async process(record) {
    return transcodeRecording({ record, redisMesh: this.redisMesh, storageConfig: this.storageConfig, tempDir: this.tempDir });
  }
}

module.exports = { RecordingTranscodeWorker, transcodeRecording, QUEUE_KEY };
