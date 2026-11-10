'use strict';
/**
 * Retention GC deletes a recording's interval thumbnails with the recording.
 *
 * The thumbnails are written by RecordingThumbnailRecorder exactly as in
 * production (into the in-memory S3 double, or a real LocalBackend), the
 * record carries the summary finalize returns, and RecordingGc runs its
 * normal sweep over a Redis stand-in. Nothing in the GC knows about
 * thumbnails: they go because they sit under the recording's key directory
 * (S3 prefix delete) or recording directory (local).
 *
 * Run: node --test test/recording/interval-thumbnails-gc.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const RecordingGc = require('../../src/workers/recording-gc');
const { RecordingThumbnailRecorder } = require('../../src/recording/RecordingThumbnailRecorder');
const { LocalBackend } = require('../../src/storage');
const { memoryObjectStore } = require('../helpers/memory-object-store');
const { jpegFixture } = require('../helpers/jpeg-fixture');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/gc-thumbs';
const SAFE = ARN.replace(/[^a-zA-Z0-9._-]/g, '_');
const OLD_ID = '2026-09-01T10-00-00-000Z-0a1b2c3d';   // past retention
const KEEP_ID = '2026-11-09T10-00-00-000Z-11111111';  // inside retention
const NOW = Date.parse('2026-11-10T12:00:00.000Z');

let scratch;

function redisStandIn() {
  const lists = new Map();
  const kv = new Map();
  const client = {
    async get(k) { return kv.has(k) ? kv.get(k) : null; },
    async set(k, v) { kv.set(k, v); return 'OK'; },
    async del(k) { kv.delete(k); lists.delete(k); return 1; },
    async expire() { return 1; },
    async scan() { return { cursor: '0', keys: [...lists.keys()] }; },
    async lRange(k) { return [...(lists.get(k) || [])]; },
    async lRem(k, _count, el) {
      const arr = lists.get(k) || [];
      const i = arr.indexOf(el);
      if (i < 0) return 0;
      arr.splice(i, 1);
      return 1;
    },
  };
  return { mesh: { connected: true, client }, lists };
}

// Run a recorder over one recording until it has stored `n` captures.
async function recordThumbnails({ recordingId, startedAtMs, backend, segDir, destination, n }) {
  const framePath = path.join(scratch, `live-${recordingId}.jpg`);
  const source = {
    acquireCapture() {}, releaseCapture() {},
    async ensureChannel() { return {}; },
    latestFrame() {
      const st = fs.statSync(framePath);
      return { path: framePath, mtimeMs: st.mtimeMs, size: st.size };
    },
  };
  const session = {
    recordingId, segDir, startedAt: new Date(startedAtMs), backend,
    config: { destination, thumbnailConfiguration: { targetIntervalSeconds: 10, storage: ['SEQUENTIAL', 'LATEST'] } },
  };
  fs.mkdirSync(segDir, { recursive: true });
  let clock = startedAtMs;
  const rec = new RecordingThumbnailRecorder({
    thumbnailManager: source,
    recordingManager: { activeRecordings: new Map([[ARN, session]]) },
    now: () => clock,
  });
  for (let i = 0; i < n; i += 1) {
    const at = startedAtMs + i * 10000 + 100;
    fs.writeFileSync(framePath, jpegFixture({ tag: i }));
    fs.utimesSync(framePath, at / 1000, at / 1000);
    clock = at + 100;
    await rec.tick();
    for (const st of rec.states.values()) if (st.inFlight) await st.inFlight;
  }
  return rec.finalize(session);
}

function record({ recordingId, startedAtMs, segDir, storage, intervalThumbnails }) {
  return {
    recordingId, arn: ARN,
    startedAt: new Date(startedAtMs).toISOString(),
    endedAt: new Date(startedAtMs + 60000).toISOString(),
    destination: storage.destination,
    segments: [{ key: `${SAFE}/${recordingId}/recording_00000.mp4`, url: 's3://b/x', size: 10 }],
    path: segDir,
    _storage: storage,
    intervalThumbnails,
  };
}

beforeEach(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'interval-thumbs-gc-')); });
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

describe('recording GC and interval thumbnails', () => {
  it('S3: the prefix delete removes every thumbnail of the expired recording, and only its own', async () => {
    const outputDir = path.join(scratch, 'recordings');
    const store = memoryObjectStore({ prefix: 'recs' });
    const storage = { destination: 's3', s3: { bucket: 'b', region: 'us-east-1', endpoint: null, prefix: 'recs' } };
    const recs = [];
    for (const [recordingId, startedAtMs] of [[OLD_ID, Date.parse('2026-09-01T10:00:00Z')], [KEEP_ID, Date.parse('2026-11-09T10:00:00Z')]]) {
      const segDir = path.join(outputDir, SAFE, recordingId);
      const intervalThumbnails = await recordThumbnails({ recordingId, startedAtMs, backend: store, segDir, destination: 's3', n: 3 });
      assert.equal(intervalThumbnails.count, 3);
      recs.push(record({ recordingId, startedAtMs, segDir, storage, intervalThumbnails }));
    }
    const thumbKeys = (id) => [...store.objects.keys()].filter((k) => k.startsWith(`recs/${SAFE}/${id}/media/`));
    assert.equal(thumbKeys(OLD_ID).length, 4, 'three sequential + latest stored');

    const { mesh, lists } = redisStandIn();
    lists.set(`recordings:${ARN}`, recs.map((r) => JSON.stringify(r)));
    const gc = new RecordingGc({
      redisMesh: mesh, outputDir, ttlMs: 30 * 24 * 3600 * 1000, nodeId: 'test',
      now: () => NOW, backendFactory: () => store,
    });
    const delta = await gc.runOnce();

    assert.equal(delta.deleted, 1);
    assert.deepEqual(thumbKeys(OLD_ID), [], 'expired recording\'s thumbnails deleted');
    assert.equal(thumbKeys(KEEP_ID).length, 4, 'the retained recording\'s thumbnails untouched');
    assert.equal(lists.get(`recordings:${ARN}`).length, 1);
  });

  it('local: the recording directory delete takes the thumbnails with it', async () => {
    const outputDir = path.join(scratch, 'recordings');
    const backend = new LocalBackend({ outputDir });
    const storage = { destination: 'local', outputDir };
    const startedAtMs = Date.parse('2026-09-01T10:00:00Z');
    const segDir = path.join(outputDir, SAFE, OLD_ID);
    const intervalThumbnails = await recordThumbnails({ recordingId: OLD_ID, startedAtMs, backend, segDir, destination: 'local', n: 2 });
    assert.ok(fs.existsSync(path.join(segDir, 'media', 'thumbnails', 'thumb1.jpg')));
    assert.ok(fs.existsSync(path.join(segDir, 'media', 'latest_thumbnail', 'thumb.jpg')));

    const { mesh, lists } = redisStandIn();
    lists.set(`recordings:${ARN}`, [JSON.stringify(record({ recordingId: OLD_ID, startedAtMs, segDir, storage, intervalThumbnails }))]);
    const gc = new RecordingGc({ redisMesh: mesh, outputDir, ttlMs: 30 * 24 * 3600 * 1000, nodeId: 'test', now: () => NOW });
    const delta = await gc.runOnce();

    assert.equal(delta.deleted, 1);
    assert.equal(fs.existsSync(segDir), false, 'recording directory, thumbnails included, removed');
  });
});
