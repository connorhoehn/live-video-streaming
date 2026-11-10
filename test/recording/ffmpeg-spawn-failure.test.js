/**
 * A missing ffmpeg binary must not take the SFU down through recording.
 *
 * spawn() of a binary that does not exist emits 'error' on the next tick and
 * never 'exit'. The per-leg ffmpeg (and the single-file ffmpeg) had no
 * 'error' listener, so the event reached uncaughtException. And stopRecording
 * waited for an 'exit' that never comes — 15 s of SIGKILL escalation per
 * recording at finalize.
 *
 * Run: node --test test/recording/ffmpeg-spawn-failure.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const RecordingManager = require('../../src/recording/RecordingManager');

function makeManager(outputDir) {
  return new RecordingManager({
    router: null,
    transportManager: { transports: new Map() },
    channelStore: null,
    roomManager: null,
    meshPipeManager: null,
    webhookDispatcher: null,
    coordination: null,
    uploadRetry: null,
    recordingRepair: null,
    streamEventsHub: null,
    outputDir,
  });
}

async function withoutFfmpeg(fn) {
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-empty-bin-'));
  const savedPath = process.env.PATH;
  process.env.PATH = emptyBin;
  try { return await fn(); } finally {
    process.env.PATH = savedPath;
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
}

describe('recording — ffmpeg cannot be spawned', () => {
  it('a leg ffmpeg spawn failure is handled, not thrown to uncaughtException', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-spawn-fail-'));
    const uncaught = [];
    const onUncaught = (err) => uncaught.push(err);
    process.on('uncaughtException', onUncaught);
    try {
      const mgr = makeManager(outputDir);
      const segDir = mgr.recordingDir('arn:x', 'rec-1');
      fs.mkdirSync(segDir, { recursive: true });
      const legSession = await withoutFfmpeg(async () => {
        const ls = mgr._startLegFfmpeg({
          arn: 'arn:x', recordingId: 'rec-1', segDir,
          leg: { legId: 'leg-001', participantId: 'p1' },
          admission: {
            transports: [], consumers: [], videoConsumer: null,
            audioConsumer: { rtpParameters: { codecs: [{ mimeType: 'audio/opus', clockRate: 48000, channels: 2, payloadType: 100 }] } },
            videoPort: null, audioPort: 40999, portReservations: [], bridges: [], sendSocket: null,
          },
        });
        await new Promise((r) => setTimeout(r, 50));
        return ls;
      });
      assert.deepStrictEqual(uncaught, []);
      assert.notStrictEqual(legSession.proc.exitCode, null, 'the failed child reports an exit code');
    } finally {
      process.removeListener('uncaughtException', onUncaught);
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });

  it('finalize does not wait for an exit from an ffmpeg that never started', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rec-spawn-fail-stop-'));
    try {
      const mgr = makeManager(outputDir);
      const arn = 'arn:local:ivs:channel/never-started';
      const segDir = mgr.recordingDir(arn, 'rec-2');
      fs.mkdirSync(segDir, { recursive: true });
      const proc = await withoutFfmpeg(async () => {
        const p = spawn('ffmpeg', ['-version'], { stdio: ['ignore', 'pipe', 'pipe'] });
        p.on('error', () => {});
        await new Promise((r) => setTimeout(r, 50));
        return p;
      });
      mgr.activeRecordings.set(arn, {
        recordingId: 'rec-2', segDir, sdpPath: path.join(segDir, 'input.sdp'),
        startedAt: new Date(Date.now() - 1000), config: { destination: 'local' },
        backend: { async putFile() { throw new Error('nothing to upload'); } },
        segments: [], uploadInFlight: new Map(), consumers: [], transports: [],
        ffmpegProc: proc, _stopping: false,
      });
      const started = Date.now();
      const record = await mgr.stopRecording(arn);
      assert.ok(Date.now() - started < 3000, `finalize returned in ${Date.now() - started}ms`);
      assert.strictEqual(record, null, 'no media → pruned');
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });
});
