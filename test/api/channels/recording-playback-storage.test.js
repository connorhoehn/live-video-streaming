'use strict';
/**
 * Recording playback is served from object storage when this pod has no
 * local copy.
 *
 * The segment route (MP4s, transcript.json) and the recording thumbnail used
 * to read only the pod's local recording directory, so on any pod but the
 * one that recorded — and on that pod after a restart — an S3 recording
 * answered 404. Now, when the local file is absent and the persisted record
 * (Redis, readable from any pod) places the file in S3, the route redirects
 * to a presigned GET URL for the key on the record. The local file still
 * wins when present. Auth runs first; the key comes from the record only.
 *
 * Run: node --test test/api/channels/recording-playback-storage.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const ADMIN = 'recording-playback-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
process.env.AWS_ACCESS_KEY_ID = 'AKIDPLAYBACKTEST';
process.env.AWS_SECRET_ACCESS_KEY = 'playback-test-secret';
process.env.AWS_REGION = 'us-east-1';
// The pod's own credentials reach only allowlisted buckets (SEC-10).
process.env.RECORDING_BUCKET_ALLOWLIST = 'lvs-rec';
delete process.env.RECORDING_PRESIGN_EXPIRES_SECONDS;

const { generatePlaybackToken } = require('../../../src/auth/playbackAuth');
const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/play-a';
const OTHER = 'arn:aws:ivs:us-east-1:000000000000:channel/play-b';
const safe = (arn) => arn.replace(/[^a-zA-Z0-9._-]/g, '_');
const enc = encodeURIComponent;
const STREAM_KEY = 'sk_us-east-1_playA';

const S3_REC = '2026-11-09T10-00-00-000Z-0a1b2c3d';      // per-peer, in S3, no local copy
const SINGLE_REC = '2026-11-09T11-00-00-000Z-11111111';  // single-file, in S3, no local copy
const LOCAL_REC = '2026-11-09T12-00-00-000Z-22222222';   // in S3 AND on this pod's disk
const PENDING_REC = '2026-11-09T13-00-00-000Z-33333333'; // composed upload still queued
const LOCALDEST_REC = '2026-11-09T14-00-00-000Z-44444444'; // local destination, other pod
const FOREIGN_REC = '2026-11-09T15-00-00-000Z-55555555'; // record whose keys point elsewhere

const s3 = { bucket: 'lvs-rec', region: 'us-east-1', endpoint: null, prefix: null };
const dirKey = (id) => `${safe(ARN)}/${id}`;
const records = [
  {
    recordingId: S3_REC, arn: ARN, destination: 's3', _storage: { destination: 's3', s3 },
    startedAt: '2026-11-09T10:00:00.000Z', endedAt: '2026-11-09T10:05:00.000Z',
    segments: [],
    tracks: [{ legId: 'leg-001', key: `${dirKey(S3_REC)}/peer_leg-001.mp4`, url: `s3://lvs-rec/${dirKey(S3_REC)}/peer_leg-001.mp4` }],
    composedSegment: { key: `${dirKey(S3_REC)}/composed.mp4`, url: `s3://lvs-rec/${dirKey(S3_REC)}/composed.mp4` },
    thumbnailKey: `${dirKey(S3_REC)}/thumbnail.jpg`, thumbnailUrl: `s3://lvs-rec/${dirKey(S3_REC)}/thumbnail.jpg`,
  },
  {
    recordingId: SINGLE_REC, arn: ARN, destination: 's3', _storage: { destination: 's3', s3 },
    segments: [{ key: `${dirKey(SINGLE_REC)}/recording_00000.mp4`, url: `s3://lvs-rec/${dirKey(SINGLE_REC)}/recording_00000.mp4` }],
  },
  {
    recordingId: LOCAL_REC, arn: ARN, destination: 's3', _storage: { destination: 's3', s3 },
    startedAt: '2026-11-09T12:00:00.000Z', endedAt: '2026-11-09T12:05:00.000Z',
    tracks: [{ legId: 'leg-001', key: `${dirKey(LOCAL_REC)}/peer_leg-001.mp4`, url: `s3://lvs-rec/${dirKey(LOCAL_REC)}/peer_leg-001.mp4` }],
    composedSegment: { key: `${dirKey(LOCAL_REC)}/composed.mp4`, url: `s3://lvs-rec/${dirKey(LOCAL_REC)}/composed.mp4` },
  },
  {
    recordingId: PENDING_REC, arn: ARN, destination: 's3', _storage: { destination: 's3', s3 },
    composedSegment: { key: `${dirKey(PENDING_REC)}/composed.mp4`, url: 'file:///data/x/composed.mp4', uploadStatus: 'pending' },
    tracks: [{ legId: 'leg-001', key: `${dirKey(PENDING_REC)}/peer_leg-001.mp4`, url: null, uploadStatus: 'failed' }],
    uploadStatus: 'pending',
    pendingUploads: [`${dirKey(PENDING_REC)}/composed.mp4`],
    failedUploads: [`${dirKey(PENDING_REC)}/peer_leg-001.mp4`],
  },
  {
    recordingId: LOCALDEST_REC, arn: ARN, destination: 'local', _storage: { destination: 'local', outputDir: '/data' },
    composedSegment: { key: `${dirKey(LOCALDEST_REC)}/composed.mp4`, url: 'file:///data/x/composed.mp4' },
  },
  {
    recordingId: FOREIGN_REC, arn: ARN, destination: 's3', _storage: { destination: 's3', s3 },
    composedSegment: { key: `${safe(OTHER)}/${S3_REC}/composed.mp4`, url: 's3://lvs-rec/elsewhere/composed.mp4' },
  },
];

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'lvs-rec-playback-'));
const dir = path.join(scratch, 'recordings');
const localDir = path.join(dir, safe(ARN), LOCAL_REC);
fs.mkdirSync(localDir, { recursive: true });
fs.writeFileSync(path.join(localDir, 'composed.mp4'), Buffer.alloc(100, 7));
fs.writeFileSync(path.join(localDir, 'peer_leg-001.mp4'), Buffer.alloc(100, 8));
const composeCalls = [];

const listCalls = [];
let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => (arn === ARN ? { arn: ARN } : null),
      resolveByKey: async (k) => (k === STREAM_KEY ? { arn: ARN } : null),
      redis: { connected: true },
    },
    recordingManager: {
      outputDir: dir,
      isRunning: () => false,
      activeRecordings: new Map([[ARN, { recordingId: S3_REC, startedAt: new Date(0), _reconnectHoldSince: Date.now() }]]),
      enqueueComposeJob: async (args) => { composeCalls.push(args); return { composeJobId: 'job-1', status: 'queued' }; },
      listRecordings: async (arn) => { listCalls.push(arn); return arn === ARN ? records : []; },
    },
    streamEventsHub: { subscribeAll: () => () => {} },
    roomManager: { getRoom: () => null },
    transportManager: {},
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(scratch, { recursive: true, force: true });
});

async function get(p, { token, headers = {} } = {}) {
  const res = await fetch(base + p, {
    redirect: 'manual',
    headers: { ...headers, ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  const body = Buffer.from(await res.arrayBuffer());
  return { status: res.status, headers: res.headers, body };
}

const seg = (id, file) => `/api/channels/${enc(ARN)}/recordings/${id}/segments/${file}`;
const thumb = (id) => `/api/channels/${enc(ARN)}/recordings/${id}/thumbnail.jpg`;

function assertPresigned(location, key, contentType) {
  const u = new URL(location);
  assert.equal(u.hostname, 'lvs-rec.s3.us-east-1.amazonaws.com');
  assert.equal(u.pathname, `/${key}`);
  assert.equal(u.searchParams.get('X-Amz-Expires'), '300');
  assert.equal(u.searchParams.get('response-content-type'), contentType);
  assert.match(u.searchParams.get('X-Amz-Signature'), /^[0-9a-f]{64}$/);
}

describe('a recording stored in S3 and absent from this pod', () => {
  it('a bucket outside RECORDING_BUCKET_ALLOWLIST is refused with 403, not presigned with the pod\'s credentials (SEC-10)', async () => {
    process.env.RECORDING_BUCKET_ALLOWLIST = 'some-other-bucket';
    try {
      const out = await get(seg(SINGLE_REC, 'recording_00000.mp4'), { token: ADMIN });
      assert.equal(out.status, 403);
      assert.equal(out.headers.get('location'), null);
    } finally {
      process.env.RECORDING_BUCKET_ALLOWLIST = 'lvs-rec';
    }
  });

  it('composed.mp4 redirects to a presigned URL for the record\'s key, never cached', async () => {
    const out = await get(seg(S3_REC, 'composed.mp4'), { token: ADMIN });
    assert.equal(out.status, 302);
    assertPresigned(out.headers.get('location'), `${dirKey(S3_REC)}/composed.mp4`, 'video/mp4');
    assert.equal(out.headers.get('cache-control'), 'private, no-store');
  });

  it('a per-peer leg, a single-file segment, the thumbnail and the transcript redirect too', async () => {
    let out = await get(seg(S3_REC, 'peer_leg-001.mp4'), { token: ADMIN });
    assert.equal(out.status, 302);
    assertPresigned(out.headers.get('location'), `${dirKey(S3_REC)}/peer_leg-001.mp4`, 'video/mp4');

    out = await get(seg(SINGLE_REC, 'recording_00000.mp4'), { token: ADMIN });
    assert.equal(out.status, 302);
    assertPresigned(out.headers.get('location'), `${dirKey(SINGLE_REC)}/recording_00000.mp4`, 'video/mp4');

    out = await get(thumb(S3_REC), { token: ADMIN });
    assert.equal(out.status, 302);
    assertPresigned(out.headers.get('location'), `${dirKey(S3_REC)}/thumbnail.jpg`, 'image/jpeg');

    out = await get(seg(S3_REC, 'transcript.json'), { token: ADMIN });
    assert.equal(out.status, 302);
    assertPresigned(out.headers.get('location'), `${dirKey(S3_REC)}/transcript.json`, 'application/json');
  });

  it('a playback token in ?token= is enough (a <video src> follows the redirect with its Range header)', async () => {
    const tok = generatePlaybackToken(ARN);
    const out = await get(`${seg(S3_REC, 'composed.mp4')}?token=${enc(tok)}`, { headers: { range: 'bytes=0-99' } });
    assert.equal(out.status, 302);
  });

  it('a file the record does not have is 404, not a guessed key', async () => {
    const out = await get(seg(S3_REC, 'peer_leg-002.mp4'), { token: ADMIN });
    assert.equal(out.status, 404);
    assert.equal(out.headers.get('location'), null);
  });

  it('a record whose key lies outside the named recording is never redirected to', async () => {
    const out = await get(seg(FOREIGN_REC, 'composed.mp4'), { token: ADMIN });
    assert.equal(out.status, 404);
    assert.equal(out.headers.get('location'), null);
  });

  it('a queued upload answers 503 with Retry-After; a failed one 404', async () => {
    let out = await get(seg(PENDING_REC, 'composed.mp4'), { token: ADMIN });
    assert.equal(out.status, 503);
    assert.equal(out.headers.get('retry-after'), '30');
    out = await get(seg(PENDING_REC, 'peer_leg-001.mp4'), { token: ADMIN });
    assert.equal(out.status, 404);
  });

  it('a local-destination recording recorded elsewhere stays 404 (there is no other copy)', async () => {
    const out = await get(seg(LOCALDEST_REC, 'composed.mp4'), { token: ADMIN });
    assert.equal(out.status, 404);
  });
});

describe('the local copy, when present, is served as before', () => {
  it('serves the bytes with Range support and no redirect', async () => {
    const out = await get(seg(LOCAL_REC, 'composed.mp4'), { token: ADMIN, headers: { range: 'bytes=0-9' } });
    assert.equal(out.status, 206);
    assert.equal(out.body.length, 10);
    assert.equal(out.headers.get('location'), null);
  });
});

describe('authorization runs before any storage lookup', () => {
  it('no credential: 401, and the record is never read', async () => {
    listCalls.length = 0;
    assert.equal((await get(seg(S3_REC, 'composed.mp4'))).status, 401);
    assert.equal((await get(thumb(S3_REC))).status, 401);
    assert.deepEqual(listCalls, []);
  });

  it('a playback token for another channel: 403, no redirect', async () => {
    listCalls.length = 0;
    const tok = generatePlaybackToken(OTHER);
    const out = await get(`${seg(S3_REC, 'composed.mp4')}?token=${enc(tok)}`);
    assert.equal(out.status, 403);
    assert.equal(out.headers.get('location'), null);
    assert.deepEqual(listCalls, []);
  });
});

describe('presign expiry', () => {
  it('RECORDING_PRESIGN_EXPIRES_SECONDS sets the URL lifetime', async () => {
    process.env.RECORDING_PRESIGN_EXPIRES_SECONDS = '45';
    try {
      const out = await get(seg(S3_REC, 'composed.mp4'), { token: STREAM_KEY });
      assert.equal(out.status, 302);
      assert.equal(new URL(out.headers.get('location')).searchParams.get('X-Amz-Expires'), '45');
    } finally {
      delete process.env.RECORDING_PRESIGN_EXPIRES_SECONDS;
    }
  });
});

describe('on-demand compose needs the source legs on this pod', () => {
  const compose = (id) => fetch(`${base}/api/channels/${enc(ARN)}/recordings/${id}/compose`, {
    method: 'POST',
    headers: { authorization: `Bearer ${STREAM_KEY}`, 'content-type': 'application/json' },
    body: '{}',
  });

  it('refuses with 409 SOURCE_LEGS_NOT_LOCAL instead of composing without the missing legs', async () => {
    composeCalls.length = 0;
    const res = await compose(S3_REC);
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.code, 'SOURCE_LEGS_NOT_LOCAL');
    assert.deepEqual(body.missing, ['peer_leg-001.mp4']);
    assert.equal(composeCalls.length, 0);
  });

  it('still enqueues when every leg is on disk', async () => {
    composeCalls.length = 0;
    const res = await compose(LOCAL_REC);
    assert.equal(res.status, 202);
    assert.equal(composeCalls.length, 1);
  });
});

describe('live recording state during the reconnect window', () => {
  it('a recording held open for a returning publisher is reported, flagged awaitingReconnect', async () => {
    const res = await fetch(`${base}/api/channels/${enc(ARN)}/recording`, { headers: { authorization: `Bearer ${ADMIN}` } });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      isRecording: true, recordingId: S3_REC, startedAt: new Date(0).toISOString(), awaitingReconnect: true,
    });
  });
});
