/**
 * Compose jobs the reaper resumes are held to the same rules as fresh ones,
 * and no compose can run forever or lose its lock mid-run.
 *
 * Defects pinned here:
 *   - the reaper passed `backend: null`, so a resumed job's output got a
 *     file:// URL even for an S3 recording — it now rebuilds the backend
 *     from the record's credential-free `_storage` snapshot;
 *   - resumed jobs skipped the per-pod compose semaphore and the per-
 *     recording Redis lock, so they could run alongside a fresh job for the
 *     same recording or push the pod past its compose budget;
 *   - no compose ffmpeg step had a timeout — a hung step held the job (and
 *     its semaphore slot) forever; steps are now killed after a budget
 *     proportional to the media they render and the job fails retryable;
 *   - the 300 s compose lock was never renewed, so a long compose could
 *     lose it and be started a second time.
 *
 * Run: node --test test/recording/compose-reaper-storage-and-locking.test.js
 */

'use strict';

const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const RecordingManager = require('../../src/recording/RecordingManager');

const ENV_KEYS = [
  'LVS_COMPOSE_STEP_TIMEOUT_MIN_MS', 'LVS_COMPOSE_STEP_TIMEOUT_MAX_MS',
  'LVS_COMPOSE_STEP_TIMEOUT_FACTOR', 'LVS_COMPOSE_MAX_RETRYABLE_FAILURES',
];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k];
  }
});

// Redis stand-in for the compose lock: SET NX, GET, DEL and the two Lua
// scripts the lock uses (compare-and-expire, compare-and-delete).
function lockRedis() {
  const kv = new Map();
  const calls = { renew: 0, release: 0 };
  return {
    connected: true,
    kv,
    calls,
    client: {
      async set(key, value, opts) {
        if (opts && opts.NX && kv.has(key)) return null;
        kv.set(key, value);
        return 'OK';
      },
      async get(key) { return kv.has(key) ? kv.get(key) : null; },
      async del(key) { return kv.delete(key) ? 1 : 0; },
      async eval(script, { keys, arguments: args }) {
        const [k] = keys;
        const owned = kv.get(k) === args[0];
        if (/EXPIRE/.test(script)) { calls.renew += 1; return owned ? 1 : 0; }
        calls.release += 1;
        if (owned) { kv.delete(k); return 1; }
        return 0;
      },
      async lRange() { return []; },
      async lSet() { return 'OK'; },
      async rPush() { return 1; },
    },
  };
}

function makeManager(tmpDir, { redis = null } = {}) {
  return new RecordingManager({
    router: null,
    transportManager: null,
    channelStore: { redis, async get() { return null; } },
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

// ffmpeg stand-in. `hang(argv)` true → the step never exits until killed.
function mockSpawn({ hang = () => false } = {}) {
  const kills = [];
  const spawnFn = function (_cmd, args) {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = (sig) => { kills.push(sig); proc.killed = true; };
    if (hang(args)) return proc;
    setImmediate(() => {
      const out = args[args.length - 1];
      if (typeof out === 'string' && /\.(mp4|m4a)(\.tmp-[\w-]+)?$/.test(out)) {
        try { fs.writeFileSync(out, Buffer.alloc(4096, 0xcd)); } catch (_) {}
      }
      proc.exitCode = 0;
      proc.emit('exit', 0, null);
    });
    return proc;
  };
  spawnFn.kills = kills;
  return spawnFn;
}

const okProbe = async () => ({ ok: true, hasVideo: true, hasAudio: true, durationMs: 5000, codecVideo: 'h264', codecAudio: 'aac' });

function mkStranded(root, arn, recordingId, record = {}) {
  const segDir = path.join(root, arn.replace(/[^a-zA-Z0-9._-]/g, '_'), recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  const file = path.join(segDir, 'peer_leg-001.mp4');
  fs.writeFileSync(file, Buffer.alloc(8192, 0xab));
  const rec = {
    recordingId, arn, path: segDir, segments: [], composeStatus: 'queued', durationMs: 5000,
    tracks: [{ legId: 'leg-001', file, startedAtMs: 0, endedAtMs: 5000 }],
    timeline: { version: 1, durationMs: 5000, participantEvents: [], stateEvents: [], audioActivity: null },
    ...record,
  };
  fs.writeFileSync(path.join(segDir, 'record.json'), JSON.stringify(rec));
  return { segDir };
}

const readRecord = (segDir) => JSON.parse(fs.readFileSync(path.join(segDir, 'record.json'), 'utf8'));

function withMockedCompose(mgr, spawnFn) {
  mgr._probeComposedDurationMs = async () => 5000;
  mgr.runComposeJob = ((orig) => function (opts) {
    return orig.call(this, { ...opts, probeFn: okProbe, spawnFn });
  })(mgr.runComposeJob);
}

describe('compose reaper — storage of resumed jobs', () => {
  it('uploads a resumed S3 recording\'s output to S3, rebuilt from the record\'s storage snapshot', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reaper-storage-'));
    try {
      const mgr = makeManager(tmp);
      withMockedCompose(mgr, mockSpawn());
      const seenCfgs = [];
      mgr._backendFor = (cfg) => {
        seenCfgs.push(cfg);
        return { async putFile(key, p) { return { url: `https://rec-bucket.s3.amazonaws.com/${key}`, size: fs.statSync(p).size }; } };
      };
      const arn = 'arn:local:ivs:channel/reaper-s3';
      const { segDir } = mkStranded(tmp, arn, 'rec-s3', {
        destination: 's3',
        _storage: { destination: 's3', s3: { bucket: 'rec-bucket', region: 'us-east-1', endpoint: null, prefix: null } },
      });

      const { summary } = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(summary.recovered, 1);
      assert.strictEqual(seenCfgs.length, 1);
      assert.strictEqual(seenCfgs[0].destination, 's3');
      assert.strictEqual(seenCfgs[0].s3.bucket, 'rec-bucket');
      const rec = readRecord(segDir);
      assert.ok(rec.composedSegment.url.startsWith('https://rec-bucket'), `stored, got ${rec.composedSegment.url}`);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('compose reaper — same semaphore and lock as fresh jobs', () => {
  it('defers when the compose semaphore is full', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reaper-sem-'));
    try {
      const mgr = makeManager(tmp);
      const spawnFn = mockSpawn();
      withMockedCompose(mgr, spawnFn);
      let runs = 0;
      const inner = mgr.runComposeJob;
      mgr.runComposeJob = function (opts) { runs += 1; return inner.call(this, opts); };
      const { segDir } = mkStranded(tmp, 'arn:local:ivs:channel/reaper-sem', 'rec-sem');
      mgr._composeSemaphore.inUse = mgr._composeSemaphore.capacity;

      const { summary } = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(runs, 0, 'no compose past the per-pod budget');
      assert.strictEqual(summary.attempted, 0);
      assert.strictEqual(summary.deferred, 1);
      assert.strictEqual(readRecord(segDir).composeStatus, 'queued', 'left for the next pass');
      assert.strictEqual(mgr._composeSemaphore.inUse, mgr._composeSemaphore.capacity, 'no slot leaked or freed');

      mgr._composeSemaphore.inUse = 0;
      const second = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(second.summary.recovered, 1);
      assert.strictEqual(mgr._composeSemaphore.inUse, 0, 'slot released after the job');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('skips a recording whose compose lock is held (a fresh job on this or another pod)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reaper-lock-'));
    try {
      const redis = lockRedis();
      const mgr = makeManager(tmp, { redis });
      withMockedCompose(mgr, mockSpawn());
      const arn = 'arn:local:ivs:channel/reaper-lock';
      const { segDir } = mkStranded(tmp, arn, 'rec-lock');
      redis.kv.set(`compose-lock:${arn}:rec-lock`, 'fresh-job-token');

      const { summary } = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(summary.locked, 1);
      assert.strictEqual(summary.attempted, 0);
      assert.ok(!fs.existsSync(path.join(segDir, 'composed.mp4')));
      assert.strictEqual(mgr._composeSemaphore.inUse, 0, 'semaphore slot returned');

      // Lock freed: the reaper takes it, composes, and releases it.
      redis.kv.delete(`compose-lock:${arn}:rec-lock`);
      const second = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(second.summary.recovered, 1);
      assert.strictEqual(redis.kv.has(`compose-lock:${arn}:rec-lock`), false, 'lock released after the job');
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });
});

describe('compose — ffmpeg step timeouts', () => {
  it('kills a hung window step and fails the job retryable', async () => {
    process.env.LVS_COMPOSE_STEP_TIMEOUT_MIN_MS = '60';
    process.env.LVS_COMPOSE_STEP_TIMEOUT_MAX_MS = '60';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-timeout-'));
    try {
      const mgr = makeManager(tmp);
      mgr._probeComposedDurationMs = async () => 5000;
      const arn = 'arn:local:ivs:channel/hung-window';
      const { segDir } = mkStranded(tmp, arn, 'rec-hung');
      const rec = readRecord(segDir);
      const spawnFn = mockSpawn({ hang: (args) => args.some((a) => /compose-win-/.test(a)) });
      const started = Date.now();
      await assert.rejects(
        mgr.runComposeJob({
          arn, recordingId: 'rec-hung', segDir,
          candidates: [{ legId: 'leg-001', file: rec.tracks[0].file }],
          tracks: rec.tracks, recordingDurationMs: 5000,
          probeFn: okProbe, spawnFn,
        }),
        (err) => err.code === 'ComposeFailed' && err.retryable === true && err.timedOut === true,
      );
      assert.ok(Date.now() - started < 2000, 'the step budget bounds the job');
      assert.deepStrictEqual(spawnFn.kills, ['SIGKILL']);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('kills a hung final mux and fails the job retryable', async () => {
    process.env.LVS_COMPOSE_STEP_TIMEOUT_MIN_MS = '60';
    process.env.LVS_COMPOSE_STEP_TIMEOUT_MAX_MS = '60';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'compose-timeout-final-'));
    try {
      const mgr = makeManager(tmp);
      const arn = 'arn:local:ivs:channel/hung-final';
      const { segDir } = mkStranded(tmp, arn, 'rec-hung-final');
      const rec = readRecord(segDir);
      const spawnFn = mockSpawn({ hang: (args) => args.some((a) => /composed\.mp4\.tmp-/.test(a)) });
      await assert.rejects(
        mgr.runComposeJob({
          arn, recordingId: 'rec-hung-final', segDir,
          candidates: [{ legId: 'leg-001', file: rec.tracks[0].file }],
          probeFn: okProbe, spawnFn, // no tracks → static single-step pipeline
        }),
        (err) => err.retryable === true && err.timedOut === true,
      );
      assert.deepStrictEqual(spawnFn.kills, ['SIGKILL']);
      assert.ok(!fs.existsSync(path.join(segDir, 'composed.mp4')));
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('the reaper retries a timed-out job on later passes and gives up after the configured count', async () => {
    process.env.LVS_COMPOSE_STEP_TIMEOUT_MIN_MS = '40';
    process.env.LVS_COMPOSE_STEP_TIMEOUT_MAX_MS = '40';
    process.env.LVS_COMPOSE_MAX_RETRYABLE_FAILURES = '2';
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reaper-timeout-'));
    try {
      const mgr = makeManager(tmp);
      withMockedCompose(mgr, mockSpawn({ hang: (args) => args.some((a) => /compose-win-/.test(a)) }));
      const { segDir } = mkStranded(tmp, 'arn:local:ivs:channel/reaper-timeout', 'rec-rt');

      const first = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(first.summary.retryable, 1);
      assert.strictEqual(first.summary.failed, 0);
      let rec = readRecord(segDir);
      assert.strictEqual(rec.composeStatus, 'queued', 'not terminal after a timeout');
      assert.strictEqual(rec.composeRetryableFailures, 1);
      assert.strictEqual(mgr._composeSemaphore.inUse, 0);

      await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      rec = readRecord(segDir);
      assert.strictEqual(rec.composeRetryableFailures, 2);
      assert.strictEqual(rec.composeStatus, 'failed', 'stops retrying after LVS_COMPOSE_MAX_RETRYABLE_FAILURES');
      const third = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(third.summary.attempted, 0);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  });

  it('scales the step budget with the media duration, within floor and ceiling', () => {
    process.env.LVS_COMPOSE_STEP_TIMEOUT_MIN_MS = '1000';
    process.env.LVS_COMPOSE_STEP_TIMEOUT_MAX_MS = '10000';
    process.env.LVS_COMPOSE_STEP_TIMEOUT_FACTOR = '2';
    const mgr = makeManager(os.tmpdir());
    const seen = [];
    const spawnImpl = () => {
      const p = new EventEmitter();
      p.stderr = new EventEmitter();
      p.kill = () => {};
      setImmediate(() => p.emit('exit', 0, null));
      return p;
    };
    const orig = mgr._spawnFfmpegStep;
    mgr._spawnFfmpegStep = function (opts) { seen.push(opts.timeoutMs); return orig.call(this, opts); };
    const plan = mgr._buildWindowedComposePlan({
      kept: [{ legId: 'a', file: '/x/a.mp4', hasVideo: true, hasAudio: true }],
      tracks: [{ legId: 'a', startedAtMs: 0, endedAtMs: 3000 }],
      recordingDurationMs: 3000,
      segDir: fs.mkdtempSync(path.join(os.tmpdir(), 'plan-')),
      composedTmp: '/x/composed.mp4.tmp-1',
      jobId: 'j',
    });
    return plan.prepass(spawnImpl).then(() => {
      // window 3000ms ×2 = 6000; audio-mix spans the recording, same here.
      assert.deepStrictEqual(seen, [6000, 6000]);
      process.env.LVS_COMPOSE_STEP_TIMEOUT_FACTOR = '100';
      seen.length = 0;
      return plan.prepass(spawnImpl);
    }).then(() => {
      assert.deepStrictEqual(seen, [10000, 10000], 'clamped to the ceiling');
    });
  });
});

describe('compose lock — renewed while held', () => {
  it('renews on an interval, stops on release, and stops when the lock was taken over', async () => {
    const redis = lockRedis();
    const mgr = makeManager(os.tmpdir(), { redis });
    const lock = await mgr._acquireComposeLock('arn:x', 'rec-1', 1, { renewEveryMs: 20 });
    assert.ok(lock);
    await new Promise((r) => setTimeout(r, 90));
    assert.ok(redis.calls.renew >= 3, `renewed while held (${redis.calls.renew})`);
    await lock.release();
    const after = redis.calls.renew;
    await new Promise((r) => setTimeout(r, 70));
    assert.strictEqual(redis.calls.renew, after, 'no renewal after release');
    assert.strictEqual(redis.kv.has('compose-lock:arn:x:rec-1'), false);

    const lock2 = await mgr._acquireComposeLock('arn:x', 'rec-2', 1, { renewEveryMs: 20 });
    redis.kv.set('compose-lock:arn:x:rec-2', 'someone-else');
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(lock2.lost, true);
    const stopped = redis.calls.renew;
    await new Promise((r) => setTimeout(r, 60));
    assert.strictEqual(redis.calls.renew, stopped, 'a lost lock stops renewing');
    await lock2.release();
    assert.strictEqual(redis.kv.get('compose-lock:arn:x:rec-2'), 'someone-else', 'release never clobbers the new holder');
  });
});
