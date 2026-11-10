'use strict';

/**
 * DVR for recordings whose media is in object storage
 * (src/api/channels/dvr.js).
 *
 * The defects:
 *   - while a stored (S3) recording's files were still on the pod, the
 *     playlist listed the recording twice: once by its stored segments and
 *     once by the in-flight walk of the recording directory. Releasing the
 *     local files after upload then shifted the segment indexes between the
 *     playlist fetch and the segment fetch;
 *   - a stored segment was answered with a redirect to the URL on the record
 *     — `s3://bucket/key`, which no player can fetch.
 *
 * Pinned here: one listing per stored recording whether or not its local
 * files are still present (same indexes before and after release); a stored
 * segment redirects to a presigned URL, 503 while its upload is pending, 404
 * for an s3:// URL that cannot be presigned; local recordings and in-flight
 * files are still served from disk.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { synthesizeDvr, sendDvrSegment } = require('../../../src/api/channels/dvr');

const ARN = 'arn:aws:ivs:us-east-1:123:channel/dvr-stored';
const SAFE = ARN.replace(/[^a-zA-Z0-9._-]/g, '_');
const REC_ID = '2026-11-09T10-00-00-000Z-0a1b2c3d';

function channelStore(records) {
  return {
    redis: {
      connected: true,
      client: { async lRange() { return records.map((r) => JSON.stringify(r)); } },
    },
  };
}

function storedRecording(root, { files = true, startedAt, endedAt, pending = false } = {}) {
  const dir = path.join(root, SAFE, REC_ID);
  fs.mkdirSync(dir, { recursive: true });
  const segments = [];
  for (let i = 0; i < 2; i++) {
    const name = `recording_0000${i}.mp4`;
    if (files) fs.writeFileSync(path.join(dir, name), Buffer.alloc(1000, i));
    const key = `${SAFE}/${REC_ID}/${name}`;
    segments.push({ key, url: `s3://rec-bucket/${key}`, size: 1000, file: name });
  }
  return {
    recordingId: REC_ID, arn: ARN, path: dir, destination: 's3',
    _storage: { destination: 's3', s3: { bucket: 'rec-bucket', region: 'us-east-1' } },
    startedAt, endedAt, segments,
    ...(pending ? { uploadStatus: 'pending', pendingUploads: [segments[1].key] } : {}),
  };
}

function fakeRes() {
  const res = { statusCode: 200, headers: {}, body: null, location: null };
  res.setHeader = (k, v) => { res.headers[k.toLowerCase()] = v; };
  res.redirect = (code, loc) => { res.statusCode = code; res.location = loc; return res; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.type = () => res;
  res.send = (b) => { res.body = b; return res; };
  return res;
}

const window = () => {
  const end = new Date();
  const start = new Date(end.getTime() - 20_000);
  return { startedAt: start.toISOString(), endedAt: end.toISOString(), fromIso: new Date(start.getTime() - 1000).toISOString(), toIso: end.toISOString() };
};

describe('DVR playlist — stored recordings are listed once', () => {
  it('ignores the local copies of a stored recording, so indexes do not move when they are released', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dvr-stored-'));
    try {
      const w = window();
      const rec = storedRecording(root, w);
      const store = channelStore([rec]);
      const before = await synthesizeDvr({ arn: ARN, fromIso: w.fromIso, toIso: w.toIso, channelStore: store, recordingDir: root });
      assert.deepStrictEqual(before.segments.map((s) => s.filename), ['recording_00000.mp4', 'recording_00001.mp4'],
        'each stored segment once, no local duplicates');
      assert.ok(before.segments.every((s) => !s.path));
      assert.strictEqual((before.body.match(/^segments\//gm) || []).length, 2);
      assert.match(before.body, /^segments\/1\?from=.+&to=.+$/m);

      for (const f of fs.readdirSync(rec.path)) fs.unlinkSync(path.join(rec.path, f)); // local release
      const after = await synthesizeDvr({ arn: ARN, fromIso: w.fromIso, toIso: w.toIso, channelStore: store, recordingDir: root });
      assert.deepStrictEqual(after.segments, before.segments);
      assert.strictEqual(after.body, before.body);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('keeps local files of a stored recording that has nothing in storage yet', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dvr-unstored-'));
    try {
      const w = window();
      const rec = { ...storedRecording(root, w), segments: [], uploadStatus: 'pending' };
      const r = await synthesizeDvr({ arn: ARN, fromIso: w.fromIso, toIso: w.toIso, channelStore: channelStore([rec]), recordingDir: root });
      assert.strictEqual(r.segments.length, 2);
      assert.ok(r.segments.every((s) => s.path && s.path.startsWith(rec.path)), 'served from this pod');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('DVR segment — stored segments', () => {
  function manager(records) {
    return { async listRecordings() { return records; } };
  }
  const presigner = () => {
    const calls = [];
    const factory = () => ({
      async presignGet(key, opts) { calls.push({ key, opts }); return `https://rec-bucket.s3.amazonaws.com/${key}?X-Amz-Signature=abc`; },
    });
    factory.calls = calls;
    return factory;
  };

  it('redirects to a presigned URL, never to the s3:// URL on the record', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dvr-seg-'));
    try {
      const w = window();
      const rec = storedRecording(root, { ...w, files: false });
      const { segments } = await synthesizeDvr({ arn: ARN, fromIso: w.fromIso, toIso: w.toIso, channelStore: channelStore([rec]), recordingDir: root });
      const factory = presigner();
      const res = fakeRes();
      await sendDvrSegment({}, res, { arn: ARN, seg: segments[1], recordingManager: manager([rec]), backendFactory: factory });
      assert.strictEqual(res.statusCode, 302);
      assert.match(res.location, /^https:\/\/rec-bucket\.s3\.amazonaws\.com\/.+recording_00001\.mp4\?X-Amz-Signature=/);
      assert.strictEqual(factory.calls[0].key, rec.segments[1].key);
      assert.strictEqual(factory.calls[0].opts.responseContentType, 'video/mp4');
      assert.strictEqual(res.headers['cache-control'], 'private, no-store');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('answers 503 with Retry-After while the segment upload is pending', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dvr-pending-'));
    try {
      const w = window();
      const rec = storedRecording(root, { ...w, files: false, pending: true });
      const seg = { url: rec.segments[1].url, recordingId: REC_ID, filename: 'recording_00001.mp4', durationSec: 10 };
      const res = fakeRes();
      await sendDvrSegment({}, res, { arn: ARN, seg, recordingManager: manager([rec]), backendFactory: presigner() });
      assert.strictEqual(res.statusCode, 503);
      assert.strictEqual(res.headers['retry-after'], '30');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it('404s an s3:// URL it cannot presign, and still redirects an older record\'s http URL', async () => {
    const legacy = { recordingId: REC_ID, arn: ARN, destination: 's3', segments: [] }; // no _storage
    const res1 = fakeRes();
    await sendDvrSegment({}, res1, {
      arn: ARN, seg: { url: 's3://rec-bucket/x/recording_00000.mp4', recordingId: REC_ID, filename: 'recording_00000.mp4' },
      recordingManager: manager([legacy]), backendFactory: presigner(),
    });
    assert.strictEqual(res1.statusCode, 404);
    const res2 = fakeRes();
    await sendDvrSegment({}, res2, {
      arn: ARN, seg: { url: 'http://minio:9000/rec-bucket/x/recording_00000.mp4' },
      recordingManager: manager([legacy]), backendFactory: presigner(),
    });
    assert.strictEqual(res2.statusCode, 302);
    assert.strictEqual(res2.location, 'http://minio:9000/rec-bucket/x/recording_00000.mp4');
  });

  it('serves a local segment from disk', async () => {
    const served = [];
    const res = fakeRes();
    await sendDvrSegment({}, res, {
      arn: ARN, seg: { path: '/rec/x/recording_00000.mp4', durationSec: 10 },
      serveFile: (_req, _res, p, ctype) => served.push([p, ctype]),
    });
    assert.deepStrictEqual(served, [['/rec/x/recording_00000.mp4', 'video/mp4']]);
  });
});
