/**
 * Shutdown finalizes every active recording concurrently.
 *
 * stopAll() used to await each stopRecording in turn. Each finalize can wait
 * 15-20 s for ffmpeg to flush, so with two or more recordings the later ones
 * overran the SIGTERM teardown budget (SHUTDOWN_TEARDOWN_MS, 25 s) and were
 * killed mid-finalize. Pinned here: total time is about one finalize, and a
 * finalize that fails does not stop the others.
 *
 * Run: node --test test/recording/stop-all-concurrent-finalize.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const RecordingManager = require('../../src/recording/RecordingManager');

const FINALIZE_MS = 400;

// ffmpeg that takes FINALIZE_MS to flush and exit after SIGTERM.
function slowExitProc() {
  const p = new EventEmitter();
  p.killed = false;
  p.kill = () => {
    p.killed = true;
    setTimeout(() => { p.exitCode = 0; p.emit('exit', 0, null); }, FINALIZE_MS);
    return true;
  };
  return p;
}

describe('RecordingManager.stopAll', () => {
  it('finalizes recordings concurrently and isolates a failing one', async () => {
    const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-all-'));
    try {
      const persisted = [];
      const mgr = new RecordingManager({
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
      // Finalize waits for each ffmpeg, uploads, then persists — persisting
      // is where the failing one blows up.
      mgr._persistRecord = async (arn, record) => {
        if (arn.endsWith('/bad')) throw new Error('persist exploded');
        persisted.push(arn);
      };
      const arns = ['a', 'b', 'c', 'bad'].map((n) => `arn:local:ivs:channel/${n}`);
      for (const arn of arns) {
        const recordingId = `rec-${arn.split('/').pop()}`;
        const segDir = mgr.recordingDir(arn, recordingId);
        fs.mkdirSync(segDir, { recursive: true });
        // A stored segment so finalize persists instead of pruning.
        fs.writeFileSync(path.join(segDir, 'recording_00000.mp4'), Buffer.alloc(2048, 1));
        mgr.activeRecordings.set(arn, {
          recordingId, segDir, sdpPath: path.join(segDir, 'input.sdp'),
          startedAt: new Date(Date.now() - 5000), config: { destination: 'local' },
          backend: { async putFile(key) { return { url: `file:///stored/${key}`, size: 2048 }; } },
          segments: [], uploadInFlight: new Map(), consumers: [], transports: [],
          ffmpegProc: slowExitProc(), _stopping: false,
        });
      }

      const started = Date.now();
      const results = await mgr.stopAll();
      const elapsed = Date.now() - started;

      // Sequential would be >= 4 × FINALIZE_MS.
      assert.ok(elapsed < FINALIZE_MS * 2.5, `finalized concurrently (${elapsed}ms for ${arns.length})`);
      assert.ok(elapsed >= FINALIZE_MS - 20, 'each finalize still waited for its ffmpeg');
      assert.deepStrictEqual(persisted.sort(), arns.filter((a) => !a.endsWith('/bad')).sort(),
        'the failing finalize did not prevent the others');
      const bad = results.find((r) => r.arn.endsWith('/bad'));
      assert.strictEqual(bad.ok, false);
      assert.match(bad.error, /persist exploded/);
      assert.strictEqual(results.filter((r) => r.ok).length, 3);
      assert.strictEqual(mgr.activeRecordings.size, 0);
    } finally {
      fs.rmSync(outputDir, { recursive: true, force: true });
    }
  });
});
