'use strict';

/**
 * Local recording files are released once object storage verifiably holds
 * them — and never before.
 *
 * The defect: no unlink followed a successful putFile for segments, legs or
 * the composed output, so every S3 recording stayed on the pod's small
 * recording disk until it filled. Covered here:
 *   - finalize of an S3 single-file recording deletes the uploaded segment
 *     (size matches what storage reported) and keeps record.json;
 *   - a local destination, a failed upload, a pending repair, a queued
 *     compose, a size mismatch and a file:// (not uploaded) leg all keep
 *     their files;
 *   - the compose job releases legs + composed.mp4 only when its output was
 *     uploaded;
 *   - the per-pod janitor removes a fully-stored recording directory after
 *     the grace period, and nothing else.
 */

// Release is opt-in (off by default until playback is served from storage);
// these tests exercise it switched on.
process.env.RECORDING_DELETE_LOCAL_AFTER_UPLOAD = 'true';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const RecordingManager = require('../../src/recording/RecordingManager');
const {
  releaseBlocker,
  planLocalRelease,
  releaseLocalMedia,
  LocalRecordingJanitor,
} = require('../../src/recording/localMediaRelease');

function tmpRoot(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `lvs-local-release-${tag}-`));
}

// Storage that accepts every upload, reporting the size it read — what
// S3Backend.putFile returns.
function okBackend(uploaded = []) {
  return {
    async putFile(key, localPath) {
      uploaded.push(key);
      return { url: `s3://bucket/${key}`, size: fs.statSync(localPath).size };
    },
  };
}

function makeManager(outputDir, extra = {}) {
  return new RecordingManager({
    router: { rtpCapabilities: { codecs: [] } },
    transportManager: { transports: new Map(), getProducer: () => null, getTransportForProducer: () => null },
    channelStore: null,
    roomManager: { getRoom: () => null },
    meshPipeManager: { pipedProducers: new Map() },
    webhookDispatcher: null,
    streamEventsHub: null,
    uploadRetry: null,
    recordingRepair: null,
    outputDir,
    ...extra,
  });
}

// A finished single-file session whose ffmpeg already exited.
function singleFileSession(mgr, arn, { destination, backend }) {
  const recordingId = 'rec-single';
  const segDir = mgr.recordingDir(arn, recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  const mediaFile = path.join(segDir, 'recording_00000.mp4');
  fs.writeFileSync(mediaFile, Buffer.alloc(4096, 7));
  const exited = new EventEmitter();
  exited.killed = true;
  exited.exitCode = 0;
  exited.kill = () => {};
  mgr.activeRecordings.set(arn, {
    recordingId,
    segDir,
    sdpPath: path.join(segDir, 'input.sdp'),
    startedAt: new Date(Date.now() - 5000),
    config: { enabled: true, destination, s3: destination === 's3' ? { bucket: 'bucket' } : undefined },
    backend,
    segments: [],
    uploadInFlight: new Map(),
    consumers: [],
    transports: [],
    ffmpegProc: exited,
    _stopping: false,
  });
  return { recordingId, segDir, mediaFile };
}

// An on-disk per-peer recording: legs uploaded to S3, compose not run yet.
function perPeerRecording(root, arn, recordingId, { legs = 2, record = {} } = {}) {
  const safe = arn.replace(/[^a-zA-Z0-9._-]/g, '_');
  const segDir = path.join(root, safe, recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  const tracks = [];
  for (let i = 1; i <= legs; i++) {
    const legId = `leg-${String(i).padStart(3, '0')}`;
    const file = path.join(segDir, `peer_${legId}.mp4`);
    fs.writeFileSync(file, Buffer.alloc(8192, 0xab));
    const key = `${safe}/${recordingId}/peer_${legId}.mp4`;
    tracks.push({ legId, file, key, url: `s3://bucket/${key}`, size: 8192, startedAtMs: 0, endedAtMs: 5000 });
  }
  fs.writeFileSync(path.join(segDir, `peer_leg-001.sdp`), 'v=0');
  fs.writeFileSync(path.join(segDir, `peer_leg-001.stderr.log`), 'log');
  const rec = {
    recordingId, arn, path: segDir, segments: [], tracks,
    destination: 's3',
    _storage: { destination: 's3', s3: { bucket: 'bucket' } },
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:05.000Z',
    durationMs: 5000,
    composeStatus: 'queued',
    timeline: { version: 1, durationMs: 5000, participantEvents: [], stateEvents: [], audioActivity: null },
    ...record,
  };
  fs.writeFileSync(path.join(segDir, 'record.json'), JSON.stringify(rec));
  return { segDir, record: rec, tracks };
}

// ffmpeg stand-in for the compose job: writes whatever output it is given.
function mockSpawn() {
  return function (_cmd, args) {
    const proc = new EventEmitter();
    proc.stderr = new EventEmitter();
    proc.kill = () => {};
    setImmediate(() => {
      const out = args[args.length - 1];
      if (typeof out === 'string' && /\.(mp4|m4a)(\.tmp-[\w-]+)?$/.test(out)) {
        fs.writeFileSync(out, Buffer.alloc(4096, 0xcd));
      }
      proc.exitCode = 0;
      proc.emit('exit', 0, null);
    });
    return proc;
  };
}
const okProbe = async () => ({ ok: true, hasVideo: true, hasAudio: true, durationMs: 5000, codecVideo: 'h264', codecAudio: 'aac' });

describe('finalize releases uploaded single-file media', () => {
  it('deletes the uploaded segment for an S3 destination and keeps record.json', async () => {
    const root = tmpRoot('finalize-s3');
    try {
      const mgr = makeManager(root);
      const arn = 'arn:local:ivs:channel/release-s3';
      const uploaded = [];
      const f = singleFileSession(mgr, arn, { destination: 's3', backend: okBackend(uploaded) });
      const record = await mgr.stopRecording(arn);
      assert.ok(record);
      assert.strictEqual(record.segments.length, 1);
      assert.strictEqual(uploaded.length >= 1, true);
      assert.strictEqual(fs.existsSync(f.mediaFile), false, 'uploaded segment removed from local disk');
      assert.ok(fs.existsSync(path.join(f.segDir, 'record.json')), 'record.json kept');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps the file for a local destination — it IS the recording', async () => {
    const root = tmpRoot('finalize-local');
    try {
      const mgr = makeManager(root);
      const arn = 'arn:local:ivs:channel/release-local';
      const f = singleFileSession(mgr, arn, {
        destination: 'local',
        backend: require('../../src/storage').createBackend({ destination: 'local', outputDir: root }),
      });
      const record = await mgr.stopRecording(arn);
      assert.ok(record);
      assert.ok(fs.existsSync(f.mediaFile));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps the file when the upload failed', async () => {
    const root = tmpRoot('finalize-fail');
    try {
      const mgr = makeManager(root);
      const arn = 'arn:local:ivs:channel/release-fail';
      const f = singleFileSession(mgr, arn, {
        destination: 's3',
        backend: { async putFile() { throw new Error('503'); } },
      });
      const record = await mgr.stopRecording(arn);
      assert.strictEqual(record.uploadStatus, 'failed');
      assert.ok(fs.existsSync(f.mediaFile));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('deletes the file once a retried upload lands, not before', async () => {
    const root = tmpRoot('finalize-retry');
    try {
      const mgr = makeManager(root);
      const arn = 'arn:local:ivs:channel/release-retry';
      const f = singleFileSession(mgr, arn, {
        destination: 's3',
        backend: { async putFile() { throw new Error('503'); } },
      });
      const record = await mgr.stopRecording(arn);
      assert.ok(fs.existsSync(f.mediaFile), 'kept while the upload is outstanding');
      const key = record.failedUploads[0];
      await mgr._onRetriedSegmentUploaded(
        { arn, recordingId: f.recordingId, s3Key: key, localPath: f.mediaFile, file: 'recording_00000.mp4' },
        { url: `s3://bucket/${key}`, size: 4096 },
      );
      const onDisk = JSON.parse(fs.readFileSync(path.join(f.segDir, 'record.json'), 'utf8'));
      assert.strictEqual(onDisk.uploadStatus, 'ok');
      assert.strictEqual(fs.existsSync(f.mediaFile), false, 'released once storage holds it');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps local files by default (flag unset)', async () => {
    const root = tmpRoot('finalize-off');
    delete process.env.RECORDING_DELETE_LOCAL_AFTER_UPLOAD;
    try {
      const mgr = makeManager(root);
      const arn = 'arn:local:ivs:channel/release-off';
      const f = singleFileSession(mgr, arn, { destination: 's3', backend: okBackend() });
      await mgr.stopRecording(arn);
      assert.ok(fs.existsSync(f.mediaFile));
    } finally {
      process.env.RECORDING_DELETE_LOCAL_AFTER_UPLOAD = 'true';
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('compose releases legs once its output is in storage', () => {
  it('removes uploaded legs and composed.mp4 after an uploaded compose', async () => {
    const root = tmpRoot('compose-s3');
    try {
      const mgr = makeManager(root);
      mgr._probeComposedDurationMs = async () => 5000;
      const arn = 'arn:local:ivs:channel/compose-s3';
      const { segDir, tracks } = perPeerRecording(root, arn, 'rec-compose');
      const res = await mgr.runComposeJob({
        arn, recordingId: 'rec-compose', segDir,
        candidates: tracks.map((t) => ({ legId: t.legId, file: t.file })),
        tracks, recordingDurationMs: 5000, jobId: 'job-1',
        probeFn: okProbe, spawnFn: mockSpawn(), backend: okBackend(),
      });
      assert.strictEqual(res.composeStatus, 'ok');
      const left = fs.readdirSync(segDir).sort();
      assert.deepStrictEqual(left, ['peer_leg-001.sdp', 'peer_leg-001.stderr.log', 'record.json'],
        'legs and composed.mp4 removed; scratch left for the janitor');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps everything when the composed output stayed local (no backend)', async () => {
    const root = tmpRoot('compose-local');
    try {
      const mgr = makeManager(root);
      mgr._probeComposedDurationMs = async () => 5000;
      const arn = 'arn:local:ivs:channel/compose-local';
      const { segDir, tracks } = perPeerRecording(root, arn, 'rec-compose-local');
      await mgr.runComposeJob({
        arn, recordingId: 'rec-compose-local', segDir,
        candidates: tracks.map((t) => ({ legId: t.legId, file: t.file })),
        tracks, recordingDurationMs: 5000, jobId: 'job-2',
        probeFn: okProbe, spawnFn: mockSpawn(), backend: null,
      });
      for (const t of tracks) assert.ok(fs.existsSync(t.file), 'legs kept');
      assert.ok(fs.existsSync(path.join(segDir, 'composed.mp4')), 'local-only composed kept');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('release decision', () => {
  const base = {
    recordingId: 'r1', destination: 's3', endedAt: '2026-01-01T00:00:00Z',
    segments: [{ key: 'c/r1/recording_00000.mp4', url: 's3://b/c/r1/recording_00000.mp4', size: 10 }],
  };

  it('blocks on every outstanding state', () => {
    assert.strictEqual(releaseBlocker(base), null);
    assert.strictEqual(releaseBlocker({ ...base, destination: 'local' }), 'not-s3-destination');
    assert.strictEqual(releaseBlocker({ ...base, destination: undefined }), 'not-s3-destination');
    assert.strictEqual(releaseBlocker({ ...base, endedAt: undefined }), 'not-finalized');
    assert.strictEqual(releaseBlocker({ ...base, uploadStatus: 'pending' }), 'upload-pending');
    assert.strictEqual(releaseBlocker({ ...base, uploadStatus: 'failed' }), 'upload-failed');
    assert.strictEqual(releaseBlocker({ ...base, uploadStatus: 'ok' }), null);
    assert.strictEqual(releaseBlocker({ ...base, pendingUploads: ['k'] }), 'uploads-pending');
    assert.strictEqual(releaseBlocker({ ...base, integrity: 'degraded' }), 'repair-pending');
    assert.strictEqual(releaseBlocker({ ...base, integrity: 'degraded' }, { repairQueued: false }), null);
    assert.strictEqual(releaseBlocker({ ...base, integrity: 'degraded', muxRepair: 'queued' }), 'repair-pending');
    assert.strictEqual(releaseBlocker({ ...base, integrity: 'degraded', muxRepair: 'none' }), null);
    assert.strictEqual(releaseBlocker({ ...base, integrity: 'ok', muxRepair: 'queued' }), null, 'repair finished');
    assert.strictEqual(releaseBlocker({ ...base, composeStatus: 'running' }), 'compose-pending');
    assert.strictEqual(releaseBlocker({ ...base, composeStatus: 'skipped', tracks: [{}] }), 'compose-pending');
    assert.strictEqual(releaseBlocker({ ...base, composeStatus: 'failed' }), 'compose-unsettled');
    assert.strictEqual(releaseBlocker({ ...base, composeStatus: 'failed' }, { mode: 'janitor' }), null);
    assert.strictEqual(releaseBlocker({ ...base, composeStatus: 'ok', composedSegment: { url: 'file:///x' } }), 'composed-not-stored');
  });

  it('keeps files that are not stored, or whose size differs from what storage reported', () => {
    const root = tmpRoot('plan');
    try {
      const segDir = path.join(root, 'chan', 'r1');
      fs.mkdirSync(segDir, { recursive: true });
      fs.writeFileSync(path.join(segDir, 'recording_00000.mp4'), Buffer.alloc(10));
      fs.writeFileSync(path.join(segDir, 'recording_00001.mp4'), Buffer.alloc(12));
      fs.writeFileSync(path.join(segDir, 'peer_leg-001.mp4'), Buffer.alloc(5));
      fs.writeFileSync(path.join(segDir, 'peer_leg-001.repaired.mp4'), Buffer.alloc(5));
      const record = {
        ...base,
        segments: [
          ...base.segments,
          { key: 'c/r1/recording_00001.mp4', url: 's3://b/1', size: 11 },  // rewritten since upload
        ],
        tracks: [{ key: 'c/r1/peer_leg-001.mp4', file: path.join(segDir, 'peer_leg-001.mp4'), url: 'file:///x', size: 5 }],
      };
      const plan = planLocalRelease(record, segDir);
      assert.deepStrictEqual(plan.remove, ['recording_00000.mp4']);
      assert.deepStrictEqual(plan.keep.map((k) => k.name).sort(),
        ['peer_leg-001.mp4', 'peer_leg-001.repaired.mp4', 'recording_00001.mp4']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a directory that is not <root>/<channel>/<recordingId>', () => {
    const root = tmpRoot('guard');
    try {
      const segDir = path.join(root, 'chan', 'other');
      fs.mkdirSync(segDir, { recursive: true });
      fs.writeFileSync(path.join(segDir, 'recording_00000.mp4'), Buffer.alloc(10));
      const r = releaseLocalMedia(base, segDir, { root });
      assert.strictEqual(r.blocker, 'path-mismatch');
      assert.ok(fs.existsSync(path.join(segDir, 'recording_00000.mp4')));
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('per-pod local recording janitor', () => {
  const now = Date.parse('2026-01-02T00:00:00Z');
  const longAgo = new Date(now - 3 * 60 * 60 * 1000);

  function stored(root, arn, id, record = {}) {
    const r = perPeerRecording(root, arn, id, {
      record: {
        composeStatus: 'ok',
        composedSegment: { key: `x/${id}/composed.mp4`, url: `s3://bucket/x/${id}/composed.mp4`, size: 4096 },
        thumbnailKey: `x/${id}/thumbnail.jpg`,
        ...record,
      },
    });
    fs.writeFileSync(path.join(r.segDir, 'composed.mp4'), Buffer.alloc(4096));
    fs.writeFileSync(path.join(r.segDir, 'thumbnail.jpg'), Buffer.alloc(100));
    for (const n of fs.readdirSync(r.segDir)) fs.utimesSync(path.join(r.segDir, n), longAgo, longAgo);
    return r;
  }

  it('removes a fully-stored recording directory after the grace period', () => {
    const root = tmpRoot('janitor');
    try {
      const a = stored(root, 'arn:local:ivs:channel/j', 'rec-done');
      const janitor = new LocalRecordingJanitor({ outputDir: root, graceMs: 60 * 60 * 1000, now: () => now });
      const s = janitor.runOnce();
      assert.strictEqual(s.dirsRemoved, 1);
      assert.strictEqual(fs.existsSync(a.segDir), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('leaves young, busy, local, unrecorded and partly-unstored recordings alone', () => {
    const root = tmpRoot('janitor-keep');
    try {
      const young = stored(root, 'arn:local:ivs:channel/j', 'rec-young');
      fs.utimesSync(path.join(young.segDir, 'record.json'), new Date(now - 60 * 1000), new Date(now - 60 * 1000));
      const busy = stored(root, 'arn:local:ivs:channel/j', 'rec-busy');
      const local = stored(root, 'arn:local:ivs:channel/j', 'rec-local', { destination: 'local', _storage: { destination: 'local' } });
      const pending = stored(root, 'arn:local:ivs:channel/j', 'rec-pending', { uploadStatus: 'pending', pendingUploads: ['k'] });
      const partial = stored(root, 'arn:local:ivs:channel/j', 'rec-partial');
      fs.writeFileSync(path.join(partial.segDir, 'peer_leg-001.repaired.mp4'), Buffer.alloc(10));
      const inProgress = path.join(root, 'arn_local_ivs_channel_j', 'rec-live');
      fs.mkdirSync(inProgress, { recursive: true });
      fs.writeFileSync(path.join(inProgress, 'recording_00000.mp4'), Buffer.alloc(10));

      const janitor = new LocalRecordingJanitor({
        outputDir: root, graceMs: 60 * 60 * 1000, now: () => now,
        isBusy: (id) => id === 'rec-busy',
      });
      janitor.runOnce();

      for (const r of [young, busy, local, pending]) {
        for (const t of r.tracks) assert.ok(fs.existsSync(t.file), `${r.record.recordingId} legs kept`);
      }
      assert.ok(fs.existsSync(path.join(inProgress, 'recording_00000.mp4')), 'no record.json: untouched');
      // Partly unstored: the stored files go, the unknown file and record.json stay.
      assert.deepStrictEqual(fs.readdirSync(partial.segDir).sort(), ['peer_leg-001.repaired.mp4', 'record.json']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('readers using local files block release', () => {
  it('keeps a recording another reader has pinned, and releases it once unpinned', () => {
    const { pinRecording } = require('../../src/recording/storedMediaStage');
    const root = tmpRoot('pinned');
    try {
      const mgr = makeManager(root);
      const { segDir, record } = perPeerRecording(root, 'arn:local:ivs:channel/pinned', 'rec-pinned');
      const rec = { ...record, composeStatus: undefined }; // compose not used: nothing else holds the legs
      const unpin = pinRecording('rec-pinned');
      assert.strictEqual(mgr._releaseUploadedLocalMedia(rec, segDir), null);
      assert.ok(fs.existsSync(path.join(segDir, 'peer_leg-001.mp4')), 'kept while pinned');
      unpin();
      const r = mgr._releaseUploadedLocalMedia(rec, segDir);
      assert.deepStrictEqual(r.removed.sort(), ['peer_leg-001.mp4', 'peer_leg-002.mp4']);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});
