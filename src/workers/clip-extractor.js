'use strict';

// Live clip extractor worker (hub#1187).
// Polls clip:extract:queue Redis list.
// For each pending clip: reads last 10s of HLS segments for the channel,
// ffmpeg-concats to MP4, uploads to storage, updates liveclip:<clipId> HASH.

const path = require('path');
const fs = require('fs');
const { spawn } = require('child_process');
const { createBackend } = require('../storage');
const log = require('../log').child({ subsystem: 'clip-extractor' });

const QUEUE_KEY = 'clip:extract:queue';
const POLL_INTERVAL_MS = parseInt(process.env.CLIP_POLL_MS, 10) || 3000;
const CLIP_DURATION_SEC = 10;

function spawnFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', ['-y', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    const stderr = [];
    proc.stderr.on('data', d => stderr.push(d));
    proc.on('close', code => {
      if (code === 0) return resolve();
      reject(Object.assign(new Error(`ffmpeg clip exited ${code}`), { stderr: Buffer.concat(stderr).toString().slice(-1000) }));
    });
    proc.on('error', reject);
  });
}

async function extractClip({ meta, redisMesh, storageConfig, recordingDir }) {
  const { clipId, sessionId, channelArn } = meta;
  log.info({ clipId, channelArn }, 'extracting live clip');

  const tempDir = path.join(recordingDir || '/tmp/recordings', 'clips');
  try { fs.mkdirSync(tempDir, { recursive: true }); } catch (_) {}
  const outputPath = path.join(tempDir, `${clipId}.mp4`);

  try {
    // Find HLS segments for the channel from the recording directory
    const arnSafe = channelArn.replace(/[^a-zA-Z0-9_-]/g, '_');
    const chanDir = path.join(recordingDir || '/tmp/recordings', arnSafe);
    let segPaths = [];

    if (fs.existsSync(chanDir)) {
      // Gather segment files sorted by mtime, take last 10s worth
      const files = fs.readdirSync(chanDir)
        .filter(f => f.endsWith('.mp4') || f.endsWith('.m4s') || f.endsWith('.ts'))
        .map(f => ({ name: f, mtime: fs.statSync(path.join(chanDir, f)).mtimeMs }))
        .sort((a, b) => a.mtime - b.mtime);

      // Take files from last CLIP_DURATION_SEC seconds
      const cutoff = Date.now() - CLIP_DURATION_SEC * 1000;
      segPaths = files.filter(f => f.mtime >= cutoff).map(f => path.join(chanDir, f.name));
    }

    if (segPaths.length === 0) {
      throw Object.assign(new Error('no live segments found for clip'), { code: 'NO_SEGMENTS' });
    }

    const concatList = path.join(tempDir, `${clipId}_concat.txt`);
    fs.writeFileSync(concatList, segPaths.map(p => `file '${p}'`).join('\n'));

    await spawnFfmpeg([
      '-f', 'concat', '-safe', '0', '-i', concatList,
      '-t', String(CLIP_DURATION_SEC),
      '-c:v', 'libx264', '-preset', 'fast', '-crf', '25',
      '-c:a', 'aac', '-b:a', '96k',
      '-movflags', '+faststart',
      outputPath,
    ]);

    try { fs.unlinkSync(concatList); } catch (_) {}

    const storageKey = `liveclips/${clipId}.mp4`;
    const backend = createBackend(storageConfig || { destination: 'local', outputDir: recordingDir || '/tmp/recordings' });
    const result = await backend.putFile(storageKey, outputPath).catch(e => { log.warn({ e: e.message }, 'upload failed'); return null; });
    try { fs.unlinkSync(outputPath); } catch (_) {}

    let downloadUrl = `/api/clips/${clipId}/playback`;
    if (result && result.url) downloadUrl = result.url;

    if (redisMesh && redisMesh.connected) {
      await redisMesh.client.hSet(`liveclip:${clipId}`, {
        status: 'ready',
        storageKey,
        downloadUrl,
        completedAt: new Date().toISOString(),
      });
      if (sessionId) {
        await redisMesh.client.sAdd(`clips:session:${sessionId}`, clipId);
      }
    }

    log.info({ clipId, storageKey }, 'clip ready');
  } catch (err) {
    log.error({ clipId, err: err.message }, 'clip extraction failed');
    if (redisMesh && redisMesh.connected) {
      await redisMesh.client.hSet(`liveclip:${clipId}`, {
        status: 'failed',
        error: err.message,
        failedAt: new Date().toISOString(),
      }).catch(() => {});
    }
  }
}

class ClipExtractorWorker {
  constructor({ redisMesh, storageConfig, recordingDir } = {}) {
    this.redisMesh = redisMesh;
    this.storageConfig = storageConfig;
    this.recordingDir = recordingDir;
    this._timer = null;
  }

  start() {
    if (this._timer) return;
    this._tick();
  }

  stop() {
    if (this._timer) { clearTimeout(this._timer); this._timer = null; }
  }

  async _tick() {
    try {
      if (this.redisMesh && this.redisMesh.connected) {
        const raw = await this.redisMesh.client.lPop(QUEUE_KEY);
        if (raw) {
          const meta = JSON.parse(raw);
          await extractClip({ meta, redisMesh: this.redisMesh, storageConfig: this.storageConfig, recordingDir: this.recordingDir });
        }
      }
    } catch (err) {
      log.error({ err: err.message }, 'clip extractor tick failed');
    }
    this._timer = setTimeout(() => this._tick(), POLL_INTERVAL_MS);
  }
}

module.exports = { ClipExtractorWorker, extractClip, QUEUE_KEY };
