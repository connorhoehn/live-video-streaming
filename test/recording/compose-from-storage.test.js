'use strict';

/**
 * Compose reads a per-peer leg from object storage when the local copy is
 * gone (released after upload, or the pod's recording directory was wiped).
 *
 * The defect: every compose path read the legs from the pod's recording
 * directory only. A leg not on disk was triaged as `missing`, so an on-demand
 * compose of a released recording failed (or re-rendered without that
 * participant) and the compose reaper counted the recording as `noMedia` and
 * never composed it.
 *
 * Pinned here:
 *   - runComposeJob fetches each missing, stored leg into the scratch stage
 *     and composes from it; the copies are removed when the job ends, on
 *     success and on failure;
 *   - the compose reaper resumes a stranded compose whose legs are only in
 *     storage;
 *   - a leg in neither place is reported unavailable (the on-demand route's
 *     refusal) and is not fetched;
 *   - storage that cannot be read fails the job retryable rather than
 *     composing without that participant;
 *   - a compose on a pod with no recording directory writes its output and
 *     the record there, so the janitor manages it.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');

const RecordingManager = require('../../src/recording/RecordingManager');
const { StoredMediaStage } = require('../../src/recording/storedMediaStage');
const { classifyComposeSources, storedSourceFor } = require('../../src/recording/composeSources');

function tmpRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lvs-compose-storage-${tag}-`));
}

// Object storage stand-in holding the uploaded legs.
function memoryStorage(objects = new Map(), { readable = true } = {}) {
  const reads = [];
  const puts = [];
  return {
    bucket: 'rec-bucket',
    objects,
    reads,
    puts,
    async getReadStream(key) {
      reads.push(key);
      if (!readable) throw new Error('storage 503 SlowDown');
      if (!objects.has(key)) throw new Error(`NoSuchKey ${key}`);
      return Readable.from([objects.get(key)]);
    },
    async putFile(key, localPath) {
      const buf = fs.readFileSync(localPath);
      objects.set(key, buf);
      puts.push(key);
      return { url: `s3://rec-bucket/${key}`, size: buf.length };
    },
  };
}

function makeManager(outputDir) {
  return new RecordingManager({
    router: null,
    transportManager: null,
    channelStore: { redis: null, async get() { return null; } },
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

// ffmpeg stand-in: records every argv, writes the output file it is given.
function mockSpawn({ fail = () => false } = {}) {
  const calls = [];
  const spawnFn = function (_cmd, args) {
    calls.push(args);
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    setImmediate(() => {
      if (fail(args)) { proc.emit('exit', 1, null); return; }
      const out = args[args.length - 1];
      if (typeof out === 'string' && /\.(mp4|m4a)(\.tmp-[\w-]+)?$/.test(out)) {
        fs.writeFileSync(out, Buffer.alloc(4096, 0xcd));
      }
      proc.emit('exit', 0, null);
    });
    return proc;
  };
  spawnFn.calls = calls;
  return spawnFn;
}

// Probe stand-in: any file that exists and is non-empty is a 5 s A/V leg.
const fileProbe = async (file) => {
  try {
    if (fs.statSync(file).size > 0) return { ok: true, hasVideo: true, hasAudio: true, durationMs: 5000 };
  } catch (_) { /* missing */ }
  return { ok: false, error: 'missing' };
};

// A finished S3 per-peer recording whose legs are in storage and whose
// local copies were released: record.json is all that is left on disk.
function releasedRecording(root, storage, { arn = 'arn:local:ivs:channel/compose-storage', recordingId = 'rec-released', legs = 2, record = {}, keepLocal = [] } = {}) {
  const safe = arn.replace(/[^a-zA-Z0-9._-]/g, '_');
  const segDir = path.join(root, safe, recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  const tracks = [];
  for (let i = 1; i <= legs; i++) {
    const legId = `leg-${String(i).padStart(3, '0')}`;
    const file = path.join(segDir, `peer_${legId}.mp4`);
    const key = `${safe}/${recordingId}/peer_${legId}.mp4`;
    const body = Buffer.alloc(6000 + i, i);
    storage.objects.set(key, body);
    if (keepLocal.includes(legId)) fs.writeFileSync(file, body);
    tracks.push({ legId, participantId: `p${i}`, file, key, url: `s3://rec-bucket/${key}`, size: body.length, startedAtMs: 0, endedAtMs: 5000 });
  }
  const rec = {
    recordingId, arn, path: segDir, segments: [], tracks,
    destination: 's3',
    _storage: { destination: 's3', s3: { bucket: 'rec-bucket' } },
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:05.000Z',
    durationMs: 5000,
    composeStatus: 'queued',
    timeline: { version: 1, durationMs: 5000, participantEvents: [], stateEvents: [], audioActivity: null },
    ...record,
  };
  fs.writeFileSync(path.join(segDir, 'record.json'), JSON.stringify(rec));
  return { arn, recordingId, segDir, record: rec, tracks };
}

const inputsOf = (calls) => calls.flatMap((argv) => argv.filter((a, i) => argv[i - 1] === '-i'));

describe('compose — legs that are only in storage', () => {
  it('fetches the released legs into scratch, composes from them, and removes the copies', async () => {
    const root = tmpRoot('ondemand');
    const scratch = tmpRoot('scratch');
    try {
      const storage = memoryStorage();
      const mgr = makeManager(root);
      mgr._probeComposedDurationMs = async () => 5000;
      mgr._backendFor = () => storage;
      const stage = new StoredMediaStage({ root: scratch });
      const r = releasedRecording(root, storage);
      const spawnFn = mockSpawn();

      const res = await mgr.runComposeJob({
        arn: r.arn, recordingId: r.recordingId, segDir: r.segDir,
        candidates: r.tracks.map((t) => ({ legId: t.legId, file: t.file })),
        tracks: r.tracks, recordingDurationMs: 5000, jobId: 'job-s',
        probeFn: fileProbe, spawnFn, backend: storage, stage,
      });

      assert.strictEqual(res.composeStatus, 'ok');
      assert.deepStrictEqual(res.report.inputs.filter((i) => i.kept).map((i) => i.legId), ['leg-001', 'leg-002'],
        'both participants composed');
      assert.deepStrictEqual(storage.reads.sort(), r.tracks.map((t) => t.key).sort(), 'each leg fetched once');
      const legInputs = inputsOf(spawnFn.calls).filter((f) => /peer_leg-\d{3}\.mp4$/.test(f));
      assert.ok(legInputs.length > 0);
      assert.ok(legInputs.every((f) => f.startsWith(scratch)), `ffmpeg read the staged copies: ${legInputs.join(', ')}`);
      assert.deepStrictEqual(fs.readdirSync(scratch), [], 'staged copies removed after the job');
      assert.strictEqual(stage.bytesInUse(), 0);
      assert.ok(storage.puts.includes(`${path.basename(path.dirname(r.segDir))}/${r.recordingId}/composed.mp4`), 'output uploaded');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('mixes a leg still on disk with one only in storage, fetching only the missing one', async () => {
    const root = tmpRoot('mixed');
    const scratch = tmpRoot('scratch');
    try {
      const storage = memoryStorage();
      const mgr = makeManager(root);
      mgr._probeComposedDurationMs = async () => 5000;
      const stage = new StoredMediaStage({ root: scratch });
      const r = releasedRecording(root, storage, { keepLocal: ['leg-001'] });
      const res = await mgr.runComposeJob({
        arn: r.arn, recordingId: r.recordingId, segDir: r.segDir,
        candidates: r.tracks.map((t) => ({ legId: t.legId, file: t.file })),
        tracks: r.tracks, recordingDurationMs: 5000, jobId: 'job-m',
        probeFn: fileProbe, spawnFn: mockSpawn(), backend: storage, sourceBackend: storage, stage,
      });
      assert.strictEqual(res.report.inputs.filter((i) => i.kept).length, 2);
      assert.deepStrictEqual(storage.reads, [r.tracks[1].key]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('removes the staged copies when the compose fails', async () => {
    const root = tmpRoot('fail');
    const scratch = tmpRoot('scratch');
    try {
      const storage = memoryStorage();
      const mgr = makeManager(root);
      const stage = new StoredMediaStage({ root: scratch });
      const r = releasedRecording(root, storage);
      await assert.rejects(mgr.runComposeJob({
        arn: r.arn, recordingId: r.recordingId, segDir: r.segDir,
        candidates: r.tracks.map((t) => ({ legId: t.legId, file: t.file })),
        probeFn: fileProbe, spawnFn: mockSpawn({ fail: () => true }), sourceBackend: storage, stage,
      }), (err) => err.code === 'ComposeFailed');
      assert.deepStrictEqual(fs.readdirSync(scratch), []);
      assert.strictEqual(stage.bytesInUse(), 0);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('fails retryable — not a grid without that participant — when storage cannot be read', async () => {
    const root = tmpRoot('unreadable');
    const scratch = tmpRoot('scratch');
    try {
      const storage = memoryStorage(new Map(), { readable: false });
      const mgr = makeManager(root);
      const stage = new StoredMediaStage({ root: scratch });
      const r = releasedRecording(root, storage);
      const spawnFn = mockSpawn();
      await assert.rejects(mgr.runComposeJob({
        arn: r.arn, recordingId: r.recordingId, segDir: r.segDir,
        candidates: r.tracks.map((t) => ({ legId: t.legId, file: t.file })),
        probeFn: fileProbe, spawnFn, sourceBackend: storage, stage,
      }), (err) => err.code === 'ComposeSourceUnavailable' && err.retryable === true);
      assert.strictEqual(spawnFn.calls.length, 0, 'nothing rendered');
      assert.ok(!fs.existsSync(path.join(r.segDir, 'composed.mp4')));
      assert.deepStrictEqual(fs.readdirSync(scratch), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});

describe('compose reaper — stranded compose whose legs are only in storage', () => {
  it('resumes it from storage instead of counting it as having no media', async () => {
    const root = tmpRoot('reaper');
    const scratch = tmpRoot('scratch');
    try {
      const storage = memoryStorage();
      const mgr = makeManager(root);
      mgr._probeComposedDurationMs = async () => 5000;
      mgr._backendFor = () => storage;
      const stage = new StoredMediaStage({ root: scratch });
      const spawnFn = mockSpawn();
      mgr.runComposeJob = ((orig) => function (opts) {
        return orig.call(this, { ...opts, probeFn: fileProbe, spawnFn, stage });
      })(mgr.runComposeJob);
      const r = releasedRecording(root, storage);

      const { summary } = await mgr.resumeStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(summary.noMedia, 0);
      assert.strictEqual(summary.recovered, 1);
      const onDisk = JSON.parse(fs.readFileSync(path.join(r.segDir, 'record.json'), 'utf8'));
      assert.strictEqual(onDisk.composeStatus, 'ok');
      assert.strictEqual(onDisk.composedSegment.legCount, 2);
      assert.ok(onDisk.composedSegment.url.startsWith('s3://'));
      assert.deepStrictEqual(fs.readdirSync(scratch), []);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('still skips a recording whose legs are neither on disk nor in storage', async () => {
    const root = tmpRoot('reaper-none');
    try {
      const storage = memoryStorage();
      const mgr = makeManager(root);
      const r = releasedRecording(root, storage);
      const rec = { ...r.record, tracks: r.tracks.map((t) => ({ ...t, url: null, uploadStatus: 'failed' })) };
      fs.writeFileSync(path.join(r.segDir, 'record.json'), JSON.stringify(rec));
      const { jobs, counts } = mgr.findStrandedComposeJobs({ statuses: ['queued'] });
      assert.strictEqual(jobs.length, 0);
      assert.strictEqual(counts.noMedia, 1);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('compose sources — where each leg can be read from', () => {
  it('classifies legs as local, stored, or unavailable', () => {
    const root = tmpRoot('classify');
    try {
      const storage = memoryStorage();
      const r = releasedRecording(root, storage, { legs: 3, keepLocal: ['leg-001'] });
      const rec = JSON.parse(JSON.stringify(r.record));
      rec.tracks[2].uploadStatus = 'pending';
      rec.pendingUploads = [rec.tracks[2].key];
      const c = classifyComposeSources(rec, r.tracks.map((t) => ({ legId: t.legId, file: t.file })));
      assert.deepStrictEqual(c.local.map((x) => x.legId), ['leg-001']);
      assert.deepStrictEqual(c.stored.map((x) => x.legId), ['leg-002']);
      assert.deepStrictEqual(c.stored[0].stored, { key: r.tracks[1].key, size: r.tracks[1].size });
      assert.deepStrictEqual(c.unavailable.map((x) => x.legId), ['leg-003'], 'an upload still pending is not in storage');
      assert.strictEqual(c.allStored, false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('does not treat a file:// URL or an unknown size as stored', () => {
    const rec = {
      tracks: [
        { key: 'c/r/peer_leg-001.mp4', url: 'file:///tmp/recordings/c/r/peer_leg-001.mp4', size: 10 },
        { key: 'c/r/peer_leg-002.mp4', url: 's3://b/c/r/peer_leg-002.mp4', size: 0 },
      ],
    };
    assert.strictEqual(storedSourceFor(rec, 'peer_leg-001.mp4'), null);
    assert.strictEqual(storedSourceFor(rec, 'peer_leg-002.mp4'), null);
  });
});

describe('compose — no recording directory on this pod', () => {
  it('writes the output and the record into a new directory the janitor can manage', async () => {
    const root = tmpRoot('nodir');
    const scratch = tmpRoot('scratch');
    try {
      const storage = memoryStorage();
      const mgr = makeManager(root);
      mgr._probeComposedDurationMs = async () => 5000;
      const stage = new StoredMediaStage({ root: scratch });
      const r = releasedRecording(root, storage);
      fs.rmSync(r.segDir, { recursive: true, force: true }); // emptyDir wiped
      const res = await mgr.runComposeJob({
        arn: r.arn, recordingId: r.recordingId, segDir: r.segDir,
        candidates: r.tracks.map((t) => ({ legId: t.legId, file: t.file })),
        tracks: r.tracks, recordingDurationMs: 5000, jobId: 'job-n',
        probeFn: fileProbe, spawnFn: mockSpawn(), backend: storage, sourceBackend: storage,
        record: r.record, stage,
      });
      assert.strictEqual(res.composeStatus, 'ok');
      const onDisk = JSON.parse(fs.readFileSync(path.join(r.segDir, 'record.json'), 'utf8'));
      assert.strictEqual(onDisk.recordingId, r.recordingId);
      assert.strictEqual(onDisk.composeStatus, 'ok', 'the result is recorded beside the output');
      assert.ok(fs.existsSync(path.join(r.segDir, 'composed.mp4')));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('without a record, removes the stored output and the directory it created', async () => {
    const root = tmpRoot('nodir-norec');
    const scratch = tmpRoot('scratch');
    try {
      const storage = memoryStorage();
      const mgr = makeManager(root);
      mgr._probeComposedDurationMs = async () => 5000;
      const stage = new StoredMediaStage({ root: scratch });
      const r = releasedRecording(root, storage);
      fs.rmSync(path.dirname(r.segDir), { recursive: true, force: true });
      const res = await mgr.runComposeJob({
        arn: r.arn, recordingId: r.recordingId, segDir: r.segDir,
        candidates: r.tracks.map((t) => ({ legId: t.legId, file: t.file })),
        tracks: r.tracks, recordingDurationMs: 5000, jobId: 'job-nr',
        probeFn: fileProbe, spawnFn: mockSpawn(), backend: storage, stage,
      });
      assert.ok(res.composedSegment.url.startsWith('s3://'));
      assert.ok(!fs.existsSync(path.dirname(r.segDir)), 'nothing left on the pod that nothing would release');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });
});
