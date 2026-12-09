'use strict';
/**
 * Reading a recording's interval thumbnails over HTTP
 * (src/api/channels/recordingThumbnails.js):
 *
 *   GET /api/channels/:arn/recordings/:id/thumbnails            paginated listing
 *   GET .../media/thumbnails/thumb<N>.jpg, .../media/latest_thumbnail/thumb.jpg
 *
 * Which thumbnails exist comes from the record (or the live recorder on this
 * pod) only; S3 recordings get presigned URLs / 302s, local ones the media
 * route, served from this pod's disk.
 *
 * Run: node --test test/api/channels/recording-interval-thumbnails.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');

const ADMIN = 'interval-thumbs-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
process.env.AWS_ACCESS_KEY_ID = 'AKIDTHUMBTEST';
process.env.AWS_SECRET_ACCESS_KEY = 'thumb-test-secret';
process.env.AWS_REGION = 'us-east-1';
// The pod's own credentials reach only allowlisted buckets (SEC-10).
process.env.RECORDING_BUCKET_ALLOWLIST = 'lvs-rec';
delete process.env.RECORDING_PRESIGN_EXPIRES_SECONDS;

const { generatePlaybackToken } = require('../../../src/auth/playbackAuth');
const recordingThumbnailsRouter = require('../../../src/api/channels/recordingThumbnails');
const { jpegFixture } = require('../../helpers/jpeg-fixture');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/thumb-read';
const safe = (arn) => arn.replace(/[^a-zA-Z0-9._-]/g, '_');
const enc = encodeURIComponent;
const S3_REC = '2026-11-10T09-00-00-000Z-0a1b2c3d';
const LOCAL_REC = '2026-11-10T09-10-00-000Z-11111111';
const NONE_REC = '2026-11-10T09-20-00-000Z-22222222';
const FOREIGN_REC = '2026-11-10T09-30-00-000Z-33333333';
const LIVE_REC = '2026-11-10T09-40-00-000Z-44444444';
const prefixOf = (id) => `${safe(ARN)}/${id}/media`;
const s3 = { bucket: 'lvs-rec', region: 'us-east-1', endpoint: null, prefix: null };

function summary(id, extra = {}) {
  return {
    recordingMode: 'INTERVAL', targetIntervalSeconds: 10, storage: ['SEQUENTIAL', 'LATEST'], resolution: 'HD',
    heightPx: 720, keyPrefix: prefixOf(id), count: 3, latestKey: `${prefixOf(id)}/latest_thumbnail/thumb.jpg`,
    firstCapturedAt: '2026-11-10T09:00:01.000Z', lastCapturedAt: '2026-11-10T09:00:21.000Z',
    skippedCount: 0, failedCount: 0, source: 'channel', ...extra,
  };
}

const records = [
  { recordingId: S3_REC, arn: ARN, destination: 's3', _storage: { destination: 's3', s3 }, intervalThumbnails: summary(S3_REC) },
  {
    recordingId: LOCAL_REC, arn: ARN, destination: 'local', _storage: { destination: 'local', outputDir: '/x' },
    intervalThumbnails: summary(LOCAL_REC, { storage: ['SEQUENTIAL'], count: 1, latestKey: `${prefixOf(LOCAL_REC)}/thumbnails/thumb0.jpg` }),
  },
  { recordingId: NONE_REC, arn: ARN, destination: 's3', _storage: { destination: 's3', s3 } },
  {
    recordingId: FOREIGN_REC, arn: ARN, destination: 's3', _storage: { destination: 's3', s3 },
    intervalThumbnails: summary(FOREIGN_REC, { keyPrefix: prefixOf(S3_REC), latestKey: `${prefixOf(S3_REC)}/latest_thumbnail/thumb.jpg` }),
  },
];

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'interval-thumbs-read-'));
const outputDir = path.join(scratch, 'recordings');
const localThumb = path.join(outputDir, safe(ARN), LOCAL_REC, 'media', 'thumbnails', 'thumb0.jpg');
fs.mkdirSync(path.dirname(localThumb), { recursive: true });
fs.writeFileSync(localThumb, jpegFixture({ tag: 7 }));

let server;
let base;

before(async () => {
  const app = express();
  app.use('/api/channels', recordingThumbnailsRouter({
    channelStore: {
      get: async (arn) => (arn === ARN ? { arn: ARN } : null),
      resolveByKey: async () => null,
    },
    recordingManager: {
      outputDir,
      activeRecordings: new Map([[ARN, { recordingId: LIVE_REC, config: { destination: 's3', s3 } }]]),
      thumbnailRecorder: {
        liveSummary: (id) => (id === LIVE_REC ? summary(LIVE_REC, { count: 2 }) : null),
      },
      listRecordings: async (arn) => (arn === ARN ? records : []),
    },
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((r) => server.close(r));
  fs.rmSync(scratch, { recursive: true, force: true });
});

async function get(p, { token = ADMIN } = {}) {
  const res = await fetch(base + p, { redirect: 'manual', headers: token ? { authorization: `Bearer ${token}` } : {} });
  const body = Buffer.from(await res.arrayBuffer());
  let json = null;
  try { json = JSON.parse(body.toString('utf8')); } catch (_) { /* not JSON */ }
  return { status: res.status, headers: res.headers, body, json };
}

const list = (id, q = '') => `/api/channels/${enc(ARN)}/recordings/${id}/thumbnails${q}`;
const media = (id, file) => `/api/channels/${enc(ARN)}/recordings/${id}/media/${file}`;

function assertPresigned(url, key) {
  const u = new URL(url);
  assert.equal(u.hostname, 'lvs-rec.s3.us-east-1.amazonaws.com');
  assert.equal(u.pathname, `/${key}`);
  assert.equal(u.searchParams.get('response-content-type'), 'image/jpeg');
  assert.equal(u.searchParams.get('X-Amz-Expires'), '300');
}

describe('interval thumbnail listing', () => {
  it('lists an S3 recording\'s thumbnails with presigned URLs, oldest first, plus the latest', async () => {
    const out = await get(list(S3_REC));
    assert.equal(out.status, 200);
    assert.equal(out.headers.get('cache-control'), 'private, no-store');
    const b = out.json;
    assert.equal(b.inProgress, false);
    assert.equal(b.count, 3);
    assert.equal(b.targetIntervalSeconds, 10);
    assert.equal(b.resolution, 'HD');
    assert.equal(b.keyPrefix, prefixOf(S3_REC));
    assert.deepEqual(b.thumbnails.map((t) => t.index), [0, 1, 2]);
    b.thumbnails.forEach((t, i) => {
      assert.equal(t.key, `${prefixOf(S3_REC)}/thumbnails/thumb${i}.jpg`);
      assertPresigned(t.url, t.key);
    });
    assertPresigned(b.latest.url, `${prefixOf(S3_REC)}/latest_thumbnail/thumb.jpg`);
    assert.equal(b.nextToken, undefined);
  });

  it('pages with maxResults / nextToken', async () => {
    const p1 = await get(list(S3_REC, '?maxResults=2'));
    assert.deepEqual(p1.json.thumbnails.map((t) => t.index), [0, 1]);
    assert.ok(p1.json.nextToken);
    const p2 = await get(list(S3_REC, `?maxResults=2&nextToken=${enc(p1.json.nextToken)}`));
    assert.deepEqual(p2.json.thumbnails.map((t) => t.index), [2]);
    assert.equal(p2.json.nextToken, undefined);
    assert.equal((await get(list(S3_REC, '?nextToken=bogus'))).status, 400);
    assert.equal((await get(list(S3_REC, '?maxResults=0'))).status, 400);
  });

  it('a local recording lists media-route URLs', async () => {
    const out = await get(list(LOCAL_REC));
    assert.equal(out.status, 200);
    assert.deepEqual(out.json.thumbnails, [{
      index: 0, key: `${prefixOf(LOCAL_REC)}/thumbnails/thumb0.jpg`,
      url: `/api/channels/${enc(ARN)}/recordings/${LOCAL_REC}/media/thumbnails/thumb0.jpg`,
    }]);
    assert.equal(out.json.latest.url, `/api/channels/${enc(ARN)}/recordings/${LOCAL_REC}/media/thumbnails/thumb0.jpg`);
  });

  it('a recording running on this pod is listed from the recorder', async () => {
    const out = await get(list(LIVE_REC));
    assert.equal(out.status, 200);
    assert.equal(out.json.inProgress, true);
    assert.equal(out.json.count, 2);
    assertPresigned(out.json.thumbnails[1].url, `${prefixOf(LIVE_REC)}/thumbnails/thumb1.jpg`);
  });

  it('404 without interval thumbnails, for an unknown recording, or a record naming another recording\'s keys', async () => {
    assert.equal((await get(list(NONE_REC))).status, 404);
    assert.equal((await get(list('2026-11-10T08-00-00-000Z-ffffffff'))).status, 404);
    assert.equal((await get(list(FOREIGN_REC))).status, 404);
  });

  it('400 for a malformed recording id; 401 without a credential', async () => {
    assert.equal((await get(list('not-a-recording-id'))).status, 400);
    assert.equal((await get(list(S3_REC), { token: null })).status, 401);
  });
});

describe('interval thumbnail media', () => {
  it('S3: 302 to a presigned URL for a stored thumbnail, 404 past the count', async () => {
    let out = await get(media(S3_REC, 'thumbnails/thumb2.jpg'));
    assert.equal(out.status, 302);
    assertPresigned(out.headers.get('location'), `${prefixOf(S3_REC)}/thumbnails/thumb2.jpg`);
    out = await get(media(S3_REC, 'latest_thumbnail/thumb.jpg'));
    assert.equal(out.status, 302);
    assertPresigned(out.headers.get('location'), `${prefixOf(S3_REC)}/latest_thumbnail/thumb.jpg`);
    assert.equal((await get(media(S3_REC, 'thumbnails/thumb3.jpg'))).status, 404);
    assert.equal((await get(media(S3_REC, 'thumbnails/thumb01.jpg'))).status, 400);
  });

  it('local: served from this pod\'s disk; LATEST not configured is 404', async () => {
    const out = await get(media(LOCAL_REC, 'thumbnails/thumb0.jpg'));
    assert.equal(out.status, 200);
    assert.equal(out.headers.get('content-type'), 'image/jpeg');
    assert.deepEqual(out.body, jpegFixture({ tag: 7 }));
    assert.equal((await get(media(LOCAL_REC, 'latest_thumbnail/thumb.jpg'))).status, 404);
  });

  it('takes a playback token in ?token= (an <img src>)', async () => {
    const tok = generatePlaybackToken(ARN);
    const out = await get(`${media(S3_REC, 'thumbnails/thumb0.jpg')}?token=${enc(tok)}`, { token: null });
    assert.equal(out.status, 302);
  });

  it('a record naming another recording\'s keys is never redirected to', async () => {
    const out = await get(media(FOREIGN_REC, 'thumbnails/thumb0.jpg'));
    assert.equal(out.status, 404);
    assert.equal(out.headers.get('location'), null);
  });
});
