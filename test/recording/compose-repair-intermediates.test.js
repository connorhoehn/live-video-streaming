/**
 * Compose repairs a leg whose probe fails by re-muxing it to an intermediate
 * file beside the leg (`peer_<legId>.repaired*.mp4`) and composing from that.
 * The intermediate is the job's own scratch: it must be gone when the job
 * ends, whether the compose succeeded or failed, without deleting the
 * intermediate a concurrent job on the same recording is still reading. A
 * leftover from a job that never got to clean up (a crash) must not stop
 * the local-media janitor from removing the recording directory.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const RecordingManager = require('../../src/recording/RecordingManager');
const { LocalRecordingJanitor } = require('../../src/recording/localMediaRelease');

const REPAIRED_RE = /^peer_.+\.repaired.*\.mp4$/;

function tmpRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `compose-repair-${tag}-`));
}

function makeManager(outputDir) {
  const mgr = new RecordingManager({
    router: null,
    transportManager: null,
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
  mgr._probeComposedDurationMs = async () => 5000;
  // The repair re-mux: write the output path ffmpeg was handed.
  mgr._spawnFfmpegStep = async ({ argv }) => {
    fs.writeFileSync(argv[argv.length - 1], Buffer.alloc(4096, 0xee));
  };
  return mgr;
}

// The final mux. `gate` (a promise) holds the process open until it resolves.
function muxSpawn({ code = 0, gate = null, onStart = () => {} } = {}) {
  return function (_cmd, args) {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    onStart(args);
    Promise.resolve(gate).then(() => setImmediate(() => {
      const out = args[args.length - 1];
      if (code === 0 && typeof out === 'string') fs.writeFileSync(out, Buffer.alloc(4096, 0xcd));
      proc.emit('exit', code, null);
    }));
    return proc;
  };
}

// The original leg does not probe; its repaired copy does.
const probeFn = async (file) => (REPAIRED_RE.test(path.basename(file))
  ? { ok: true, hasVideo: true, hasAudio: true, durationMs: 5000, codecVideo: 'h264', codecAudio: 'aac' }
  : { ok: false, error: 'moov atom not found' });

function mkRecording(root, recordingId) {
  const segDir = path.join(root, 'arn_local_ivs_channel_r', recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  const file = path.join(segDir, 'peer_leg-001.mp4');
  fs.writeFileSync(file, Buffer.alloc(8192, 0xab));
  return { segDir, candidates: [{ legId: 'leg-001', file }] };
}

const repairedIn = (dir) => fs.readdirSync(dir).filter((n) => REPAIRED_RE.test(n));

describe('compose repair intermediates', () => {
  it('composes from the repaired leg and removes the intermediate when the compose succeeds', async () => {
    const root = tmpRoot('ok');
    try {
      const mgr = makeManager(root);
      const { segDir, candidates } = mkRecording(root, 'rec-ok');
      let muxArgs = null;
      const res = await mgr.runComposeJob({
        arn: 'arn:local:ivs:channel/r', recordingId: 'rec-ok', segDir, candidates,
        jobId: 'job-ok', probeFn, spawnFn: muxSpawn({ onStart: (a) => { muxArgs = a; } }),
      });
      assert.strictEqual(res.ok, true);
      assert.deepStrictEqual(res.report.repairedLegIds, ['leg-001']);
      assert.ok(muxArgs.some((a) => REPAIRED_RE.test(path.basename(String(a)))), 'the mux read the repaired leg');
      assert.deepStrictEqual(repairedIn(segDir), [], 'no repair intermediate left behind');
      assert.ok(fs.existsSync(path.join(segDir, 'composed.mp4')));
      assert.ok(fs.existsSync(candidates[0].file), 'the original leg is kept');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('removes the intermediate when the final mux fails', async () => {
    const root = tmpRoot('fail');
    try {
      const mgr = makeManager(root);
      const { segDir, candidates } = mkRecording(root, 'rec-fail');
      await assert.rejects(
        mgr.runComposeJob({
          arn: 'arn:local:ivs:channel/r', recordingId: 'rec-fail', segDir, candidates,
          jobId: 'job-fail', probeFn, spawnFn: muxSpawn({ code: 1 }),
        }),
        (err) => err.code === 'ComposeFailed',
      );
      assert.deepStrictEqual(repairedIn(segDir), []);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('does not remove the intermediate a concurrent job on the same recording is still composing from', async () => {
    const root = tmpRoot('concurrent');
    try {
      const mgr = makeManager(root);
      const { segDir, candidates } = mkRecording(root, 'rec-two');
      const base = { arn: 'arn:local:ivs:channel/r', recordingId: 'rec-two', segDir, candidates, probeFn };

      let releaseSlow;
      const gate = new Promise((resolve) => { releaseSlow = resolve; });
      let slowStarted;
      const started = new Promise((resolve) => { slowStarted = resolve; });
      let slowInputs = null;
      const slow = mgr.runComposeJob({
        ...base, jobId: 'job-slow',
        spawnFn: muxSpawn({
          gate,
          onStart: (a) => { slowInputs = a.filter((x) => REPAIRED_RE.test(path.basename(String(x)))); slowStarted(); },
        }),
      });
      await started;
      assert.strictEqual(slowInputs.length, 1);

      const fast = await mgr.runComposeJob({ ...base, jobId: 'job-fast', spawnFn: muxSpawn() });
      assert.strictEqual(fast.ok, true);
      assert.ok(fs.existsSync(slowInputs[0]), 'the running job still has its repaired input');

      releaseSlow();
      assert.strictEqual((await slow).ok, true);
      assert.deepStrictEqual(repairedIn(segDir), [], 'both jobs cleaned up after themselves');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('local-media janitor and a leftover repair intermediate', () => {
  it('removes a stale leftover and with it the recording directory', () => {
    const root = tmpRoot('janitor');
    try {
      const now = Date.parse('2026-01-02T00:00:00Z');
      const longAgo = new Date(now - 3 * 60 * 60 * 1000);
      const recordingId = 'rec-left';
      const segDir = path.join(root, 'arn_local_ivs_channel_r', recordingId);
      fs.mkdirSync(segDir, { recursive: true });
      const legKey = `arn_local_ivs_channel_r/${recordingId}/peer_leg-001.mp4`;
      const record = {
        recordingId,
        destination: 's3',
        _storage: { destination: 's3' },
        endedAt: longAgo.toISOString(),
        uploadStatus: 'ok',
        segments: [],
        tracks: [{ legId: 'leg-001', key: legKey, file: path.join(segDir, 'peer_leg-001.mp4'), url: `s3://b/${legKey}`, size: 10 }],
        composeStatus: 'ok',
        composedSegment: { key: `arn_local_ivs_channel_r/${recordingId}/composed.mp4`, url: 's3://b/composed.mp4', size: 20 },
      };
      fs.writeFileSync(path.join(segDir, 'record.json'), JSON.stringify(record));
      fs.writeFileSync(path.join(segDir, 'peer_leg-001.mp4'), Buffer.alloc(10));
      fs.writeFileSync(path.join(segDir, 'composed.mp4'), Buffer.alloc(20));
      fs.writeFileSync(path.join(segDir, 'peer_leg-001.repaired.mp4'), Buffer.alloc(30));
      fs.writeFileSync(path.join(segDir, 'peer_leg-001.repaired-job-1.mp4'), Buffer.alloc(30));
      for (const n of fs.readdirSync(segDir)) fs.utimesSync(path.join(segDir, n), longAgo, longAgo);

      const janitor = new LocalRecordingJanitor({ outputDir: root, graceMs: 60 * 60 * 1000, now: () => now });
      const summary = janitor.runOnce();
      assert.strictEqual(summary.dirsRemoved, 1);
      assert.strictEqual(fs.existsSync(segDir), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
