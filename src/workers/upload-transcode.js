'use strict';

// Upload transcode worker. Pops jobs from `transcode:queue` Redis list.
// Each job: { uploadId, sourcePath, title, description, visibility, ownerId }
//
// Pipeline: ffprobe → ffmpeg HLS + MP4 + poster + VTT sprite → store artefacts.
// Updates `video:<uploadId>` HASH on completion/failure.
//
// Usage: require and call start(redis, opts). stop() halts the BLPOP loop.

const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const log = require('../log').child({ subsystem: 'upload-transcode' });
const QUEUE_KEY = 'transcode:queue';
const BLPOP_TIMEOUT = 5;

const VIDEO_KEY = (id) => `video:${id}`;

async function probeInput(sourcePath) {
  try {
    const { stdout } = await execFileAsync('ffprobe', [
      '-v', 'quiet', '-print_format', 'json', '-show_format', '-show_streams', sourcePath,
    ]);
    return JSON.parse(stdout);
  } catch (e) {
    throw new Error(`ffprobe failed: ${e.message}`);
  }
}

async function transcodeJob(redis, job) {
  const { uploadId, sourcePath, visibility, ownerId, title, description } = job;
  if (!sourcePath || !fs.existsSync(sourcePath)) {
    throw new Error(`source not found: ${sourcePath}`);
  }

  const outDir = path.join(path.dirname(sourcePath), 'out');
  fs.mkdirSync(outDir, { recursive: true });

  const hlsDir = path.join(outDir, 'hls');
  fs.mkdirSync(hlsDir, { recursive: true });
  const mp4Path = path.join(outDir, 'video.mp4');
  const posterPath = path.join(outDir, 'poster.jpg');
  const hlsPlaylist = path.join(hlsDir, 'index.m3u8');

  log.info({ uploadId }, 'transcode start');

  // Probe to get duration
  let durationSec = 0;
  try {
    const probe = await probeInput(sourcePath);
    durationSec = parseFloat(probe.format?.duration || 0);
  } catch { /* best-effort */ }

  // HLS transcode
  await execFileAsync('ffmpeg', [
    '-i', sourcePath,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-c:a', 'aac', '-b:a', '128k',
    '-hls_time', '6', '-hls_list_size', '0',
    '-hls_segment_filename', path.join(hlsDir, 'seg%03d.ts'),
    '-f', 'hls', hlsPlaylist,
  ]);

  // MP4 copy
  await execFileAsync('ffmpeg', [
    '-i', sourcePath,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    '-y', mp4Path,
  ]);

  // Poster (frame at 5s or 1s)
  const posterTs = Math.min(5, durationSec > 0 ? durationSec * 0.1 : 1);
  await execFileAsync('ffmpeg', [
    '-ss', String(posterTs), '-i', sourcePath,
    '-vframes', '1', '-q:v', '2',
    '-y', posterPath,
  ]).catch(() => {});

  // VTT sprite (1 frame every 10s)
  const vttPath = path.join(outDir, 'sprite.vtt');
  const { generateVttSprite } = require('./recording-transcode');
  if (typeof generateVttSprite === 'function') {
    await generateVttSprite(sourcePath, outDir, vttPath, { interval: 10 }).catch(() => {});
  }

  // Upload artefacts to storage backend
  const { createBackend } = require('../storage');
  const backend = createBackend({
    destination: process.env.STORAGE_BACKEND || 'local',
    outputDir: path.join(process.env.RECORDINGS_DIR || '/tmp/recordings'),
  });

  async function uploadArtefact(localPath, key) {
    if (!fs.existsSync(localPath)) return null;
    if (backend.upload) {
      const buf = fs.readFileSync(localPath);
      const ct = key.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl'
        : key.endsWith('.ts') ? 'video/mp2t'
        : key.endsWith('.mp4') ? 'video/mp4'
        : key.endsWith('.jpg') ? 'image/jpeg'
        : 'application/octet-stream';
      return backend.upload(key, buf, { contentType: ct });
    }
    return localPath;
  }

  const hlsUrl = await uploadArtefact(hlsPlaylist, `videos/${uploadId}/hls/index.m3u8`);
  const mp4Url = await uploadArtefact(mp4Path, `videos/${uploadId}/video.mp4`);
  const posterUrl = await uploadArtefact(posterPath, `videos/${uploadId}/poster.jpg`);
  const vttUrl = fs.existsSync(vttPath)
    ? await uploadArtefact(vttPath, `videos/${uploadId}/sprite.vtt`)
    : null;

  // Upload HLS segments
  const segments = fs.readdirSync(hlsDir).filter(f => f.endsWith('.ts'));
  await Promise.all(segments.map(seg =>
    uploadArtefact(path.join(hlsDir, seg), `videos/${uploadId}/hls/${seg}`)
  ));

  // Update video record
  await redis.hSet(VIDEO_KEY(uploadId), {
    status: 'ready',
    hlsUrl: hlsUrl || '',
    mp4Url: mp4Url || '',
    posterUrl: posterUrl || '',
    vttUrl: vttUrl || '',
    durationSec: String(durationSec),
    completedAt: new Date().toISOString(),
    title: title || '',
    description: description || '',
    visibility: visibility || 'public',
    ownerId: ownerId || '',
  });
  log.info({ uploadId }, 'transcode complete');
}

let _running = false;

async function start(redis, { logger } = {}) {
  if (_running) return;
  _running = true;
  const l = logger || log;
  l.info('upload-transcode worker started');

  while (_running) {
    try {
      const result = await redis.blPop(QUEUE_KEY, BLPOP_TIMEOUT);
      if (result) {
        const raw = typeof result === 'string' ? result : result.element ?? result[1];
        if (raw) {
          let job;
          try { job = JSON.parse(raw); } catch { continue; }
          await transcodeJob(redis, job).catch(async (e) => {
            l.warn({ uploadId: job.uploadId, err: e.message }, 'transcode failed');
            if (job.uploadId) {
              await redis.hSet(VIDEO_KEY(job.uploadId), { status: 'failed', error: e.message }).catch(() => {});
            }
          });
        }
      }
    } catch (e) {
      if (!_running) break;
      l.warn({ err: e.message }, 'blpop error, retrying');
      await new Promise(r => setTimeout(r, 1000));
    }
  }
  l.info('upload-transcode worker stopped');
}

function stop() { _running = false; }

module.exports = { start, stop, QUEUE_KEY };
