'use strict';

/**
 * Every upload a recording makes goes through the same durable retry path:
 * segments (covered in recording-upload-pending.test.js), per-peer legs, the
 * composed output and the thumbnail.
 *
 * The defect: only segments were retried. A failed leg upload was persisted
 * with a `file://` URL on the pod's disk and a `key` naming an object that
 * did not exist, and that URL was handed to the transcription queue; a
 * failed composed or thumbnail upload was simply dropped.
 *
 * The contract pinned here:
 *   - a failed leg is queued for retry and persisted with url: null,
 *     uploadStatus 'pending' and its storage key; the record's uploadStatus
 *     / pendingUploads cover it;
 *   - recording.completed and the transcription enqueue are held until the
 *     leg is in storage, then sent once with the stored URL;
 *   - a leg that cannot be queued is 'failed': the webhook goes out with the
 *     legs that are stored and transcription gets only those;
 *   - a failed thumbnail is retried and patched in (thumbnailKey + URL) but
 *     does not hold recording.completed;
 *   - a failed composed upload is retried and patches composedSegment.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');

const RecordingManager = require('../src/recording/RecordingManager');
const RecordingUploadRetry = require('../src/recording/recording-upload-retry');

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

const QUEUE_KEY = 'recording-upload-retry:pod-test';
const S3_CFG = {
  enabled: true, destination: 's3', composePerPeer: false, transcribe: true,
  s3: { bucket: 'rec-bucket', region: 'us-east-1' },
};

// Storage that refuses keys matching `failing` and stores everything else.
function storage({ failing = null } = {}) {
  const puts = [];
  return {
    puts,
    async putFile(key, localPath) {
      if (failing && failing.test(key)) throw new Error('storage 503 SlowDown');
      puts.push(key);
      return { url: `https://rec-bucket.s3.amazonaws.com/${key}`, size: fs.statSync(localPath).size };
    },
  };
}

function exitedProc() {
  const p = new EventEmitter();
  p.killed = true;
  p.exitCode = 0;
  p.kill = () => {};
  return p;
}

function fixture({ withRetry = true, config = S3_CFG } = {}) {
  const redis = fakeRedis();
  const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-upload-all-media-'));
  const arn = 'arn:local:ivs:channel/upload-all-media';
  const webhooks = [];
  const transcriptions = [];
  const uploadRetry = withRetry
    ? new RecordingUploadRetry({ redisMesh: redis, nodeId: 'pod-test', maxAttempts: 2 })
    : null;
  const mgr = new RecordingManager({
    router: { rtpCapabilities: { codecs: [] } },
    transportManager: { transports: new Map(), getProducer: () => null, getTransportForProducer: () => null },
    channelStore: { redis, async get() { return { recordingConfiguration: config }; } },
    roomManager: { getRoom: () => null },
    meshPipeManager: { pipedProducers: new Map() },
    webhookDispatcher: { async emit(a, type, payload) { webhooks.push({ type, payload }); } },
    streamEventsHub: { emit() {} },
    transcriptionEnqueuer: { async enqueue(job) { transcriptions.push(job); return { ok: true, entryId: 'e1' }; } },
    uploadRetry,
    outputDir,
  });
  const makeQueueDue = () => {
    const q = redis.lists.get(QUEUE_KEY) || [];
    for (let i = 0; i < q.length; i++) q[i] = JSON.stringify({ ...JSON.parse(q[i]), nextAttemptAt: 0 });
  };
  const drain = async () => {
    if (!uploadRetry._timer) uploadRetry.start(async () => { throw new Error('generic drain must not be used'); });
    makeQueueDue();
    await uploadRetry._drain();
  };
  const queued = () => (redis.lists.get(QUEUE_KEY) || []).map((r) => JSON.parse(r));
  const cleanup = () => {
    if (uploadRetry) uploadRetry.stop();
    try { fs.rmSync(outputDir, { recursive: true, force: true }); } catch (_) {}
  };
  return { mgr, arn, redis, outputDir, webhooks, transcriptions, drain, queued, cleanup };
}

// A finished multi-leg session: two per-peer legs on disk, ffmpeg exited.
function addLegSession(f, { backend, recordingId = 'rec-legs' }) {
  const segDir = f.mgr.recordingDir(f.arn, recordingId);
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
  f.mgr.activeRecordings.set(f.arn, {
    recordingId, segDir, sdpPath: path.join(segDir, 'input.sdp'),
    startedAt: new Date(startedAt), config: S3_CFG,
    backend, segments: [], uploadInFlight: new Map(), consumers: [], transports: [],
    legSessions: legs, participantEvents: [], _stopping: false,
  });
  return { segDir, recordingId, legs };
}

const completed = (webhooks) => webhooks.filter((w) => w.type === 'recording.completed');

describe('recording — failed leg uploads are retried', () => {
  it('queues the leg, holds recording.completed and transcription, then releases both with the stored URL', async () => {
    const f = fixture();
    try {
      const { recordingId, legs } = addLegSession(f, { backend: storage({ failing: /peer_leg-002\.mp4$/ }) });
      const record = await f.mgr.stopRecording(f.arn);

      const legKey = `${path.basename(f.mgr.channelDir(f.arn))}/${recordingId}/peer_leg-002.mp4`;
      const failedTrack = record.tracks.find((t) => t.legId === 'leg-002');
      assert.strictEqual(failedTrack.url, null, 'no file:// URL for a leg that is not in storage');
      assert.strictEqual(failedTrack.key, legKey);
      assert.strictEqual(failedTrack.uploadStatus, 'pending');
      assert.strictEqual(failedTrack.file, legs[1].outFile, 'local copy still named for compose');
      const okTrack = record.tracks.find((t) => t.legId === 'leg-001');
      assert.ok(okTrack.url.startsWith('https://'));
      assert.strictEqual(okTrack.uploadStatus, undefined);
      assert.strictEqual(record.uploadStatus, 'pending');
      assert.deepStrictEqual(record.pendingUploads, [legKey]);

      assert.strictEqual(completed(f.webhooks).length, 0, 'recording.completed held while a leg is pending');
      assert.strictEqual(f.transcriptions.length, 0, 'transcription held until the legs are in storage');
      const q = f.queued();
      assert.strictEqual(q.length, 1);
      assert.strictEqual(q[0].kind, 'leg');
      assert.strictEqual(q[0].legId, 'leg-002');
      assert.strictEqual(q[0].s3Key, legKey);
      assert.strictEqual(q[0].storage.destination, 's3');
      assert.strictEqual(q[0].storage.s3.bucket, 'rec-bucket');

      // Storage recovers.
      const recovered = storage();
      f.mgr._backendFor = () => recovered;
      await f.drain();
      assert.deepStrictEqual(recovered.puts, [legKey]);
      assert.strictEqual(f.queued().length, 0);

      const [rec] = await f.mgr.listRecordings(f.arn);
      const patched = rec.tracks.find((t) => t.legId === 'leg-002');
      assert.strictEqual(patched.url, `https://rec-bucket.s3.amazonaws.com/${legKey}`);
      assert.strictEqual(patched.size, 8193);
      assert.strictEqual(patched.uploadStatus, undefined);
      assert.strictEqual(rec.uploadStatus, 'ok');
      assert.deepStrictEqual(rec.pendingUploads, []);

      const hooks = completed(f.webhooks);
      assert.strictEqual(hooks.length, 1, 'recording.completed sent once the leg is stored');
      assert.ok(hooks[0].payload.tracks.every((t) => t.url && t.url.startsWith('https://')));
      assert.strictEqual(f.transcriptions.length, 1, 'transcription enqueued once');
      assert.deepStrictEqual(f.transcriptions[0].tracks.map((t) => t.url).sort(),
        rec.tracks.map((t) => t.url).sort());
      assert.ok(f.transcriptions[0].tracks.every((t) => !t.url.startsWith('file://')));

      // Draining again changes nothing (no duplicate webhook/transcription).
      await f.drain();
      assert.strictEqual(completed(f.webhooks).length, 1);
      assert.strictEqual(f.transcriptions.length, 1);
    } finally { f.cleanup(); }
  });

  it('a leg whose retries give up is marked failed and the held completion goes out with the stored legs', async () => {
    const f = fixture();
    try {
      addLegSession(f, { backend: storage({ failing: /peer_leg-002\.mp4$/ }) });
      await f.mgr.stopRecording(f.arn);
      f.mgr._backendFor = () => storage({ failing: /peer_leg-002\.mp4$/ });
      await f.drain();
      await f.drain();
      assert.strictEqual(f.queued().length, 0, 'dropped after maxAttempts');

      const [rec] = await f.mgr.listRecordings(f.arn);
      assert.strictEqual(rec.uploadStatus, 'failed');
      assert.strictEqual(rec.failedUploads.length, 1);
      const t = rec.tracks.find((x) => x.legId === 'leg-002');
      assert.strictEqual(t.uploadStatus, 'failed');
      assert.strictEqual(t.url, null);
      assert.strictEqual(completed(f.webhooks).length, 1, 'the stored leg is announced');
      assert.strictEqual(f.transcriptions.length, 1);
      assert.deepStrictEqual(f.transcriptions[0].tracks.map((x) => x.legId), ['leg-001'],
        'transcription gets only the leg that is in storage');
    } finally { f.cleanup(); }
  });

  it('without a retry queue a failed leg is persisted failed, never as a file:// URL', async () => {
    const f = fixture({ withRetry: false });
    try {
      addLegSession(f, { backend: storage({ failing: /peer_leg-002\.mp4$/ }) });
      const record = await f.mgr.stopRecording(f.arn);
      const t = record.tracks.find((x) => x.legId === 'leg-002');
      assert.strictEqual(t.url, null);
      assert.strictEqual(t.uploadStatus, 'failed');
      assert.strictEqual(record.uploadStatus, 'failed');
      assert.strictEqual(record.failedUploads.length, 1);
      assert.strictEqual(completed(f.webhooks).length, 1);
      assert.deepStrictEqual(f.transcriptions[0].tracks.map((x) => x.legId), ['leg-001']);
    } finally { f.cleanup(); }
  });
});

describe('recording — failed thumbnail upload is retried', () => {
  it('does not hold recording.completed, and the retry fills in thumbnailKey and the stored URL', async () => {
    const f = fixture();
    try {
      const recordingId = 'rec-thumb';
      const segDir = f.mgr.recordingDir(f.arn, recordingId);
      fs.mkdirSync(segDir, { recursive: true });
      fs.writeFileSync(path.join(segDir, 'recording_00000.mp4'), Buffer.alloc(4096, 7));
      // ffmpeg cannot decode the stand-in media, so it leaves this
      // pre-existing thumbnail in place and finalize uploads it.
      fs.writeFileSync(path.join(segDir, 'thumbnail.jpg'), Buffer.alloc(512, 9));
      const failingThumb = storage({ failing: /thumbnail\.jpg$/ });
      f.mgr._backendFor = () => failingThumb;
      f.mgr.activeRecordings.set(f.arn, {
        recordingId, segDir, sdpPath: path.join(segDir, 'input.sdp'),
        startedAt: new Date(Date.now() - 5000), config: S3_CFG, backend: failingThumb,
        segments: [], uploadInFlight: new Map(), consumers: [], transports: [],
        ffmpegProc: exitedProc(), _stopping: false,
      });
      const record = await f.mgr.stopRecording(f.arn);

      const thumbKey = `${f.arn.replace(/[^a-zA-Z0-9._-]/g, '_')}/${recordingId}/thumbnail.jpg`;
      assert.strictEqual(record.thumbnailKey, undefined, 'not in storage yet');
      assert.ok(record.thumbnailUrl.startsWith('/api/channels/'), 'served from the pod until stored');
      assert.strictEqual(record.uploadStatus, 'pending');
      assert.deepStrictEqual(record.pendingUploads, [thumbKey]);
      assert.strictEqual(completed(f.webhooks).length, 1, 'a pending thumbnail does not hold the webhook');
      const q = f.queued();
      assert.strictEqual(q.length, 1);
      assert.strictEqual(q[0].kind, 'thumbnail');
      assert.strictEqual(q[0].contentType, 'image/jpeg');

      const recovered = storage();
      f.mgr._backendFor = () => recovered;
      await f.drain();
      const [rec] = await f.mgr.listRecordings(f.arn);
      assert.strictEqual(rec.thumbnailKey, thumbKey);
      assert.strictEqual(rec.thumbnailUrl, `https://rec-bucket.s3.amazonaws.com/${thumbKey}`);
      assert.strictEqual(rec.uploadStatus, 'ok');
      assert.strictEqual(completed(f.webhooks).length, 1, 'not sent again');
    } finally { f.cleanup(); }
  });
});

describe('compose — failed composed upload is retried', () => {
  function mockSpawn() {
    return function (_cmd, args) {
      const proc = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.kill = () => {};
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
  }
  const okProbe = async () => ({ ok: true, hasVideo: true, hasAudio: true, durationMs: 5000, codecVideo: 'h264', codecAudio: 'aac' });

  it('marks composedSegment pending, queues it, and the retry patches the stored URL', async () => {
    const f = fixture();
    try {
      const recordingId = 'rec-composed';
      const segDir = f.mgr.recordingDir(f.arn, recordingId);
      fs.mkdirSync(segDir, { recursive: true });
      const legFile = path.join(segDir, 'peer_leg-001.mp4');
      fs.writeFileSync(legFile, Buffer.alloc(8192, 1));
      const tracks = [{ legId: 'leg-001', file: legFile, startedAtMs: 0, endedAtMs: 5000 }];
      const record = {
        recordingId, arn: f.arn, path: segDir, destination: 's3', segments: [], tracks,
        durationMs: 5000, composeStatus: 'queued',
        _storage: { destination: 's3', s3: { bucket: 'rec-bucket', region: 'us-east-1', endpoint: null, prefix: null } },
      };
      await f.mgr._persistRecord(f.arn, record);
      f.mgr._probeComposedDurationMs = async () => 5000;

      const res = await f.mgr.runComposeJob({
        arn: f.arn, recordingId, segDir,
        candidates: [{ legId: 'leg-001', file: legFile }],
        tracks, recordingDurationMs: 5000,
        backend: storage({ failing: /composed\.mp4$/ }),
        probeFn: okProbe, spawnFn: mockSpawn(),
      });
      const composedKey = `${path.basename(f.mgr.channelDir(f.arn))}/${recordingId}/composed.mp4`;
      assert.strictEqual(res.composedSegment.uploadStatus, 'pending');
      assert.ok(res.composedSegment.url.startsWith('file://'), 'local copy until stored');
      let [rec] = await f.mgr.listRecordings(f.arn);
      assert.strictEqual(rec.composeStatus, 'ok');
      assert.strictEqual(rec.uploadStatus, 'pending');
      assert.deepStrictEqual(rec.pendingUploads, [composedKey]);
      const q = f.queued();
      assert.strictEqual(q.length, 1);
      assert.strictEqual(q[0].kind, 'composed');
      assert.strictEqual(q[0].storage.destination, 's3', 'storage taken from the record');

      const recovered = storage();
      f.mgr._backendFor = () => recovered;
      await f.drain();
      [rec] = await f.mgr.listRecordings(f.arn);
      assert.strictEqual(rec.composedSegment.url, `https://rec-bucket.s3.amazonaws.com/${composedKey}`);
      assert.strictEqual(rec.composedSegment.uploadStatus, undefined);
      assert.strictEqual(rec.uploadStatus, 'ok');
      const onDisk = JSON.parse(fs.readFileSync(path.join(segDir, 'record.json'), 'utf8'));
      assert.strictEqual(onDisk.composedSegment.url, rec.composedSegment.url, 'record.json patched too');
    } finally { f.cleanup(); }
  });
});
