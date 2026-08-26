/**
 * compose-on-demand unit tests — server-side compose-grid post-processing.
 *
 * Covers:
 *   - selectComposeInputs filtering criteria (empty / missing / no-media /
 *     short / video-only / audio-only / probe-fail).
 *   - Redis lock acquire/release behavior (SET NX + Lua compare-delete).
 *   - 202 + GET poll lifecycle (queued → running → ok / failed) via
 *     enqueueComposeJob + getComposeJob.
 *   - 409 paths: lock-held returns existing jobId, wrong-pod refused,
 *     in-progress refused without override.
 *   - Atomic rename behavior on ffmpeg failure (composed.prev.mp4 restored).
 *   - Degraded status when output duration < 0.9 × max(kept durations).
 *   - buildRefinedComposeArgv shape.
 *
 * Mocks fs (where needed) + spawn + ffprobe via the explicit injection
 * surface added to runComposeJob (probeFn + spawnFn).
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { EventEmitter } = require('events');
const RecordingManager = require('../../src/recording/RecordingManager');

// In-memory Redis stub modeled on the node-redis v4 surface used by
// RecordingManager (`set(key, value, { NX, EX })`, `get`, `del`, `eval`,
// `lRange`, `lSet`).
function makeMockRedis() {
  const kv = new Map();
  const lists = new Map();
  return {
    connected: true,
    client: {
      async set(key, value, opts) {
        if (opts && opts.NX && kv.has(key)) return null;
        kv.set(key, value);
        return 'OK';
      },
      async get(key) { return kv.has(key) ? kv.get(key) : null; },
      async del(key) {
        const had = kv.delete(key);
        return had ? 1 : 0;
      },
      async eval(script, { keys, arguments: args }) {
        const k = keys[0];
        const expected = args[0];
        if (kv.get(k) === expected) { kv.delete(k); return 1; }
        return 0;
      },
      async lRange(key, start, end) {
        const arr = lists.get(key) || [];
        if (end === -1) end = arr.length - 1;
        return arr.slice(start, end + 1);
      },
      async lSet(key, idx, value) {
        const arr = lists.get(key) || [];
        if (idx < 0 || idx >= arr.length) throw new Error('lSet OOR');
        arr[idx] = value;
        lists.set(key, arr);
        return 'OK';
      },
      async rPush(key, value) {
        const arr = lists.get(key) || [];
        arr.push(value);
        lists.set(key, arr);
        return arr.length;
      },
    },
    _kv: kv,
    _lists: lists,
  };
}

function makeChannelStore(redis) {
  return { redis, get: async () => null, resolveByKey: async () => null };
}

function makeManager({ tmpDir, redis }) {
  return new RecordingManager({
    router: null,
    transportManager: null,
    channelStore: makeChannelStore(redis),
    roomManager: null,
    meshPipeManager: null,
    webhookDispatcher: null,
    coordination: null,
    uploadRetry: null,
    recordingRepair: null,
    streamEventsHub: null,
    outputDir: tmpDir,
  });
}

// Synthetic spawn that emits a stderr 'time=' line then exits with `code`.
// If `writeFile` is provided, the side-effect creates that path so the
// runComposeJob atomic rename + stat check succeed.
function makeMockSpawn({ code = 0, writeFile = null, stderr = 'time=00:00:01.00 frame=30\n' } = {}) {
  return function (cmd, _args, _opts) {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = function () { proc.killed = true; };
    proc.killed = false;
    proc.exitCode = null;
    setImmediate(() => {
      try { proc.stderr.emit('data', Buffer.from(stderr)); } catch (_) {}
      if (writeFile) {
        try { fs.writeFileSync(writeFile, Buffer.alloc(2048, 0xff)); } catch (_) {}
      }
      proc.exitCode = code;
      proc.emit('exit', code, null);
    });
    return proc;
  };
}

function mkRecordingDirs(root, arn, recordingId) {
  const arnSafe = arn.replace(/[^a-zA-Z0-9._-]/g, '_');
  const segDir = path.join(root, arnSafe, recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  return segDir;
}

describe('selectComposeInputs — filtering criteria', () => {
  it('skips missing, empty, no-media, short legs; flags probe-fail as repair', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-sel-'));
    try {
      const mgr = makeManager({ tmpDir: tmp, redis: makeMockRedis() });
      const okFile = path.join(tmp, 'peer_leg-001.mp4');
      const emptyFile = path.join(tmp, 'peer_leg-002.mp4');
      const probeFailFile = path.join(tmp, 'peer_leg-003.mp4');
      const shortFile = path.join(tmp, 'peer_leg-004.mp4');
      const noMediaFile = path.join(tmp, 'peer_leg-005.mp4');
      fs.writeFileSync(okFile, Buffer.alloc(4096, 0xab));
      fs.writeFileSync(emptyFile, Buffer.alloc(0));
      fs.writeFileSync(probeFailFile, Buffer.alloc(512, 0x00));
      fs.writeFileSync(shortFile, Buffer.alloc(512, 0xcd));
      fs.writeFileSync(noMediaFile, Buffer.alloc(2048, 0xef));

      const probeFn = async (file) => {
        if (file === okFile) {
          return { ok: true, durationMs: 5000, hasVideo: true, hasAudio: true, codecVideo: 'h264', codecAudio: 'aac', error: null };
        }
        if (file === probeFailFile) {
          return { ok: false, error: 'truncated trailing moof' };
        }
        if (file === shortFile) {
          return { ok: true, durationMs: 100, hasVideo: true, hasAudio: true, codecVideo: 'h264', codecAudio: 'aac' };
        }
        if (file === noMediaFile) {
          return { ok: true, durationMs: 5000, hasVideo: false, hasAudio: false, codecVideo: null, codecAudio: null };
        }
        return { ok: false, error: 'unexpected' };
      };

      const candidates = [
        { legId: 'leg-001', file: okFile },
        { legId: 'leg-002', file: emptyFile },
        { legId: 'leg-003', file: probeFailFile },
        { legId: 'leg-004', file: shortFile },
        { legId: 'leg-005', file: noMediaFile },
        { legId: 'leg-006', file: path.join(tmp, 'does-not-exist.mp4') },
      ];

      const r = await mgr.selectComposeInputs(candidates, { minLegDurationMs: 500, probeFn });
      assert.strictEqual(r.kept.length, 1, 'only the ok leg passes triage');
      assert.strictEqual(r.kept[0].legId, 'leg-001');
      assert.strictEqual(r.repairCandidates.length, 1, 'probe-fail goes to repair');
      assert.strictEqual(r.repairCandidates[0].legId, 'leg-003');
      const skipReasons = r.skipped.map((s) => s.legId);
      assert.ok(skipReasons.includes('leg-002'), 'empty leg skipped');
      assert.ok(skipReasons.includes('leg-004'), 'short leg skipped');
      assert.ok(skipReasons.includes('leg-005'), 'no-media leg skipped');
      assert.ok(skipReasons.includes('leg-006'), 'missing leg skipped');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('marks audio-only / video-only legs with synthetic flag', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-syn-'));
    try {
      const mgr = makeManager({ tmpDir: tmp, redis: makeMockRedis() });
      const audioOnly = path.join(tmp, 'peer_leg-010.mp4');
      const videoOnly = path.join(tmp, 'peer_leg-011.mp4');
      fs.writeFileSync(audioOnly, Buffer.alloc(2048, 0x01));
      fs.writeFileSync(videoOnly, Buffer.alloc(2048, 0x02));
      const probeFn = async (file) => {
        if (file === audioOnly) {
          return { ok: true, durationMs: 4000, hasVideo: false, hasAudio: true };
        }
        return { ok: true, durationMs: 4000, hasVideo: true, hasAudio: false };
      };
      const r = await mgr.selectComposeInputs(
        [{ legId: 'leg-010', file: audioOnly }, { legId: 'leg-011', file: videoOnly }],
        { minLegDurationMs: 500, probeFn },
      );
      assert.strictEqual(r.kept.length, 2);
      const byId = Object.fromEntries(r.kept.map((k) => [k.legId, k]));
      assert.strictEqual(byId['leg-010'].synthetic, 'video', 'audio-only needs synthetic video tile');
      assert.strictEqual(byId['leg-011'].synthetic, 'audio', 'video-only needs synthetic silent audio');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('buildRefinedComposeArgv — argv shape', () => {
  it('emits expected ffmpeg flags + xstack layout for 2 inputs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-argv-'));
    try {
      const mgr = makeManager({ tmpDir: tmp, redis: makeMockRedis() });
      const inputs = [
        { legId: 'leg-001', file: '/a.mp4', hasVideo: true, hasAudio: true, durationMs: 5000 },
        { legId: 'leg-002', file: '/b.mp4', hasVideo: true, hasAudio: true, durationMs: 5000 },
      ];
      const { argv, cols, rows } = mgr.buildRefinedComposeArgv(inputs, '/out.mp4');
      assert.strictEqual(cols, 2);
      assert.strictEqual(rows, 1);
      const joined = argv.join(' ');
      // Required flags from the spec.
      assert.ok(joined.includes('+genpts+discardcorrupt'), 'fflags present');
      assert.ok(joined.includes('-err_detect ignore_err'));
      assert.ok(joined.includes('-threads 2'));
      assert.ok(joined.includes('setpts=PTS-STARTPTS'));
      assert.ok(joined.includes('amix=inputs=2'), 'amix=2 for 2 audio inputs');
      assert.ok(joined.includes('dynaudnorm=f=200:g=5'));
      assert.ok(joined.includes('-c:v libx264'));
      assert.ok(joined.includes('-preset veryfast'));
      assert.ok(joined.includes('-crf 22'));
      assert.ok(joined.includes('-g 60'));
      assert.ok(joined.includes('-pix_fmt yuv420p'));
      assert.ok(joined.includes('-c:a aac'));
      assert.ok(joined.includes('-b:a 128k'));
      assert.ok(joined.includes('-ar 48000'));
      assert.ok(joined.includes('-max_muxing_queue_size 1024'));
      assert.ok(joined.includes('-movflags +faststart'));
      assert.ok(joined.includes('xstack=inputs=2'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('compose-lock — acquire & release', () => {
  it('SET NX returns null on second acquire; release Lua compare-and-deletes only matching token', async () => {
    const redis = makeMockRedis();
    const mgr = makeManager({ tmpDir: os.tmpdir(), redis });
    const arn = 'arn:test:ch:1';
    const recordingId = 'rec-A';
    const lock1 = await mgr._acquireComposeLock(arn, recordingId);
    assert.ok(lock1 && lock1.token, 'first acquire wins');
    const lock2 = await mgr._acquireComposeLock(arn, recordingId);
    assert.strictEqual(lock2, null, 'second acquire is rejected by NX');
    await lock1.release();
    const lock3 = await mgr._acquireComposeLock(arn, recordingId);
    assert.ok(lock3 && lock3.token, 'after release the lock is reacquirable');
    // Tamper: poke a different token in, then release(lock3) — should be a no-op.
    redis._kv.set(`compose-lock:${arn}:${recordingId}`, 'someone-else');
    await lock3.release();
    assert.strictEqual(redis._kv.get(`compose-lock:${arn}:${recordingId}`), 'someone-else',
      'release Lua must NOT clobber a successor token');
  });
});

describe('runComposeJob — happy path + degraded + failed', () => {
  it('writes composed.mp4, updates redis list, returns composeStatus=ok', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-ok-'));
    try {
      const redis = makeMockRedis();
      const arn = 'arn:t:ch:1';
      const recordingId = 'rec-1';
      const segDir = mkRecordingDirs(tmp, arn, recordingId);
      const fileA = path.join(segDir, 'peer_leg-001.mp4');
      const fileB = path.join(segDir, 'peer_leg-002.mp4');
      fs.writeFileSync(fileA, Buffer.alloc(8192, 0x11));
      fs.writeFileSync(fileB, Buffer.alloc(8192, 0x22));
      // Seed a recording record in the list.
      const arnSafe = arn.replace(/[^a-zA-Z0-9._-]/g, '_');
      const segPath = path.join(tmp, arnSafe, recordingId);
      await redis.client.rPush(`recordings:${arn}`, JSON.stringify({
        recordingId, arn, endedAt: '2026-06-01T00:00:00.000Z', nodeId: null, path: segPath,
      }));
      // Probe says both files are 5s av; output (composed.mp4) will also probe to 5s.
      const probeFn = async (file) => ({
        ok: true, durationMs: 5000, hasVideo: true, hasAudio: true,
        codecVideo: 'h264', codecAudio: 'aac', error: null,
      });
      const composedOut = path.join(segDir, 'composed.mp4.tmp-job1');
      const mgr = makeManager({ tmpDir: tmp, redis });
      // Stub the duration probe used after ffmpeg exits to return 5s.
      mgr._probeComposedDurationMs = async () => 5000;
      const spawnFn = makeMockSpawn({ code: 0, writeFile: composedOut });

      const result = await mgr.runComposeJob({
        arn, recordingId, segDir,
        candidates: [
          { legId: 'leg-001', file: fileA },
          { legId: 'leg-002', file: fileB },
        ],
        jobId: 'job1',
        probeFn,
        spawnFn,
      });
      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.composeStatus, 'ok');
      assert.ok(fs.existsSync(path.join(segDir, 'composed.mp4')), 'composed.mp4 written atomically');
      // Redis list updated.
      const items = await redis.client.lRange(`recordings:${arn}`, 0, -1);
      const parsed = JSON.parse(items[0]);
      assert.strictEqual(parsed.composeStatus, 'ok');
      assert.ok(parsed.composedSegment);
      assert.strictEqual(parsed.composedSegment.legCount, 2);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('flags composeStatus=degraded when output duration < 0.9 × max kept duration', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-deg-'));
    try {
      const redis = makeMockRedis();
      const arn = 'arn:t:ch:2';
      const recordingId = 'rec-deg';
      const segDir = mkRecordingDirs(tmp, arn, recordingId);
      const fileA = path.join(segDir, 'peer_leg-001.mp4');
      const fileB = path.join(segDir, 'peer_leg-002.mp4');
      fs.writeFileSync(fileA, Buffer.alloc(8192, 0x11));
      fs.writeFileSync(fileB, Buffer.alloc(8192, 0x22));
      await redis.client.rPush(`recordings:${arn}`, JSON.stringify({
        recordingId, arn, endedAt: 'x', path: segDir,
      }));
      const probeFn = async () => ({ ok: true, durationMs: 10000, hasVideo: true, hasAudio: true });
      const composedOut = path.join(segDir, 'composed.mp4.tmp-jobD');
      const mgr = makeManager({ tmpDir: tmp, redis });
      // Output probes to only 50% of max kept duration → degraded.
      mgr._probeComposedDurationMs = async () => 5000;
      const spawnFn = makeMockSpawn({ code: 0, writeFile: composedOut });

      const result = await mgr.runComposeJob({
        arn, recordingId, segDir,
        candidates: [
          { legId: 'leg-001', file: fileA },
          { legId: 'leg-002', file: fileB },
        ],
        jobId: 'jobD',
        probeFn,
        spawnFn,
      });
      assert.strictEqual(result.composeStatus, 'degraded');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('rolls back to composed.prev.mp4 when ffmpeg exits nonzero', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-roll-'));
    try {
      const redis = makeMockRedis();
      const arn = 'arn:t:ch:3';
      const recordingId = 'rec-roll';
      const segDir = mkRecordingDirs(tmp, arn, recordingId);
      const fileA = path.join(segDir, 'peer_leg-001.mp4');
      const fileB = path.join(segDir, 'peer_leg-002.mp4');
      fs.writeFileSync(fileA, Buffer.alloc(8192, 0x11));
      fs.writeFileSync(fileB, Buffer.alloc(8192, 0x22));
      const composedPath = path.join(segDir, 'composed.mp4');
      const sentinel = Buffer.from('I am the previous composed file');
      fs.writeFileSync(composedPath, sentinel);
      await redis.client.rPush(`recordings:${arn}`, JSON.stringify({ recordingId, arn, endedAt: 'x', path: segDir }));
      const probeFn = async () => ({ ok: true, durationMs: 5000, hasVideo: true, hasAudio: true });
      const mgr = makeManager({ tmpDir: tmp, redis });
      mgr._probeComposedDurationMs = async () => 5000;
      // spawn exits 1, no output file created → atomic rename must NOT happen,
      // and composed.prev must be restored to composed.mp4.
      const spawnFn = makeMockSpawn({ code: 1, writeFile: null });

      await assert.rejects(
        mgr.runComposeJob({
          arn, recordingId, segDir,
          candidates: [
            { legId: 'leg-001', file: fileA },
            { legId: 'leg-002', file: fileB },
          ],
          jobId: 'jobR',
          probeFn, spawnFn,
        }),
        (err) => err.code === 'ComposeFailed',
      );
      const restored = fs.readFileSync(composedPath);
      assert.deepStrictEqual(restored, sentinel, 'previous composed.mp4 restored after ffmpeg failure');
      // No leftover .tmp- files.
      const leftovers = fs.readdirSync(segDir).filter((f) => /^composed\.mp4\.tmp-/.test(f));
      assert.deepStrictEqual(leftovers, []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  // A single viable leg is now composable (1x1 canvas) — that is what makes
  // solo recordings playable. Only "nothing viable at all" is fatal.
  it('throws NoViableInputs when kept.length === 0', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-nvi-'));
    try {
      const mgr = makeManager({ tmpDir: tmp, redis: makeMockRedis() });
      mgr._probeComposedDurationMs = async () => 5000;
      const segDir = mkRecordingDirs(tmp, 'arn:nvi', 'rec-nvi');
      const probeFn = async () => ({ ok: false, error: 'corrupt' });
      await assert.rejects(
        mgr.runComposeJob({
          arn: 'arn:nvi', recordingId: 'rec-nvi', segDir,
          candidates: [{ legId: 'leg-001', file: path.join(segDir, 'missing.mp4') }],
          jobId: 'jobNVI',
          probeFn,
          spawnFn: makeMockSpawn({ code: 0 }),
        }),
        (err) => err.code === 'NoViableInputs',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('enqueueComposeJob — lifecycle + dedup + semaphore', () => {
  it('returns 202-equivalent payload, transitions to running, and getComposeJob reads the record', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-lc-'));
    try {
      const redis = makeMockRedis();
      const arn = 'arn:lc';
      const recordingId = 'rec-lc';
      const segDir = mkRecordingDirs(tmp, arn, recordingId);
      const fileA = path.join(segDir, 'peer_leg-001.mp4');
      const fileB = path.join(segDir, 'peer_leg-002.mp4');
      fs.writeFileSync(fileA, Buffer.alloc(8192, 0x11));
      fs.writeFileSync(fileB, Buffer.alloc(8192, 0x22));
      await redis.client.rPush(`recordings:${arn}`, JSON.stringify({ recordingId, arn, endedAt: 'x', path: segDir }));
      const mgr = makeManager({ tmpDir: tmp, redis });
      mgr._probeComposedDurationMs = async () => 5000;
      // Patch runComposeJob with one that synthesizes composed.mp4 quickly so
      // enqueueComposeJob's setImmediate path terminates deterministically.
      const orig = mgr.runComposeJob.bind(mgr);
      mgr.runComposeJob = async (opts) => {
        const composedTmp = path.join(opts.segDir, `composed.mp4.tmp-${opts.jobId}`);
        // Inject our spawn + probe so the real runComposeJob does real work.
        return orig({
          ...opts,
          probeFn: async () => ({ ok: true, durationMs: 5000, hasVideo: true, hasAudio: true }),
          spawnFn: makeMockSpawn({ code: 0, writeFile: composedTmp }),
        });
      };
      const kicked = await mgr.enqueueComposeJob({
        arn, recordingId, segDir,
        candidates: [
          { legId: 'leg-001', file: fileA },
          { legId: 'leg-002', file: fileB },
        ],
      });
      assert.ok(kicked.composeJobId);
      assert.strictEqual(kicked.status, 'queued');
      // Wait for the detached compose to finish.
      let job;
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 30));
        job = await mgr.getComposeJob(kicked.composeJobId);
        if (job && (job.status === 'ok' || job.status === 'failed')) break;
      }
      assert.ok(job, 'job record present');
      assert.strictEqual(job.status, 'ok', 'job reaches terminal ok');
      assert.strictEqual(job.progressPct, 100);
      assert.ok(job.composedSegment);
      // Semaphore released.
      assert.strictEqual(mgr.composeSemaphoreDepth().inUse, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('dedupes a second enqueue for the same (arn, recordingId) to the in-flight jobId', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-dd-'));
    try {
      const redis = makeMockRedis();
      const arn = 'arn:dd';
      const recordingId = 'rec-dd';
      const segDir = mkRecordingDirs(tmp, arn, recordingId);
      const fileA = path.join(segDir, 'peer_leg-001.mp4');
      const fileB = path.join(segDir, 'peer_leg-002.mp4');
      fs.writeFileSync(fileA, Buffer.alloc(8192, 0x11));
      fs.writeFileSync(fileB, Buffer.alloc(8192, 0x22));
      const mgr = makeManager({ tmpDir: tmp, redis });
      // Make runComposeJob hang so the lock + byrec pointer survive.
      mgr.runComposeJob = async () => new Promise(() => {});
      const first = await mgr.enqueueComposeJob({
        arn, recordingId, segDir,
        candidates: [
          { legId: 'leg-001', file: fileA },
          { legId: 'leg-002', file: fileB },
        ],
      });
      assert.strictEqual(first.dedup, false);
      const second = await mgr.enqueueComposeJob({
        arn, recordingId, segDir,
        candidates: [
          { legId: 'leg-001', file: fileA },
          { legId: 'leg-002', file: fileB },
        ],
      });
      assert.strictEqual(second.composeJobId, first.composeJobId);
      assert.strictEqual(second.dedup, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('returns ComposeQueueFull when semaphore is saturated', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-full-'));
    try {
      const redis = makeMockRedis();
      const mgr = makeManager({ tmpDir: tmp, redis });
      // Manually saturate the semaphore.
      mgr._composeSemaphore.inUse = mgr._composeSemaphore.capacity;
      await assert.rejects(
        mgr.enqueueComposeJob({
          arn: 'arn:full', recordingId: 'rec-full', segDir: tmp, candidates: [],
        }),
        (err) => err.code === 'ComposeQueueFull',
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('updateComposedSegment — persistence', () => {
  it('updates the matching recording entry in redis + on-disk record.json', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-upd-'));
    try {
      const redis = makeMockRedis();
      const arn = 'arn:upd';
      const recordingId = 'rec-upd';
      const segDir = mkRecordingDirs(tmp, arn, recordingId);
      const rec = { recordingId, arn, path: segDir, endedAt: 'x' };
      fs.writeFileSync(path.join(segDir, 'record.json'), JSON.stringify(rec));
      await redis.client.rPush(`recordings:${arn}`, JSON.stringify(rec));
      const mgr = makeManager({ tmpDir: tmp, redis });
      const segment = { key: 'k', url: 'u', size: 100, legCount: 2 };
      const ok = await mgr.updateComposedSegment(arn, recordingId, segment, 'ok', { wallMs: 12345 });
      assert.strictEqual(ok, true);
      const items = await redis.client.lRange(`recordings:${arn}`, 0, -1);
      const parsed = JSON.parse(items[0]);
      assert.deepStrictEqual(parsed.composedSegment, segment);
      assert.strictEqual(parsed.composeStatus, 'ok');
      assert.strictEqual(parsed.composeReport.wallMs, 12345);
      const onDisk = JSON.parse(fs.readFileSync(path.join(segDir, 'record.json'), 'utf8'));
      assert.deepStrictEqual(onDisk.composedSegment, segment);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('v3 windowed compose — argv builders', () => {
  it('_composeWindowVideoArgv emits xstack for the leg count, no audio', () => {
    const mgr = makeManager({ tmpDir: os.tmpdir(), redis: makeMockRedis() });
    const argv = mgr._composeWindowVideoArgv({
      legsInWindow: [
        { file: '/a.mp4', hasVideo: true, hasAudio: false, legOffsetInFileMs: 0 },
        { file: '/b.mp4', hasVideo: true, hasAudio: false, legOffsetInFileMs: 0 },
        { file: '/c.mp4', hasVideo: true, hasAudio: false, legOffsetInFileMs: 0 },
      ],
      windowDurMs: 10000,
      outputFile: '/out/win-001.mp4',
    });
    const joined = argv.join(' ');
    assert.ok(joined.includes('xstack=inputs=3'), '3-tile xstack');
    // 3-tile layout uses centered third tile.
    assert.ok(joined.includes('320_360'), 'centered third tile offset (half tileW=320, tileH=360)');
    assert.ok(joined.includes('-an'), 'video-only (no audio map)');
    assert.ok(joined.includes('-c:v libx264'));
    assert.ok(joined.includes('-pix_fmt yuv420p'));
    assert.ok(joined.includes('-f mp4'));
  });

  it('_composeWindowVideoArgv uses pre-input -ss for fast seek', () => {
    const mgr = makeManager({ tmpDir: os.tmpdir(), redis: makeMockRedis() });
    const argv = mgr._composeWindowVideoArgv({
      legsInWindow: [
        { file: '/a.mp4', hasVideo: true, legOffsetInFileMs: 30000 }, // 30s into the file
      ],
      windowDurMs: 15000,
      outputFile: '/out/win-002.mp4',
    });
    const idxSS = argv.indexOf('-ss');
    const idxI = argv.indexOf('-i');
    assert.ok(idxSS >= 0 && idxI > idxSS, '-ss must appear before -i for fast seek');
    assert.strictEqual(argv[idxSS + 1], '30.000');
  });

  it('_composeWindowVideoArgv synthesizes a color tile for video-missing leg', () => {
    const mgr = makeManager({ tmpDir: os.tmpdir(), redis: makeMockRedis() });
    const argv = mgr._composeWindowVideoArgv({
      legsInWindow: [
        { file: '/a.mp4', hasVideo: true, legOffsetInFileMs: 0 },
        { file: '/b.mp4', hasVideo: false, synthetic: 'video', legOffsetInFileMs: 0 },
      ],
      windowDurMs: 5000,
      outputFile: '/out/win-003.mp4',
    });
    const joined = argv.join(' ');
    assert.ok(joined.includes('color=c=0x202428'), 'placeholder color tile');
  });

  it('_composeAudioMixArgv emits adelay per leg + amix', () => {
    const mgr = makeManager({ tmpDir: os.tmpdir(), redis: makeMockRedis() });
    const argv = mgr._composeAudioMixArgv({
      legs: [
        { file: '/a.mp4', hasAudio: true, startedAtMs: 0,     endedAtMs: 60000 },
        { file: '/b.mp4', hasAudio: true, startedAtMs: 30000, endedAtMs: 60000 },
      ],
      recordingDurationMs: 60000,
      outputFile: '/out/audio.m4a',
    });
    const joined = argv.join(' ');
    assert.ok(joined.includes('adelay=0|0'), 'leg-0 has zero delay');
    assert.ok(joined.includes('adelay=30000|30000'), 'leg-1 delayed by 30000ms');
    assert.ok(joined.includes('amix=inputs=2'), 'amix across 2 legs');
    assert.ok(joined.includes('duration=longest'));
    assert.ok(joined.includes('dynaudnorm'));
    assert.ok(joined.includes('-c:a aac'));
    // -t must clamp to recording duration (60s).
    const tIdx = argv.indexOf('-t');
    assert.strictEqual(argv[tIdx + 1], '60.000');
  });

  it('_composeAudioMixArgv synthesizes anullsrc for audio-missing leg', () => {
    const mgr = makeManager({ tmpDir: os.tmpdir(), redis: makeMockRedis() });
    const argv = mgr._composeAudioMixArgv({
      legs: [
        { file: '/a.mp4', hasAudio: true, synthetic: null, startedAtMs: 0, endedAtMs: 30000 },
        { file: '/b.mp4', hasAudio: false, synthetic: 'audio', startedAtMs: 10000, endedAtMs: 30000 },
      ],
      recordingDurationMs: 30000,
      outputFile: '/out/audio.m4a',
    });
    const joined = argv.join(' ');
    assert.ok(joined.includes('anullsrc=r=48000:cl=stereo'), 'synthesizes silent audio for video-only leg');
  });

  it('_composeConcatMuxArgv emits concat demuxer + audio mux with -c copy', () => {
    const mgr = makeManager({ tmpDir: os.tmpdir(), redis: makeMockRedis() });
    const argv = mgr._composeConcatMuxArgv({
      concatListFile: '/scratch/list.txt',
      audioFile: '/scratch/audio.m4a',
      outputFile: '/out/composed.mp4',
    });
    const joined = argv.join(' ');
    assert.ok(joined.includes('-f concat'));
    assert.ok(joined.includes('-safe 0'));
    assert.ok(joined.includes('-c:v copy'), 'video stream-copied, never re-encoded');
    assert.ok(joined.includes('-c:a copy'), 'audio stream-copied');
    assert.ok(joined.includes('-map 0:v:0'));
    assert.ok(joined.includes('-map 1:a:0'));
    assert.ok(joined.includes('-movflags +faststart'));
  });
});

describe('v3 windowed compose — plan orchestrator', () => {
  it('3-person call with mid-call join produces 2 presence windows', () => {
    const mgr = makeManager({ tmpDir: os.tmpdir(), redis: makeMockRedis() });
    const segDir = '/scratch';
    const plan = mgr._buildWindowedComposePlan({
      kept: [
        { legId: 'leg-001', file: '/a.mp4', hasVideo: true, hasAudio: true, durationMs: 60000 },
        { legId: 'leg-002', file: '/b.mp4', hasVideo: true, hasAudio: true, durationMs: 30000 },
      ],
      tracks: [
        { legId: 'leg-001', file: '/a.mp4', startedAtMs: 0,     endedAtMs: 60000 },
        { legId: 'leg-002', file: '/b.mp4', startedAtMs: 30000, endedAtMs: 60000 },
      ],
      recordingDurationMs: 60000,
      segDir,
      composedTmp: '/out/composed.mp4.tmp-J',
      jobId: 'J',
    });
    assert.strictEqual(plan.windowCount, 2, '0..30 (just alice) + 30..60 (both)');
    // largest window has 2 legs → 2×1 layout (sideways).
    assert.strictEqual(plan.maxCols, 2);
    assert.strictEqual(plan.maxRows, 1);
    // finalArgv is concat-mux.
    const joined = plan.finalArgv.join(' ');
    assert.ok(joined.includes('-f concat'));
  });

  it('cleanup() removes window scratch files + audio + list', () => {
    const mgr = makeManager({ tmpDir: os.tmpdir(), redis: makeMockRedis() });
    const segDir = fs.mkdtempSync(path.join(os.tmpdir(), 'plan-cleanup-'));
    try {
      const plan = mgr._buildWindowedComposePlan({
        kept: [
          { legId: 'leg-001', file: '/a.mp4', hasVideo: true, hasAudio: true, durationMs: 60000 },
        ],
        tracks: [
          { legId: 'leg-001', file: '/a.mp4', startedAtMs: 0, endedAtMs: 60000 },
        ],
        recordingDurationMs: 60000,
        segDir,
        composedTmp: path.join(segDir, 'composed.mp4.tmp-J2'),
        jobId: 'J2',
      });
      // Touch all scratch files so cleanup can remove them.
      const winFile = path.join(segDir, 'compose-win-001.tmp-J2.mp4');
      const audioFile = path.join(segDir, 'compose-audio.tmp-J2.m4a');
      const listFile = path.join(segDir, 'compose-list.tmp-J2.txt');
      fs.writeFileSync(winFile, 'x');
      fs.writeFileSync(audioFile, 'x');
      fs.writeFileSync(listFile, 'x');
      plan.cleanup();
      assert.strictEqual(fs.existsSync(winFile), false);
      assert.strictEqual(fs.existsSync(audioFile), false);
      assert.strictEqual(fs.existsSync(listFile), false);
    } finally {
      fs.rmSync(segDir, { recursive: true, force: true });
    }
  });
});

describe('v3 windowed compose — runComposeJob windowed branch', () => {
  it('uses windowed pipeline when tracks + recordingDurationMs supplied; cleans scratch on success', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-windowed-'));
    try {
      const redis = makeMockRedis();
      const arn = 'arn:t:windowed:1';
      const recordingId = 'rec-win-1';
      const segDir = mkRecordingDirs(tmp, arn, recordingId);
      const fileA = path.join(segDir, 'peer_leg-001.mp4');
      const fileB = path.join(segDir, 'peer_leg-002.mp4');
      fs.writeFileSync(fileA, Buffer.alloc(8192, 0x11));
      fs.writeFileSync(fileB, Buffer.alloc(8192, 0x22));
      await redis.client.rPush(`recordings:${arn}`, JSON.stringify({
        recordingId, arn, endedAt: '2026-06-01T00:00:00.000Z', path: segDir,
      }));
      const probeFn = async () => ({
        ok: true, durationMs: 60000, hasVideo: true, hasAudio: true,
        codecVideo: 'h264', codecAudio: 'aac',
      });

      // Spawn mock: for any output mentioned in argv (the last positional
      // arg ending in .mp4 / .m4a), write a small file so subsequent steps
      // succeed. Also drop the final composed.mp4.tmp file for the rename.
      const spawnCalls = [];
      const spawnFn = (cmd, args) => {
        spawnCalls.push({ cmd, args });
        const outFile = args[args.length - 1];
        const proc = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => { proc.killed = true; };
        proc.killed = false;
        proc.exitCode = null;
        setImmediate(() => {
          // Last argv is the output path. Write a stub file so subsequent
          // pipeline steps + the rename check succeed.
          if (typeof outFile === 'string' && !outFile.startsWith('-')) {
            try { fs.writeFileSync(outFile, Buffer.alloc(2048, 0xff)); } catch (_) {}
          }
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
        });
        return proc;
      };

      const mgr = makeManager({ tmpDir: tmp, redis });
      mgr._probeComposedDurationMs = async () => 60000;

      const result = await mgr.runComposeJob({
        arn, recordingId, segDir,
        candidates: [
          { legId: 'leg-001', file: fileA },
          { legId: 'leg-002', file: fileB },
        ],
        tracks: [
          { legId: 'leg-001', file: fileA, startedAtMs: 0,     endedAtMs: 60000 },
          { legId: 'leg-002', file: fileB, startedAtMs: 30000, endedAtMs: 60000 },
        ],
        recordingDurationMs: 60000,
        jobId: 'jobW1',
        probeFn,
        spawnFn,
      });

      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.composeStatus, 'ok');
      assert.ok(fs.existsSync(path.join(segDir, 'composed.mp4')), 'composed.mp4 written');
      // Pre-pass should have produced ≥3 spawns: 2 windows + 1 audio + 1 final mux.
      assert.ok(spawnCalls.length >= 4, `expected ≥4 spawns, got ${spawnCalls.length}`);
      // Scratch files removed on success.
      const remaining = fs.readdirSync(segDir).filter((f) => /^compose-(win|audio|list)-.*tmp/.test(f));
      assert.strictEqual(remaining.length, 0, 'scratch cleaned up');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('falls back to static pipeline when tracks lack startedAtMs', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-fallback-'));
    try {
      const redis = makeMockRedis();
      const arn = 'arn:t:fb:1';
      const recordingId = 'rec-fb-1';
      const segDir = mkRecordingDirs(tmp, arn, recordingId);
      const fileA = path.join(segDir, 'peer_leg-001.mp4');
      const fileB = path.join(segDir, 'peer_leg-002.mp4');
      fs.writeFileSync(fileA, Buffer.alloc(8192, 0x11));
      fs.writeFileSync(fileB, Buffer.alloc(8192, 0x22));
      await redis.client.rPush(`recordings:${arn}`, JSON.stringify({
        recordingId, arn, endedAt: 'x', path: segDir,
      }));
      const probeFn = async () => ({
        ok: true, durationMs: 5000, hasVideo: true, hasAudio: true,
      });
      const composedOut = path.join(segDir, 'composed.mp4.tmp-jobFB');
      const mgr = makeManager({ tmpDir: tmp, redis });
      mgr._probeComposedDurationMs = async () => 5000;
      const spawnFn = makeMockSpawn({ code: 0, writeFile: composedOut });

      const result = await mgr.runComposeJob({
        arn, recordingId, segDir,
        candidates: [
          { legId: 'leg-001', file: fileA },
          { legId: 'leg-002', file: fileB },
        ],
        tracks: [
          { legId: 'leg-001', file: fileA }, // no startedAtMs
          { legId: 'leg-002', file: fileB },
        ],
        recordingDurationMs: 5000,
        jobId: 'jobFB',
        probeFn,
        spawnFn,
      });

      assert.strictEqual(result.ok, true);
      assert.strictEqual(result.composeStatus, 'ok');
      // No scratch files because static path was taken.
      const scratch = fs.readdirSync(segDir).filter((f) => /^compose-(win|audio|list)-.*tmp/.test(f));
      assert.strictEqual(scratch.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('sweepOrphanComposeTmp — boot-time GC', () => {
  it('removes composed.mp4.tmp-* leftovers, leaves other files alone', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-sweep-'));
    try {
      const arnSafe = 'arn_test';
      const recDir = path.join(tmp, arnSafe, 'rec-X');
      fs.mkdirSync(recDir, { recursive: true });
      const tmpFile = path.join(recDir, 'composed.mp4.tmp-abc123');
      const keepFile = path.join(recDir, 'composed.mp4');
      const otherFile = path.join(recDir, 'peer_leg-001.mp4');
      fs.writeFileSync(tmpFile, 'orphan');
      fs.writeFileSync(keepFile, 'keep');
      fs.writeFileSync(otherFile, 'keep');
      const mgr = makeManager({ tmpDir: tmp, redis: makeMockRedis() });
      const r = mgr.sweepOrphanComposeTmp();
      assert.strictEqual(r.swept, 1);
      assert.strictEqual(fs.existsSync(tmpFile), false, 'tmp removed');
      assert.strictEqual(fs.existsSync(keepFile), true);
      assert.strictEqual(fs.existsSync(otherFile), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
