'use strict';

/**
 * A failed storage upload must not destroy a single-file recording.
 *
 * The defect: `_uploadSegment` hands a failed PUT to the durable retry queue
 * and rethrows, so `session.segments` stays empty. Finalize then saw "zero
 * tracks, zero segments", deleted the recording directory and returned
 * without persisting a record — the retry worker found no file, and the
 * recording was gone for good after one transient storage error.
 *
 * The contract pinned here:
 *   - local media that did not upload is never pruned;
 *   - the record is persisted with uploadStatus 'pending' (queued for retry)
 *     or 'failed' (no retry possible), naming the keys in pendingUploads /
 *     failedUploads, and the recording.completed webhook is held back while
 *     uploads are pending;
 *   - a successful retry patches the persisted record's segments[], flips
 *     uploadStatus to 'ok' and only then emits recording.completed;
 *   - a retry that gives up moves the key to failedUploads, sets
 *     uploadStatus 'failed', and keeps the local file.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const RecordingManager = require('../src/recording/RecordingManager');
const RecordingUploadRetry = require('../src/recording/recording-upload-retry');

// One in-memory Redis serving both the recordings list (channelStore.redis)
// and the retry queue (uploadRetry's redisMesh).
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
      async lRange(k, start = 0, end = -1) {
        const l = list(k);
        return l.slice(start, end === -1 ? undefined : end + 1);
      },
      async lSet(k, i, v) { list(k)[i] = v; return 'OK'; },
      async lTrim() { return 'OK'; },
    },
  };
}

function fixture({ withRetry = true } = {}) {
  const redis = fakeRedis();
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-upload-pending-'));
  const arn = 'arn:local:ivs:channel/upload-pending';
  const webhooks = [];
  const stateChanges = [];
  const uploadRetry = withRetry
    ? new RecordingUploadRetry({ redisMesh: redis, nodeId: 'pod-test', maxAttempts: 2 })
    : null;
  const mgr = new RecordingManager({
    router: { rtpCapabilities: { codecs: [] } },
    transportManager: { transports: new Map(), getProducer: () => null, getTransportForProducer: () => null },
    channelStore: {
      redis,
      async get() { return { recordingConfiguration: { enabled: true, destination: 'local' } }; },
    },
    roomManager: { getRoom: () => null },
    meshPipeManager: { pipedProducers: new Map() },
    webhookDispatcher: { async emit(a, type, payload) { webhooks.push({ type, payload }); } },
    streamEventsHub: { emit(a, type, payload) { stateChanges.push({ type, payload }); } },
    uploadRetry,
    outputDir,
  });

  // A finished single-file session: ffmpeg already exited, one media file on
  // disk, and a storage backend that is failing right now.
  const recordingId = 'rec-upload-pending';
  const segDir = mgr.recordingDir(arn, recordingId);
  fs.mkdirSync(segDir, { recursive: true });
  const mediaFile = path.join(segDir, 'recording_00000.mp4');
  fs.writeFileSync(mediaFile, Buffer.alloc(4096, 7));
  const exited = new EventEmitter();
  exited.killed = true;
  exited.exitCode = 0;
  exited.kill = () => {};
  const session = {
    recordingId,
    segDir,
    sdpPath: path.join(segDir, 'input.sdp'),
    startedAt: new Date(Date.now() - 5000),
    config: { enabled: true, destination: 'local' },
    backend: { async putFile() { throw new Error('storage 503 SlowDown'); } },
    segments: [],
    uploadInFlight: new Map(),
    consumers: [],
    transports: [],
    ffmpegProc: exited,
    _stopping: false,
  };
  mgr.activeRecordings.set(arn, session);

  const queueKey = `recording-upload-retry:pod-test`;
  // The retry schedule's first slot is 5s out; make every queued entry due.
  const makeQueueDue = () => {
    const q = redis.lists.get(queueKey) || [];
    for (let i = 0; i < q.length; i++) {
      q[i] = JSON.stringify({ ...JSON.parse(q[i]), nextAttemptAt: 0 });
    }
  };
  // What src/app.js registers: re-upload via a backend and return nothing.
  // Recording-owned entries must not depend on it.
  const appUploadFnCalls = [];
  const appUploadFn = async (entry) => { appUploadFnCalls.push(entry); };

  const cleanup = () => {
    if (uploadRetry) uploadRetry.stop();
    try { fs.rmSync(outputDir, { recursive: true, force: true }); } catch (_) {}
  };
  return {
    mgr, arn, redis, uploadRetry, recordingId, segDir, mediaFile, webhooks, stateChanges,
    queueKey, makeQueueDue, appUploadFn, appUploadFnCalls, cleanup,
  };
}

const completed = (webhooks) => webhooks.filter((w) => w.type === 'recording.completed');

describe('recording — failed upload keeps the recording', () => {
  it('persists an upload-pending record and keeps the media when the upload fails', async () => {
    const f = fixture();
    try {
      const record = await f.mgr.stopRecording(f.arn);

      assert.ok(record, 'a recording whose media is on disk must not be pruned');
      assert.ok(fs.existsSync(f.mediaFile), 'the local media file must be kept for the retry');
      assert.strictEqual(record.uploadStatus, 'pending');
      assert.deepStrictEqual(record.segments, []);
      const key = `${f.mgr.channelDir(f.arn).split(path.sep).pop()}/${f.recordingId}/recording_00000.mp4`;
      assert.deepStrictEqual(record.pendingUploads, [key]);
      assert.deepStrictEqual(record.failedUploads, []);

      const listed = await f.mgr.listRecordings(f.arn);
      assert.strictEqual(listed.length, 1, 'the record must be persisted');
      assert.strictEqual(listed[0].uploadStatus, 'pending');

      assert.strictEqual(completed(f.webhooks).length, 0,
        'recording.completed is held back until the media is in storage');
      const pruned = f.stateChanges.find((e) => e.payload && e.payload.pruned);
      assert.strictEqual(pruned, undefined, 'no pruned state-change for a retained recording');

      const queued = (f.redis.lists.get(f.queueKey) || []).map((r) => JSON.parse(r));
      assert.strictEqual(queued.length, 1, 'one retry entry');
      assert.strictEqual(queued[0].localPath, f.mediaFile);
      assert.strictEqual(queued[0].s3Key, key);
    } finally { f.cleanup(); }
  });

  it('a successful retry patches segments[], clears the pending state and emits recording.completed', async () => {
    const f = fixture();
    try {
      await f.mgr.stopRecording(f.arn);
      f.uploadRetry.start(f.appUploadFn);
      f.makeQueueDue();
      await f.uploadRetry._drain();

      assert.strictEqual(f.appUploadFnCalls.length, 0,
        'recording-owned entries are uploaded by the recording manager');
      assert.strictEqual((f.redis.lists.get(f.queueKey) || []).length, 0, 'entry consumed');

      const [rec] = await f.mgr.listRecordings(f.arn);
      assert.strictEqual(rec.uploadStatus, 'ok');
      assert.deepStrictEqual(rec.pendingUploads, []);
      assert.strictEqual(rec.segments.length, 1);
      assert.strictEqual(rec.segments[0].size, 4096);
      assert.ok(rec.segments[0].url.endsWith('recording_00000.mp4'));
      assert.strictEqual(rec.totalSize, 4096);
      assert.strictEqual(rec.sizeBytes, 4096);
      assert.strictEqual(rec.s3Url, rec.segments[0].url);

      const onDisk = JSON.parse(fs.readFileSync(path.join(f.segDir, 'record.json'), 'utf8'));
      assert.strictEqual(onDisk.uploadStatus, 'ok', 'record.json fallback is patched too');
      assert.strictEqual(onDisk.segments.length, 1);

      const hooks = completed(f.webhooks);
      assert.strictEqual(hooks.length, 1, 'recording.completed fires once the media is stored');
      assert.strictEqual(hooks[0].payload.recordingId, f.recordingId);
      assert.deepStrictEqual(hooks[0].payload.segments, rec.segments);
      assert.strictEqual(hooks[0].payload.recordingProfile, 'none');
      assert.strictEqual(hooks[0].payload.composePerPeer, false);
      assert.strictEqual(rec.completedWebhookProfile, undefined, 'deferred-webhook marker cleared');
    } finally { f.cleanup(); }
  });

  it('a retry that gives up marks the upload failed and keeps the media', async () => {
    const f = fixture();
    try {
      await f.mgr.stopRecording(f.arn);
      // Storage is still refusing every write when the retries run.
      f.mgr._backendFor = () => ({ async putFile() { throw new Error('storage 503 SlowDown'); } });
      f.uploadRetry.start(f.appUploadFn);
      for (let i = 0; i < 2; i++) { f.makeQueueDue(); await f.uploadRetry._drain(); }

      assert.strictEqual((f.redis.lists.get(f.queueKey) || []).length, 0, 'entry dropped after maxAttempts');
      const [rec] = await f.mgr.listRecordings(f.arn);
      assert.strictEqual(rec.uploadStatus, 'failed');
      assert.deepStrictEqual(rec.pendingUploads, []);
      assert.strictEqual(rec.failedUploads.length, 1);
      assert.ok(fs.existsSync(f.mediaFile), 'the local media is kept');
      assert.strictEqual(completed(f.webhooks).length, 0,
        'nothing reached storage, so no recording.completed');
    } finally { f.cleanup(); }
  });

  it('without a retry queue the record is persisted as failed with the media kept', async () => {
    const f = fixture({ withRetry: false });
    try {
      const record = await f.mgr.stopRecording(f.arn);
      assert.ok(record, 'not pruned');
      assert.strictEqual(record.uploadStatus, 'failed');
      assert.strictEqual(record.failedUploads.length, 1);
      assert.deepStrictEqual(record.pendingUploads, []);
      assert.ok(fs.existsSync(f.mediaFile));
      assert.strictEqual(completed(f.webhooks).length, 0);
    } finally { f.cleanup(); }
  });

  it('a retry that lands while the recording is still capturing goes into the live session', async () => {
    const f = fixture();
    try {
      const session = f.mgr.activeRecordings.get(f.arn);
      await assert.rejects(f.mgr._uploadSegment(f.arn, session, 'recording_00000.mp4'));
      assert.strictEqual(session.failedUploads.get('recording_00000.mp4').queued, true);

      f.uploadRetry.start(f.appUploadFn);
      f.makeQueueDue();
      await f.uploadRetry._drain();
      assert.strictEqual(session.segments.length, 1, 'segment handed to the live session');
      assert.strictEqual(session.failedUploads.size, 0);

      const record = await f.mgr.stopRecording(f.arn);
      assert.strictEqual(record.segments.length, 1);
      assert.strictEqual(record.uploadStatus, undefined, 'nothing left unstored at finalize');
      assert.strictEqual(completed(f.webhooks).length, 1);
    } finally { f.cleanup(); }
  });

  it('a retry that succeeds before the record is persisted is re-queued, not lost', async () => {
    const f = fixture();
    try {
      const session = f.mgr.activeRecordings.get(f.arn);
      await assert.rejects(f.mgr._uploadSegment(f.arn, session, 'recording_00000.mp4'));
      // Finalize has begun (session left activeRecordings) but has not
      // persisted the record yet.
      session._stopping = true;
      f.mgr.activeRecordings.delete(f.arn);

      f.uploadRetry.start(f.appUploadFn);
      f.makeQueueDue();
      await f.uploadRetry._drain();
      const queued = (f.redis.lists.get(f.queueKey) || []).map((r) => JSON.parse(r));
      assert.strictEqual(queued.length, 1, 'entry re-queued because there was no record to patch');
      assert.strictEqual(queued[0].attempts, 1);
    } finally { f.cleanup(); }
  });

  it('a recording that uploaded normally carries no upload-state fields', async () => {
    const f = fixture();
    try {
      f.mgr.activeRecordings.get(f.arn).backend = {
        async putFile(key) { return { url: `file:///stored/${key}`, size: 4096 }; },
      };
      const record = await f.mgr.stopRecording(f.arn);
      assert.strictEqual(record.segments.length, 1);
      assert.strictEqual(record.uploadStatus, undefined);
      assert.strictEqual(record.pendingUploads, undefined);
      assert.strictEqual(completed(f.webhooks).length, 1);
    } finally { f.cleanup(); }
  });
});
