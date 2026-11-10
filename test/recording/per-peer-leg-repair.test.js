'use strict';

/**
 * Mux-repair covers per-peer legs, and can work from storage.
 *
 * The defects:
 *   - finalize probed only single-file segments. A per-peer leg that ffmpeg
 *     left unreadable, or that was SIGKILLed at the finalize hard ceiling
 *     (tracks[].repair 'pending'), was never probed and never queued for
 *     repair, so the recording was graded `ok` and the leg stayed broken;
 *   - the repair worker only re-muxed the pod's local file; with the file
 *     gone (released, or the pod restarted) the entry was dropped;
 *   - after a repair the local file no longer matched the size the record
 *     listed for it, so local-media release kept it forever.
 *
 * Pinned here:
 *   - finalize probes every leg, stamps tracks[].integrity, grades the
 *     recording degraded and queues one repair entry per stored degraded leg
 *     (with legId, key and storage snapshot);
 *   - the recording's integrity follows its legs: it stays degraded while a
 *     leg repair is queued, then becomes ok, or truncated if a leg could not
 *     be repaired;
 *   - the worker repairs a local file in place, records the new stored size,
 *     and local-media release can then delete it;
 *   - the worker repairs a leg that is only in storage from a scratch copy,
 *     and leaves no scratch behind;
 *   - the queue keeps (does not drop) an entry whose local file is gone when
 *     storage can stand in.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');

const RecordingManager = require('../../src/recording/RecordingManager');
const RecordingRepair = require('../../src/recording/RecordingRepair');
const { createMuxRepairFn } = require('../../src/recording/muxRepairWorker');
const { StoredMediaStage } = require('../../src/recording/storedMediaStage');

const S3_CFG = {
  enabled: true, destination: 's3', composePerPeer: false,
  s3: { bucket: 'rec-bucket', region: 'us-east-1' },
};
const STORAGE = { destination: 's3', s3: { bucket: 'rec-bucket', region: 'us-east-1' } };

function tmpRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lvs-leg-repair-${tag}-`));
}

function fakeRedis() {
  const lists = new Map();
  const list = (k) => { if (!lists.has(k)) lists.set(k, []); return lists.get(k); };
  return {
    connected: true,
    lists,
    client: {
      async rPush(k, v) { list(k).push(v); return list(k).length; },
      async lPop(k) { return list(k).shift() || null; },
      async lLen(k) { return list(k).length; },
      async lRange(k, start = 0, end = -1) { const l = list(k); return l.slice(start, end === -1 ? undefined : end + 1); },
      async lSet(k, i, v) { list(k)[i] = v; return 'OK'; },
      async lTrim() { return 'OK'; },
    },
  };
}

function memoryStorage(objects = new Map()) {
  const puts = [];
  const reads = [];
  return {
    bucket: 'rec-bucket',
    objects,
    puts,
    reads,
    async putFile(key, localPath) {
      const buf = fs.readFileSync(localPath);
      objects.set(key, buf);
      puts.push(key);
      return { url: `s3://rec-bucket/${key}`, size: buf.length };
    },
    async getReadStream(key) {
      reads.push(key);
      if (!objects.has(key)) throw new Error(`NoSuchKey ${key}`);
      return Readable.from([objects.get(key)]);
    },
  };
}

function makeManager(outputDir, { redis = fakeRedis(), recordingRepair = null } = {}) {
  return new RecordingManager({
    router: { rtpCapabilities: { codecs: [] } },
    transportManager: { transports: new Map(), getProducer: () => null, getTransportForProducer: () => null },
    channelStore: { redis, async get() { return { recordingConfiguration: S3_CFG }; } },
    roomManager: { getRoom: () => null },
    meshPipeManager: { pipedProducers: new Map() },
    webhookDispatcher: null,
    streamEventsHub: { emit() {} },
    uploadRetry: null,
    recordingRepair,
    outputDir,
  });
}

function exitedProc() {
  const p = new EventEmitter();
  p.killed = true;
  p.exitCode = 0;
  p.kill = () => {};
  return p;
}

// ffmpeg stand-in for the re-mux: writes `size` bytes to the output.
function remuxSpawn({ size = 7000 } = {}) {
  const calls = [];
  const fn = (_cmd, args) => {
    calls.push(args);
    const p = new EventEmitter();
    p.stderr = new EventEmitter();
    p.kill = () => {};
    setImmediate(() => {
      fs.writeFileSync(args[args.length - 1], Buffer.alloc(size, 0x11));
      p.emit('exit', 0);
    });
    return p;
  };
  fn.calls = calls;
  return fn;
}

describe('finalize — per-peer legs are probed and queued for repair', () => {
  it('grades a recording with an unreadable leg degraded and queues that leg', async () => {
    const root = tmpRoot('finalize');
    try {
      const enqueued = [];
      const recordingRepair = { async enqueue(e) { enqueued.push(e); return true; } };
      const mgr = makeManager(root, { recordingRepair });
      const probed = [];
      mgr._probeIntegrity = async (files) => {
        probed.push(...files);
        return {
          grade: files.some((f) => /peer_leg-002/.test(f)) ? 'degraded' : 'unknown',
          results: files.map((filePath) => ({ filePath, probe: { ok: !/peer_leg-002/.test(filePath) } })),
        };
      };
      const arn = 'arn:local:ivs:channel/leg-probe';
      const recordingId = 'rec-legs';
      const segDir = mgr.recordingDir(arn, recordingId);
      fs.mkdirSync(segDir, { recursive: true });
      const startedAt = Date.now() - 10_000;
      const legs = ['leg-001', 'leg-002'].map((legId, i) => {
        const outFile = path.join(segDir, `peer_${legId}.mp4`);
        fs.writeFileSync(outFile, Buffer.alloc(8192 + i, 3));
        return {
          leg: { legId, participantId: `p${i + 1}`, userId: `u${i + 1}`, videoProducerId: `v${i + 1}`, audioProducerId: `a${i + 1}` },
          proc: exitedProc(), outFile, startedAt, transports: [], consumers: [], bridges: [],
        };
      });
      mgr.activeRecordings.set(arn, {
        recordingId, segDir, sdpPath: path.join(segDir, 'input.sdp'),
        startedAt: new Date(startedAt), config: S3_CFG,
        backend: memoryStorage(), segments: [], uploadInFlight: new Map(), consumers: [], transports: [],
        legSessions: legs, participantEvents: [], _stopping: false,
      });

      const record = await mgr.stopRecording(arn);

      assert.ok(probed.some((f) => /peer_leg-001\.mp4$/.test(f)) && probed.some((f) => /peer_leg-002\.mp4$/.test(f)),
        'every leg probed');
      assert.strictEqual(record.integrity, 'degraded');
      assert.strictEqual(record.muxRepair, 'queued');
      const [t1, t2] = record.tracks;
      assert.strictEqual(t1.integrity, 'ok');
      assert.strictEqual(t2.integrity, 'degraded');
      assert.strictEqual(t2.repair, 'queued');
      assert.strictEqual(enqueued.length, 1);
      assert.strictEqual(enqueued[0].legId, 'leg-002');
      assert.strictEqual(enqueued[0].s3Key, t2.key);
      assert.strictEqual(enqueued[0].localPath, legs[1].outFile);
      assert.strictEqual(enqueued[0].storage.destination, 's3');
      assert.strictEqual(enqueued[0].storage.s3.bucket, 'rec-bucket');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

// A persisted degraded per-peer record with two legs queued for repair.
async function degradedLegRecord(mgr, redis, root, { arn = 'arn:local:ivs:channel/leg-mark', recordingId = 'rec-mark' } = {}) {
  const safe = arn.replace(/[^a-zA-Z0-9._-]/g, '_');
  const segDir = path.join(root, safe, recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  const tracks = ['leg-001', 'leg-002'].map((legId) => {
    const file = path.join(segDir, `peer_${legId}.mp4`);
    fs.writeFileSync(file, Buffer.alloc(5000, 1));
    const key = `${safe}/${recordingId}/peer_${legId}.mp4`;
    return { legId, file, key, url: `s3://rec-bucket/${key}`, size: 5000, integrity: 'degraded', repair: 'queued' };
  });
  const rec = {
    recordingId, arn, path: segDir, segments: [], tracks, destination: 's3', _storage: STORAGE,
    startedAt: '2026-01-01T00:00:00.000Z', endedAt: '2026-01-01T00:00:05.000Z',
    integrity: 'degraded', muxRepair: 'queued', composeStatus: 'ok',
    composedSegment: { key: `${safe}/${recordingId}/composed.mp4`, url: `s3://rec-bucket/${safe}/${recordingId}/composed.mp4`, size: 4000 },
  };
  await redis.client.rPush(`recordings:${arn}`, JSON.stringify(rec));
  fs.writeFileSync(path.join(segDir, 'record.json'), JSON.stringify(rec));
  return { arn, recordingId, segDir, tracks };
}

const stored = async (redis, arn) => JSON.parse((await redis.client.lRange(`recordings:${arn}`))[0]);

describe('recording integrity follows its legs', () => {
  it('stays degraded while a leg repair is queued, then becomes ok', async () => {
    const root = tmpRoot('mark-ok');
    try {
      const redis = fakeRedis();
      const mgr = makeManager(root, { redis });
      const r = await degradedLegRecord(mgr, redis, root);
      assert.strictEqual(await mgr.markRecordingIntegrity(r.arn, r.recordingId, 'ok', { legId: 'leg-001' }), true);
      let rec = await stored(redis, r.arn);
      assert.strictEqual(rec.tracks[0].integrity, 'ok');
      assert.strictEqual(rec.tracks[0].repair, 'repaired');
      assert.strictEqual(rec.integrity, 'degraded', 'leg-002 still queued');
      await mgr.markRecordingIntegrity(r.arn, r.recordingId, 'ok', { legId: 'leg-002' });
      rec = await stored(redis, r.arn);
      assert.strictEqual(rec.integrity, 'ok');
      const onDisk = JSON.parse(fs.readFileSync(path.join(r.segDir, 'record.json'), 'utf8'));
      assert.strictEqual(onDisk.integrity, 'ok', 'record.json kept in step');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('becomes truncated when a leg could not be repaired', async () => {
    const root = tmpRoot('mark-trunc');
    try {
      const redis = fakeRedis();
      const mgr = makeManager(root, { redis });
      const r = await degradedLegRecord(mgr, redis, root);
      await mgr.markRecordingIntegrity(r.arn, r.recordingId, 'truncated', { legId: 'leg-001' });
      await mgr.markRecordingIntegrity(r.arn, r.recordingId, 'ok', { legId: 'leg-002' });
      const rec = await stored(redis, r.arn);
      assert.strictEqual(rec.tracks[0].repair, 'failed');
      assert.strictEqual(rec.integrity, 'truncated');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('mux-repair worker', () => {
  it('repairs a local leg in place, records the new stored size, and the file can then be released', async () => {
    const root = tmpRoot('worker-local');
    const prev = process.env.RECORDING_DELETE_LOCAL_AFTER_UPLOAD;
    process.env.RECORDING_DELETE_LOCAL_AFTER_UPLOAD = 'true';
    try {
      const redis = fakeRedis();
      const mgr = makeManager(root, { redis });
      const storage = memoryStorage();
      mgr._backendFor = () => storage;
      const r = await degradedLegRecord(mgr, redis, root);
      // Only leg-001 needs repair in this test.
      await mgr.markRecordingIntegrity(r.arn, r.recordingId, 'ok', { legId: 'leg-002' });
      const repair = createMuxRepairFn({
        recordingManager: mgr, spawnImpl: remuxSpawn({ size: 7000 }), verify: async () => ({ ok: true }),
      });
      const res = await repair({
        arn: r.arn, recordingId: r.recordingId, legId: 'leg-001', localPath: r.tracks[0].file,
        s3Key: r.tracks[0].key, storage: STORAGE, destination: 's3',
      });
      assert.deepStrictEqual(res, { repaired: true, finalIntegrity: 'ok' });
      assert.deepStrictEqual(storage.puts, [r.tracks[0].key], 're-uploaded over the same key');
      const rec = await stored(redis, r.arn);
      assert.strictEqual(rec.tracks[0].size, 7000, 'stored size updated to the repaired file');
      assert.strictEqual(rec.integrity, 'ok');
      assert.ok(!fs.existsSync(r.tracks[0].file), 'repaired local copy released (size matches storage)');
      assert.ok(!fs.readdirSync(r.segDir).some((f) => /\.repaired\.mp4$/.test(f)), 'no repair scratch left');
    } finally {
      if (prev === undefined) delete process.env.RECORDING_DELETE_LOCAL_AFTER_UPLOAD;
      else process.env.RECORDING_DELETE_LOCAL_AFTER_UPLOAD = prev;
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('repairs a leg that is only in storage from a scratch copy, leaving no scratch', async () => {
    const root = tmpRoot('worker-stored');
    const scratch = tmpRoot('scratch');
    try {
      const redis = fakeRedis();
      const mgr = makeManager(root, { redis });
      const storage = memoryStorage();
      mgr._backendFor = () => storage;
      const r = await degradedLegRecord(mgr, redis, root);
      storage.objects.set(r.tracks[1].key, Buffer.alloc(5000, 2));
      fs.unlinkSync(r.tracks[1].file); // released / pod restarted
      const spawnImpl = remuxSpawn({ size: 6500 });
      const stage = new StoredMediaStage({ root: scratch });
      const repair = createMuxRepairFn({ recordingManager: mgr, spawnImpl, verify: async () => ({ ok: true }), stage });
      const res = await repair({
        arn: r.arn, recordingId: r.recordingId, legId: 'leg-002', localPath: r.tracks[1].file,
        s3Key: r.tracks[1].key, storage: STORAGE, destination: 's3',
      });
      assert.strictEqual(res.repaired, true);
      assert.deepStrictEqual(storage.reads, [r.tracks[1].key]);
      const input = spawnImpl.calls[0][spawnImpl.calls[0].indexOf('-i') + 1];
      assert.ok(input.startsWith(scratch), `re-muxed the staged copy (${input})`);
      assert.strictEqual(storage.objects.get(r.tracks[1].key).length, 6500, 'repaired object uploaded');
      assert.ok(!fs.existsSync(r.tracks[1].file), 'nothing written into the recording directory');
      assert.deepStrictEqual(fs.readdirSync(scratch), [], 'scratch removed');
      const rec = await stored(redis, r.arn);
      assert.strictEqual(rec.tracks[1].integrity, 'ok');
      assert.strictEqual(rec.tracks[1].size, 6500);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(scratch, { recursive: true, force: true });
    }
  });

  it('gives up without uploading when the re-muxed file still does not verify', async () => {
    const root = tmpRoot('worker-verify');
    try {
      const redis = fakeRedis();
      const mgr = makeManager(root, { redis });
      const storage = memoryStorage();
      mgr._backendFor = () => storage;
      const r = await degradedLegRecord(mgr, redis, root);
      const repair = createMuxRepairFn({
        recordingManager: mgr, spawnImpl: remuxSpawn(), verify: async () => ({ ok: false, stderr: 'moov atom not found' }),
      });
      const res = await repair({
        arn: r.arn, recordingId: r.recordingId, legId: 'leg-001', localPath: r.tracks[0].file,
        s3Key: r.tracks[0].key, storage: STORAGE,
      });
      assert.strictEqual(res.repaired, false);
      assert.match(res.message, /moov atom/);
      assert.deepStrictEqual(storage.puts, []);
      assert.strictEqual(fs.statSync(r.tracks[0].file).size, 5000, 'original kept');
      assert.ok(!fs.readdirSync(r.segDir).some((f) => /\.repaired\.mp4$/.test(f)));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('repair queue — local file gone, storage can stand in', () => {
  it('runs the repair instead of dropping the entry', async () => {
    const redisMesh = fakeRedis();
    const repair = new RecordingRepair({ redisMesh, nodeId: 'pod-a', existsFn: () => false });
    await repair.enqueue({
      arn: 'arn:x', recordingId: 'rec-q', legId: 'leg-001', localPath: '/gone/peer_leg-001.mp4',
      destination: 's3', s3Key: 'x/rec-q/peer_leg-001.mp4', storage: STORAGE,
    });
    const seen = [];
    repair.start(async (entry) => { seen.push(entry); return { repaired: true }; });
    const q = redisMesh.lists.get('recording-repair:pod-a');
    q[0] = JSON.stringify({ ...JSON.parse(q[0]), nextAttemptAt: 0 });
    await repair._drain();
    repair.stop();
    assert.strictEqual(seen.length, 1);
    assert.strictEqual(seen[0].legId, 'leg-001');
    assert.strictEqual(seen[0].storage.s3.bucket, 'rec-bucket');
  });

  it('still drops an entry with no storage to fall back on', async () => {
    const redisMesh = fakeRedis();
    const repair = new RecordingRepair({ redisMesh, nodeId: 'pod-a', existsFn: () => false });
    await repair.enqueue({ arn: 'arn:x', recordingId: 'rec-q', localPath: '/gone/recording_00000.mp4', destination: 's3', s3Key: 'k' });
    let calls = 0;
    repair.start(async () => { calls += 1; return { repaired: true }; });
    const q = redisMesh.lists.get('recording-repair:pod-a');
    q[0] = JSON.stringify({ ...JSON.parse(q[0]), nextAttemptAt: 0 });
    await repair._drain();
    repair.stop();
    assert.strictEqual(calls, 0);
    assert.strictEqual(q.length, 0);
  });
});
