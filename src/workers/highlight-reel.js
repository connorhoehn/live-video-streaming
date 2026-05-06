'use strict';

// Highlight reel worker. After a session ends, uses chapter timestamps to
// extract highlight segments from the recording via ffmpeg, concatenating them
// into landscape (16:9) and vertical (9:16, 1080×1920) MP4 outputs.
//
// Trigger: called from post-recording pipeline or manually.
// Output fields stored on session: highlightReelUrl, highlightReelVerticalUrl.
//
// Smart-crop for vertical: center-crop with scale+crop filter.

const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const log = require('../log').child({ subsystem: 'highlight-reel' });

const OUTPUT_DIR = process.env.HIGHLIGHT_OUTPUT_DIR || process.env.RECORDING_OUTPUT_DIR || '/tmp/recordings';

function ffmpegBin() { return process.env.FFMPEG_BIN || 'ffmpeg'; }

function run(args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(ffmpegBin(), args, { ...opts, timeout: 300_000 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr }));
      else resolve({ stdout, stderr });
    });
  });
}

async function extractSegment(inputPath, start, end, outPath) {
  const duration = end - start;
  await run([
    '-ss', String(start),
    '-i', inputPath,
    '-t', String(duration),
    '-c', 'copy',
    '-avoid_negative_ts', 'make_zero',
    outPath,
  ]);
}

async function concatSegments(segPaths, outPath) {
  const listFile = outPath + '.list.txt';
  fs.writeFileSync(listFile, segPaths.map(p => `file '${p}'`).join('\n'));
  try {
    await run([
      '-f', 'concat', '-safe', '0',
      '-i', listFile,
      '-c', 'copy',
      outPath,
    ]);
  } finally {
    try { fs.unlinkSync(listFile); } catch {}
  }
}

async function makeVertical(landscapePath, verticalPath) {
  // Center-crop to 9:16 from 16:9 source, scale to 1080x1920
  await run([
    '-i', landscapePath,
    '-vf', 'scale=1920:1080,crop=608:1080:656:0,scale=1080:1920',
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '23',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    verticalPath,
  ]);
}

/**
 * Generate highlight reel from a session recording and chapter list.
 * @param {object} opts
 * @param {string} opts.sessionId
 * @param {string} opts.recordingPath - local path to the source MP4
 * @param {Array<{startSec, endSec}>} opts.chapters
 * @returns {{ landscapeUrl, verticalUrl }}
 */
async function generateHighlightReel({ sessionId, recordingPath, chapters }) {
  if (!chapters || !chapters.length) throw new Error('no chapters to extract');
  if (!fs.existsSync(recordingPath)) throw new Error(`recording not found: ${recordingPath}`);

  const runId = crypto.randomBytes(6).toString('hex');
  const tmpDir = path.join(OUTPUT_DIR, `highlights_${sessionId}_${runId}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    // Extract each chapter segment
    const segPaths = [];
    for (let i = 0; i < chapters.length; i++) {
      const { startSec, endSec } = chapters[i];
      if (endSec <= startSec) continue;
      const seg = path.join(tmpDir, `seg_${i}.mp4`);
      await extractSegment(recordingPath, startSec, endSec, seg);
      segPaths.push(seg);
    }
    if (!segPaths.length) throw new Error('no valid segments extracted');

    const landscapePath = path.join(OUTPUT_DIR, `${sessionId}_highlight.mp4`);
    const verticalPath = path.join(OUTPUT_DIR, `${sessionId}_highlight_9x16.mp4`);

    await concatSegments(segPaths, landscapePath);
    log.info({ sessionId, landscapePath }, 'highlight reel (landscape) done');

    // Vertical version — non-fatal if it fails
    try {
      await makeVertical(landscapePath, verticalPath);
      log.info({ sessionId, verticalPath }, 'highlight reel (vertical) done');
    } catch (e) {
      log.warn({ sessionId, err: e.message }, 'vertical reel failed');
    }

    const base = process.env.PLAYBACK_BASE_URL || '';
    const landscapeUrl = `${base}/recordings/${sessionId}_highlight.mp4`;
    const verticalUrl = `${base}/recordings/${sessionId}_highlight_9x16.mp4`;

    return { landscapeUrl, verticalUrl };
  } finally {
    // Clean up temp segments
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

module.exports = { generateHighlightReel };
