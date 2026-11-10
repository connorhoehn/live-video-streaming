'use strict';
/**
 * Interval thumbnails of an active recording (IVS thumbnailConfiguration
 * INTERVAL), written by RecordingThumbnailRecorder from the channel's live
 * snapshot pipeline into the recording's storage:
 *
 *   - IVS layout under the recording's key directory, sequential keys
 *     gapless, LATEST overwritten;
 *   - local destination keeps them under the recording directory, S3 keeps
 *     nothing on disk;
 *   - one capture in flight per recording: a due slot is skipped, not queued;
 *   - frames from before the recording, or not newer than the last one, are
 *     not used; a slot with no usable frame is skipped;
 *   - failures (upload, encode) are counted and never reach the recording;
 *   - resolution scales down with a one-shot encode, never up;
 *   - RecordingManager.stopRecording stores the summary on the record.
 *
 * The frame source is a stand-in for ThumbnailManager (it writes the JPEG
 * file ffmpeg would), storage is the in-memory S3 double or a real
 * LocalBackend in a temp dir, and the scale encode is a spawn stand-in.
 *
 * Run: node --test test/recording/interval-thumbnails.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const { RecordingThumbnailRecorder, jpegInfo } = require('../../src/recording/RecordingThumbnailRecorder');
const { LocalBackend } = require('../../src/storage');
const RecordingManager = require('../../src/recording/RecordingManager');
const metrics = require('../../src/observability/metrics');
const { memoryObjectStore } = require('../helpers/memory-object-store');
const { jpegFixture } = require('../helpers/jpeg-fixture');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/thumbs';
const SAFE = ARN.replace(/[^a-zA-Z0-9._-]/g, '_');
const T0 = Date.parse('2026-11-10T10:00:00.000Z');
const REC_ID = '2026-11-10T10-00-00-000Z-0a1b2c3d';
const PREFIX = `${SAFE}/${REC_ID}/media`;

let scratch;
let clock;

// ThumbnailManager stand-in: the live pipeline's overwriting JPEG.
function frameSource(dir) {
  const framePath = path.join(dir, 'live.jpg');
  const src = {
    acquired: [],
    released: [],
    available: true,
    acquireCapture(arn, ownerId, intervalSeconds) { src.acquired.push({ arn, ownerId, intervalSeconds }); },
    releaseCapture(arn, ownerId) { src.released.push({ arn, ownerId }); },
    async ensureChannel() {
      if (!src.available) {
        const err = new Error('no video producer in channel');
        err.code = 'NO_PRODUCERS';
        throw err;
      }
      return { path: framePath };
    },
    latestFrame() {
      try {
        const st = fs.statSync(framePath);
        return { path: framePath, mtimeMs: st.mtimeMs, size: st.size };
      } catch (_) { return null; }
    },
    write(buf, atMs) {
      fs.writeFileSync(framePath, buf);
      fs.utimesSync(framePath, atMs / 1000, atMs / 1000);
    },
  };
  return src;
}

function session({ outputDir, backend, destination = 's3', thumbnailConfiguration, legSessions } = {}) {
  const segDir = path.join(outputDir, SAFE, REC_ID);
  fs.mkdirSync(segDir, { recursive: true });
  const s = {
    recordingId: REC_ID, segDir, startedAt: new Date(T0),
    config: { enabled: true, destination, ...(thumbnailConfiguration ? { thumbnailConfiguration } : {}) },
    backend, segments: [], uploadInFlight: new Map(), consumers: [], transports: [], ffmpegProc: null, _stopping: false,
  };
  if (legSessions) s.legSessions = legSessions;
  return s;
}

function recorderFor(source, sessionObj, extra = {}) {
  const rm = { activeRecordings: new Map([[ARN, sessionObj]]) };
  const rec = new RecordingThumbnailRecorder({ thumbnailManager: source, recordingManager: rm, now: () => clock, ...extra });
  return { rec, rm };
}

async function tickAt(rec, atMs) {
  clock = atMs;
  await rec.tick();
  for (const st of rec.states.values()) if (st.inFlight) await st.inFlight;
}

async function until(cond, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > end) throw new Error('condition not reached');
    await new Promise((r) => setTimeout(r, 5));
  }
}

function mediaFiles(segDir) {
  const out = [];
  const walk = (d) => {
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p); else out.push(path.relative(segDir, p));
    }
  };
  walk(path.join(segDir, 'media'));
  return out.sort();
}

async function metricValue(outcome, reason) {
  const m = metrics.register.getSingleMetric('sfu_recording_interval_thumbnails_total');
  if (!m) return 0;
  const v = (await m.get()).values.find((x) => x.labels.outcome === outcome && x.labels.reason === reason);
  return v ? v.value : 0;
}

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'interval-thumbs-'));
  clock = T0;
});
afterEach(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

describe('local destination', () => {
  it('writes SEQUENTIAL and LATEST under the recording directory at each interval', async () => {
    const outputDir = path.join(scratch, 'recordings');
    const backend = new LocalBackend({ outputDir });
    const src = frameSource(scratch);
    const s = session({ outputDir, backend, destination: 'local',
      thumbnailConfiguration: { recordingMode: 'INTERVAL', targetIntervalSeconds: 10, storage: ['SEQUENTIAL', 'LATEST'] } });
    const { rec } = recorderFor(src, s);

    src.write(jpegFixture({ tag: 1 }), T0 + 500);
    await tickAt(rec, T0 + 1000);
    src.write(jpegFixture({ tag: 2 }), T0 + 5500);
    await tickAt(rec, T0 + 6000); // not due yet
    await tickAt(rec, T0 + 11000);

    assert.deepEqual(src.acquired, [{ arn: ARN, ownerId: REC_ID, intervalSeconds: 10 }]);
    assert.deepEqual(mediaFiles(s.segDir), [
      'media/latest_thumbnail/thumb.jpg',
      'media/thumbnails/thumb0.jpg',
      'media/thumbnails/thumb1.jpg',
    ], 'IVS layout, no scratch file left');
    const read = (p) => fs.readFileSync(path.join(s.segDir, p));
    assert.deepEqual(read('media/thumbnails/thumb0.jpg'), jpegFixture({ tag: 1 }));
    assert.deepEqual(read('media/thumbnails/thumb1.jpg'), jpegFixture({ tag: 2 }));
    assert.deepEqual(read('media/latest_thumbnail/thumb.jpg'), jpegFixture({ tag: 2 }), 'LATEST is overwritten');

    const summary = await rec.finalize(s);
    assert.deepEqual(summary, {
      recordingMode: 'INTERVAL', targetIntervalSeconds: 10, storage: ['SEQUENTIAL', 'LATEST'], resolution: null,
      heightPx: 720, keyPrefix: PREFIX, count: 2, latestKey: `${PREFIX}/latest_thumbnail/thumb.jpg`,
      firstCapturedAt: new Date(T0 + 1000).toISOString(), lastCapturedAt: new Date(T0 + 11000).toISOString(),
      skippedCount: 0, failedCount: 0, source: 'channel',
    });
    assert.deepEqual(src.released, [{ arn: ARN, ownerId: REC_ID }]);
    assert.equal(mediaFiles(s.segDir).length, 3, 'a local destination keeps its thumbnails');
  });
});

describe('S3 destination', () => {
  it('uploads to the recording\'s key directory and keeps nothing on local disk', async () => {
    const store = memoryObjectStore({ prefix: 'recs' });
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store,
      thumbnailConfiguration: { targetIntervalSeconds: 5, storage: ['SEQUENTIAL', 'LATEST'] } });
    const { rec } = recorderFor(src, s);

    for (let i = 0; i < 3; i += 1) {
      src.write(jpegFixture({ tag: i }), T0 + i * 5000 + 100);
      await tickAt(rec, T0 + i * 5000 + 200);
      assert.deepEqual(mediaFiles(s.segDir), [], 'the local JPEG is deleted once uploaded');
    }
    assert.deepEqual([...store.objects.keys()].sort(), [
      `recs/${PREFIX}/latest_thumbnail/thumb.jpg`,
      `recs/${PREFIX}/thumbnails/thumb0.jpg`,
      `recs/${PREFIX}/thumbnails/thumb1.jpg`,
      `recs/${PREFIX}/thumbnails/thumb2.jpg`,
    ]);
    const summary = await rec.finalize(s);
    assert.equal(summary.count, 3);
    assert.equal(summary.latestKey, `${PREFIX}/latest_thumbnail/thumb.jpg`);
    assert.equal(fs.existsSync(path.join(s.segDir, 'media')), false, 'no media directory left behind');
  });

  it('SEQUENTIAL only: the latest key is the last sequential one', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 1 } });
    const { rec } = recorderFor(src, s);
    src.write(jpegFixture(), T0 + 10);
    await tickAt(rec, T0 + 20);
    src.write(jpegFixture({ tag: 9 }), T0 + 1010);
    await tickAt(rec, T0 + 1020);
    const summary = await rec.finalize(s);
    assert.equal(summary.count, 2);
    assert.equal(summary.latestKey, `${PREFIX}/thumbnails/thumb1.jpg`);
    assert.deepEqual(store.puts, [`${PREFIX}/thumbnails/thumb0.jpg`, `${PREFIX}/thumbnails/thumb1.jpg`]);
  });
});

describe('bounded work', () => {
  it('skips a due slot while the previous upload is still running, instead of queueing', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10 } });
    const { rec } = recorderFor(src, s);
    const busyBefore = await metricValue('skipped', 'busy');

    const release = store.hold();
    src.write(jpegFixture({ tag: 1 }), T0 + 100);
    clock = T0 + 200;
    await rec.tick();
    const firstUpload = rec.states.get(REC_ID).inFlight;
    assert.ok(firstUpload, 'capture in flight');
    await until(() => store.puts.length === 1);

    src.write(jpegFixture({ tag: 2 }), T0 + 10100);
    clock = T0 + 10200;
    await rec.tick();
    clock = T0 + 10300;
    await rec.tick();
    assert.equal(store.puts.length, 1, 'no second capture started behind the stuck upload');

    release();
    await firstUpload;
    src.write(jpegFixture({ tag: 3 }), T0 + 20100);
    await tickAt(rec, T0 + 20200);

    assert.deepEqual(store.puts, [`${PREFIX}/thumbnails/thumb0.jpg`, `${PREFIX}/thumbnails/thumb1.jpg`]);
    const summary = await rec.finalize(s);
    assert.equal(summary.count, 2);
    assert.equal(summary.skippedCount, 1);
    assert.equal(await metricValue('skipped', 'busy') - busyBefore, 1);
  });

  it('finalize waits for a capture in flight, but only so long', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10 } });
    const { rec } = recorderFor(src, s, { finalizeWaitMs: 50 });
    store.hold(); // never released
    src.write(jpegFixture(), T0 + 100);
    clock = T0 + 200;
    await rec.tick();
    await until(() => store.puts.length === 1);
    const started = Date.now();
    const summary = await rec.finalize(s);
    assert.ok(Date.now() - started < 1000);
    assert.equal(summary.count, 0);
    assert.deepEqual(src.released, [{ arn: ARN, ownerId: REC_ID }]);
  });
});

describe('frame freshness', () => {
  it('never stores a frame from before the recording, and skips a slot that saw no new frame', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10 } });
    const { rec } = recorderFor(src, s);
    const before = await metricValue('skipped', 'no_frame');

    src.write(jpegFixture(), T0 - 5000); // the previous stream's snapshot
    await tickAt(rec, T0 + 1000);
    await tickAt(rec, T0 + 5000);
    assert.equal(store.puts.length, 0, 'waiting for a frame inside the slot');
    await tickAt(rec, T0 + 10000);
    assert.equal(rec.states.get(REC_ID).skippedCount, 1, 'the slot passed with no usable frame');

    src.write(jpegFixture({ tag: 5 }), T0 + 19000);
    await tickAt(rec, T0 + 20000);
    assert.equal(store.puts.length, 1);
    // Same frame again at the next slot: not stored twice.
    await tickAt(rec, T0 + 30000);
    assert.equal(store.puts.length, 1);
    assert.equal(await metricValue('skipped', 'no_frame') - before, 1);
  });

  it('a partly written frame is not used', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10 } });
    const { rec } = recorderFor(src, s);
    src.write(jpegFixture().subarray(0, 12), T0 + 100);
    await tickAt(rec, T0 + 200);
    assert.equal(store.puts.length, 0);
    src.write(jpegFixture(), T0 + 300);
    await tickAt(rec, T0 + 400);
    assert.equal(store.puts.length, 1);
  });

  it('no video source: waits, then skips the slot as no_source', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    src.available = false;
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 5 } });
    const { rec } = recorderFor(src, s);
    const before = await metricValue('skipped', 'no_source');
    await tickAt(rec, T0 + 1000);
    await tickAt(rec, T0 + 5000);
    assert.equal(await metricValue('skipped', 'no_source') - before, 1);
    assert.equal(store.puts.length, 0);
  });
});

describe('failures are not fatal', () => {
  it('a failed upload is counted, logged, and the next slot reuses the index', async () => {
    const store = memoryObjectStore();
    store.failNext = 1;
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10 } });
    const { rec } = recorderFor(src, s);
    const before = await metricValue('failed', 'upload');

    src.write(jpegFixture({ tag: 1 }), T0 + 100);
    await tickAt(rec, T0 + 200);
    src.write(jpegFixture({ tag: 2 }), T0 + 10100);
    await tickAt(rec, T0 + 10200);

    assert.deepEqual(store.puts, [`${PREFIX}/thumbnails/thumb0.jpg`, `${PREFIX}/thumbnails/thumb0.jpg`]);
    assert.deepEqual(store.objects.get(`${PREFIX}/thumbnails/thumb0.jpg`), jpegFixture({ tag: 2 }));
    const summary = await rec.finalize(s);
    assert.equal(summary.count, 1);
    assert.equal(summary.failedCount, 1);
    assert.equal(await metricValue('failed', 'upload') - before, 1);
    assert.deepEqual(mediaFiles(s.segDir), []);
  });
});

describe('resolution', () => {
  // Stand-in for the one-shot scale encode: writes a JPEG of the requested
  // height to the output path.
  function scaleStandIn({ exitCode = 0 } = {}) {
    const calls = [];
    const spawnImpl = (bin, args) => {
      calls.push({ bin, args });
      const proc = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
      const height = Number(/scale=-2:(\d+)/.exec(args.join(' '))[1]);
      setImmediate(() => {
        if (exitCode === 0) fs.writeFileSync(args[args.length - 1], jpegFixture({ width: Math.round(height * 16 / 9), height }));
        proc.emit('exit', exitCode, null);
      });
      return proc;
    };
    return { spawnImpl, calls };
  }

  it('scales a taller source down to the configured height', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10, resolution: 'SD' } });
    const enc = scaleStandIn();
    const { rec } = recorderFor(src, s, { spawnImpl: enc.spawnImpl });
    src.write(jpegFixture({ width: 1920, height: 1080 }), T0 + 100);
    await tickAt(rec, T0 + 200);
    assert.equal(enc.calls.length, 1);
    assert.ok(enc.calls[0].args.includes('scale=-2:480'));
    assert.equal(jpegInfo(store.objects.get(`${PREFIX}/thumbnails/thumb0.jpg`)).height, 480);
    const summary = await rec.finalize(s);
    assert.equal(summary.resolution, 'SD');
    assert.equal(summary.heightPx, 480);
  });

  it('never scales up: a source no taller than the target is stored as it is', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10, resolution: 'FULL_HD' } });
    const enc = scaleStandIn();
    const { rec } = recorderFor(src, s, { spawnImpl: enc.spawnImpl });
    src.write(jpegFixture({ width: 640, height: 360 }), T0 + 100);
    await tickAt(rec, T0 + 200);
    assert.equal(enc.calls.length, 0);
    assert.equal((await rec.finalize(s)).heightPx, 360);
  });

  it('a failed encode is counted and stores nothing', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10, resolution: 'HD' } });
    const enc = scaleStandIn({ exitCode: 1 });
    const { rec } = recorderFor(src, s, { spawnImpl: enc.spawnImpl });
    const before = await metricValue('failed', 'encode');
    src.write(jpegFixture({ width: 1920, height: 1080 }), T0 + 100);
    await tickAt(rec, T0 + 200);
    assert.equal(store.puts.length, 0);
    assert.equal(await metricValue('failed', 'encode') - before, 1);
    assert.deepEqual(mediaFiles(s.segDir), [], 'scratch files removed');
  });

  it('encodes beyond the pod-wide cap skip the slot', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10, resolution: 'SD' } });
    const enc = scaleStandIn();
    const { rec } = recorderFor(src, s, { spawnImpl: enc.spawnImpl, maxConcurrentEncodes: 0 });
    src.write(jpegFixture({ width: 1920, height: 1080 }), T0 + 100);
    await tickAt(rec, T0 + 200);
    assert.equal(enc.calls.length, 0);
    assert.equal(store.puts.length, 0);
    assert.equal(rec.states.get(REC_ID).skippedCount, 1);
  });
});

describe('configuration', () => {
  it('a recording without a thumbnailConfiguration (or with an invalid one) captures nothing', async () => {
    for (const thumbnailConfiguration of [undefined, { targetIntervalSeconds: 0 }, { recordingMode: 'DISABLED' }]) {
      const store = memoryObjectStore();
      const src = frameSource(scratch);
      const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration });
      const { rec } = recorderFor(src, s);
      src.write(jpegFixture(), T0 + 100);
      await tickAt(rec, T0 + 200);
      assert.equal(store.puts.length, 0);
      assert.deepEqual(src.acquired, [], 'no capture demand on the live pipeline');
      assert.equal(await rec.finalize(s), null);
    }
  });

  it('a per-peer recording is captured from the channel snapshot (first video publisher)', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, legSessions: [], thumbnailConfiguration: { targetIntervalSeconds: 10 } });
    const { rec } = recorderFor(src, s);
    src.write(jpegFixture(), T0 + 100);
    await tickAt(rec, T0 + 200);
    const summary = await rec.finalize(s);
    assert.equal(summary.count, 1);
    assert.equal(summary.source, 'first-video-publisher');
  });

  it('a recording that is stopping is not captured', async () => {
    const store = memoryObjectStore();
    const src = frameSource(scratch);
    const s = session({ outputDir: scratch, backend: store, thumbnailConfiguration: { targetIntervalSeconds: 10 } });
    s._stopping = true;
    const { rec } = recorderFor(src, s);
    src.write(jpegFixture(), T0 + 100);
    await tickAt(rec, T0 + 200);
    assert.equal(store.puts.length, 0);
  });
});

describe('RecordingManager finalize', () => {
  it('stores the interval-thumbnail summary on the persisted record', async () => {
    const outputDir = path.join(scratch, 'recordings');
    const store = memoryObjectStore();
    const mgr = new RecordingManager({
      router: null, transportManager: { transports: new Map() }, channelStore: null, roomManager: null,
      meshPipeManager: null, webhookDispatcher: null, coordination: null, uploadRetry: null,
      recordingRepair: null, streamEventsHub: null, outputDir,
    });
    const persisted = [];
    mgr._persistRecord = async (arn, record) => { persisted.push(record); };
    const src = frameSource(scratch);
    const rec = new RecordingThumbnailRecorder({ thumbnailManager: src, now: () => clock });
    rec.start = () => {}; // ticks driven by the test
    mgr.attachThumbnailRecorder(rec);

    const s = session({ outputDir, backend: store,
      thumbnailConfiguration: { targetIntervalSeconds: 10, storage: ['SEQUENTIAL', 'LATEST'] } });
    fs.writeFileSync(path.join(s.segDir, 'recording_00000.mp4'), Buffer.alloc(2048, 1));
    s.startedAt = new Date(Date.now() - 5000);
    clock = s.startedAt.getTime();
    mgr.activeRecordings.set(ARN, s);

    src.write(jpegFixture(), clock + 100);
    await tickAt(rec, clock + 200);
    await mgr.stopRecording(ARN);

    assert.equal(persisted.length, 1);
    const thumbs = persisted[0].intervalThumbnails;
    assert.equal(thumbs.count, 1);
    assert.equal(thumbs.targetIntervalSeconds, 10);
    assert.equal(thumbs.keyPrefix, PREFIX);
    assert.equal(thumbs.latestKey, `${PREFIX}/latest_thumbnail/thumb.jpg`);
    assert.deepEqual(src.released, [{ arn: ARN, ownerId: REC_ID }]);
  });
});
