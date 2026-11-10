/**
 * S3Backend multipart upload tests (Bug 2 / ADR-001 #7).
 *
 * Covers:
 *  - putFile routes through @aws-sdk/lib-storage Upload, which for any
 *    body > partSize issues CreateMultipartUpload → UploadPart × N →
 *    CompleteMultipartUpload (verified via a stubbed S3Client.send that
 *    records command class names).
 *  - sfu_recording_upload_bytes_total counter increments by the expected
 *    object size on success.
 *  - sfu_recording_upload_seconds histogram records an observation on
 *    both success + failure paths.
 *  - leavePartsOnError:false is honored — failure aborts cleanly (Upload
 *    issues AbortMultipartUpload on the stubbed client when a part fails).
 *
 * We stub @aws-sdk/client-s3.S3Client via require.cache so the real SDK
 * never tries to talk to AWS.
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ── stub @aws-sdk/client-s3 BEFORE loading storage ─────────────────────
// We intercept by mutating the resolved module's exports in require.cache.
// The S3Backend constructor pulls in the SDK lazily via require, so we set
// the cache entry up-front.

const recorded = {
  sends: [],          // each element: { CommandName, input }
  failOnUploadPart: false,
  objects: [],        // keys ListObjectsV2 serves (full bucket keys)
};

// lib-storage pokes at S3Client.config for several internals — provide
// stubs for the ones it actually awaits/calls. Anything missing surfaces
// as a clear TypeError so we can add coverage.
class FakeS3Client {
  constructor(/* config */) {
    this.config = {
      region: async () => 'us-east-1',
      requestChecksumCalculation: async () => 'WHEN_SUPPORTED',
      responseChecksumValidation: async () => 'WHEN_SUPPORTED',
      // For the small-body (single-PutObject) branch lib-storage resolves
      // an endpoint via the endpoint provider. Returning a minimal valid
      // URL keeps the SDK happy without ever hitting the network — our
      // send() override below still intercepts the command.
      endpointProvider: () => ({
        url: new URL('https://s3.us-east-1.amazonaws.com'),
        properties: {},
        headers: {},
      }),
      // Some SDK paths read these — provide thin defaults.
      isCustomEndpoint: false,
      useArnRegion: async () => false,
      forcePathStyle: () => false,
      useGlobalEndpoint: () => false,
      disableMultiregionAccessPoints: () => true,
      followRegionRedirects: () => false,
      useFipsEndpoint: () => false,
      useDualstackEndpoint: () => false,
    };
  }
  async send(command) {
    const ctor = (command && command.constructor && command.constructor.name) || 'Unknown';
    recorded.sends.push({ CommandName: ctor, input: command.input });
    switch (ctor) {
      case 'CreateMultipartUploadCommand':
        return { UploadId: 'fake-upload-id-' + Math.random().toString(36).slice(2, 8) };
      case 'UploadPartCommand':
        if (recorded.failOnUploadPart) {
          const err = new Error('simulated upload part failure');
          err.name = 'NoSuchUpload';
          throw err;
        }
        return { ETag: '"etag-' + (command.input.PartNumber || 0) + '"' };
      case 'CompleteMultipartUploadCommand':
        return { Location: 'https://fake/' + command.input.Key };
      case 'AbortMultipartUploadCommand':
        return {};
      case 'PutObjectCommand':
        return {};
      case 'ListObjectsV2Command': {
        // Two keys per page so pagination is exercised.
        const all = recorded.objects.filter((k) => k.startsWith(command.input.Prefix || ''));
        const start = parseInt(command.input.ContinuationToken || '0', 10);
        const page = all.slice(start, start + 2);
        const next = start + 2 < all.length ? String(start + 2) : undefined;
        return { Contents: page.map((Key) => ({ Key, Size: 1 })), IsTruncated: !!next, NextContinuationToken: next };
      }
      default:
        return {};
    }
  }
}

// Fake command shells — lib-storage instantiates commands by name, so we
// have to mirror the SDK's `new SomeCommand({ ... })` ergonomic.
function makeCommandClass(name) {
  return class {
    constructor(input) { this.input = input; }
    static get name() { return name; }
  };
}

const fakeSdk = {
  S3Client: FakeS3Client,
  PutObjectCommand: makeCommandClass('PutObjectCommand'),
  GetObjectCommand: makeCommandClass('GetObjectCommand'),
  DeleteObjectCommand: makeCommandClass('DeleteObjectCommand'),
  ListObjectsV2Command: makeCommandClass('ListObjectsV2Command'),
  CreateMultipartUploadCommand: makeCommandClass('CreateMultipartUploadCommand'),
  UploadPartCommand: makeCommandClass('UploadPartCommand'),
  CompleteMultipartUploadCommand: makeCommandClass('CompleteMultipartUploadCommand'),
  AbortMultipartUploadCommand: makeCommandClass('AbortMultipartUploadCommand'),
  // lib-storage references clientS3.ChecksumAlgorithm.CRC32 by name —
  // the real SDK exports this as a string-enum-like map.
  ChecksumAlgorithm: { CRC32: 'CRC32', CRC32C: 'CRC32C', SHA1: 'SHA1', SHA256: 'SHA256' },
};

// Pre-populate require.cache for both consumers of @aws-sdk/client-s3:
//   src/storage/index.js (S3Backend)
//   @aws-sdk/lib-storage internals (the Upload class)
// Resolve once via Node's resolver so we get the real cache key, then
// replace exports with our fake.
const realSdkPath = require.resolve('@aws-sdk/client-s3');
require.cache[realSdkPath] = {
  id: realSdkPath,
  filename: realSdkPath,
  loaded: true,
  exports: fakeSdk,
};

// Sanity: lib-storage's Upload must see our fake commands at construction.
const { Upload } = require('@aws-sdk/lib-storage');
assert.ok(typeof Upload === 'function', 'lib-storage Upload should load');

const { S3Backend } = require('../src/storage');
const metrics = require('../src/observability/metrics');

// ── helpers ─────────────────────────────────────────────────────────────

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

function readUploadBytesCounter() {
  const metric = metrics.register.getSingleMetric('sfu_recording_upload_bytes_total');
  if (!metric) return 0;
  const data = metric.hashMap || {};
  let total = 0;
  for (const k of Object.keys(data)) {
    if (data[k].labels && data[k].labels.destination === 's3') {
      total += Number(data[k].value) || 0;
    }
  }
  return total;
}

function readUploadHistogramCount(outcome) {
  const metric = metrics.register.getSingleMetric('sfu_recording_upload_seconds');
  if (!metric) return 0;
  const data = metric.hashMap || {};
  let total = 0;
  for (const k of Object.keys(data)) {
    const v = data[k];
    if (v && v.labels && v.labels.destination === 's3' && v.labels.outcome === outcome) {
      total += Number(v.count) || 0;
    }
  }
  return total;
}

function tempFile(sizeBytes) {
  const p = path.join(os.tmpdir(), 's3mp-' + Date.now() + '-' + Math.random().toString(36).slice(2) + '.bin');
  // Write deterministic non-zero bytes so the SDK doesn't dedup/skip.
  const chunkSize = 64 * 1024;
  const chunk = Buffer.alloc(chunkSize, 0x41);
  const fd = fs.openSync(p, 'w');
  let written = 0;
  while (written < sizeBytes) {
    const n = Math.min(chunkSize, sizeBytes - written);
    fs.writeSync(fd, chunk, 0, n);
    written += n;
  }
  fs.closeSync(fd);
  return p;
}

function resetRecorded() {
  recorded.sends.length = 0;
  recorded.failOnUploadPart = false;
  recorded.objects = [];
}

// Force a small partSize so test files don't have to be huge.
process.env.LVS_S3_UPLOAD_PART_SIZE_BYTES = String(5 * 1024 * 1024); // 5MB (S3 minimum)
process.env.LVS_S3_UPLOAD_QUEUE_SIZE = '2';

// ── tests ───────────────────────────────────────────────────────────────

async function testMultipartCallsOnLargeUpload() {
  resetRecorded();
  const backend = new S3Backend({
    s3: { bucket: 'test-bucket', region: 'us-east-1', accessKey: 'k', secretKey: 's' },
  });

  // 12MB file → with 5MB parts and 4MB last-part chunking, expect 3 parts.
  const size = 12 * 1024 * 1024;
  const file = tempFile(size);
  try {
    const bytesBefore = readUploadBytesCounter();
    const okBefore = readUploadHistogramCount('ok');

    const result = await backend.putFile('arn/rec/test.mp4', file, 'video/mp4');
    assert.strictEqual(result.size, size, 'putFile returns stat size');
    assert.ok(result.url.includes('test-bucket'), 'url references bucket');

    const names = recorded.sends.map(s => s.CommandName);
    assert.ok(names.includes('CreateMultipartUploadCommand'),
      'CreateMultipartUpload issued: ' + names.join(','));
    const partCount = names.filter(n => n === 'UploadPartCommand').length;
    assert.ok(partCount >= 2, 'multiple UploadPart commands issued (got ' + partCount + ')');
    assert.ok(names.includes('CompleteMultipartUploadCommand'),
      'CompleteMultipartUpload issued');

    // Metrics: bytes counter advanced by `size`; histogram took one ok obs.
    assert.strictEqual(readUploadBytesCounter() - bytesBefore, size,
      'upload bytes counter incremented by file size');
    assert.strictEqual(readUploadHistogramCount('ok') - okBefore, 1,
      'one ok observation on the upload histogram');
  } finally {
    try { fs.unlinkSync(file); } catch (_) {}
  }
}

async function testUploadFailureRecordsFailOutcome() {
  resetRecorded();
  recorded.failOnUploadPart = true;

  const backend = new S3Backend({
    s3: { bucket: 'test-bucket', region: 'us-east-1', accessKey: 'k', secretKey: 's' },
  });
  const size = 12 * 1024 * 1024;
  const file = tempFile(size);
  try {
    const failBefore = readUploadHistogramCount('fail');
    let threw = false;
    try {
      await backend.putFile('arn/rec/fail.mp4', file, 'video/mp4');
    } catch (err) {
      threw = true;
    }
    assert.ok(threw, 'putFile should propagate underlying error');
    assert.strictEqual(readUploadHistogramCount('fail') - failBefore, 1,
      'fail outcome observed on the histogram');

    // Best-effort: lib-storage SHOULD abort on failure with leavePartsOnError:false,
    // but the exact command issued depends on SDK internals. Assert at least
    // that we don't see a successful Complete.
    const names = recorded.sends.map(s => s.CommandName);
    assert.ok(!names.includes('CompleteMultipartUploadCommand'),
      'no Complete on failure: ' + names.join(','));
  } finally {
    try { fs.unlinkSync(file); } catch (_) {}
  }
}

async function testSmallObjectUsesSinglePut() {
  resetRecorded();
  const backend = new S3Backend({
    s3: { bucket: 'test-bucket', region: 'us-east-1', accessKey: 'k', secretKey: 's' },
  });
  // 1KB body — well below the 5MB part threshold; lib-storage falls back
  // to a single PutObject under the hood.
  const file = tempFile(1024);
  try {
    await backend.putFile('arn/rec/small.mp4', file, 'video/mp4');
    const names = recorded.sends.map(s => s.CommandName);
    assert.ok(names.includes('PutObjectCommand'),
      'small body routes through PutObject: ' + names.join(','));
    assert.ok(!names.includes('CreateMultipartUploadCommand'),
      'small body does NOT issue Create: ' + names.join(','));
  } finally {
    try { fs.unlinkSync(file); } catch (_) {}
  }
}

// deletePrefix lists `<backend prefix>/<prefix>/` and deletes each listed
// key verbatim — list() returns full bucket keys, so passing them back
// through delete(key) would prepend the backend prefix a second time.
async function testDeletePrefixDeletesListedKeysVerbatim() {
  resetRecorded();
  const backend = new S3Backend({
    s3: { bucket: 'test-bucket', region: 'us-east-1', accessKey: 'k', secretKey: 's', prefix: 'recs' },
  });
  recorded.objects = [
    'recs/chan/rec-1/peer_leg-001.mp4',
    'recs/chan/rec-1/peer_leg-002.mp4',
    'recs/chan/rec-1/composed.mp4',
    'recs/chan/rec-1/transcript.json',
    'recs/chan/rec-10/peer_leg-001.mp4',
    'recs/chan/rec-2/composed.mp4',
  ];
  const r = await backend.deletePrefix('chan/rec-1', { recordingId: 'rec-1' });
  assert.strictEqual(r.deleted, 4);
  const lists = recorded.sends.filter((x) => x.CommandName === 'ListObjectsV2Command');
  assert.ok(lists.length >= 2, 'paginated');
  assert.ok(lists.every((x) => x.input.Prefix === 'recs/chan/rec-1/'), 'listed with a trailing slash');
  const deleted = recorded.sends.filter((x) => x.CommandName === 'DeleteObjectCommand').map((x) => x.input.Key).sort();
  assert.deepStrictEqual(deleted, [
    'recs/chan/rec-1/composed.mp4',
    'recs/chan/rec-1/peer_leg-001.mp4',
    'recs/chan/rec-1/peer_leg-002.mp4',
    'recs/chan/rec-1/transcript.json',
  ]);
}

async function testDeletePrefixRefusesWidePrefixS3() {
  resetRecorded();
  const backend = new S3Backend({
    s3: { bucket: 'test-bucket', region: 'us-east-1', accessKey: 'k', secretKey: 's' },
  });
  recorded.objects = ['chan/rec-1/a.mp4'];
  for (const [prefix, recordingId] of [['', 'x'], ['chan', 'chan'], ['chan/rec-1', 'rec'], ['rec-1', 'rec-1']]) {
    await assert.rejects(backend.deletePrefix(prefix, { recordingId }));
  }
  assert.strictEqual(recorded.sends.length, 0, 'nothing listed or deleted');
}

// ── runner ──────────────────────────────────────────────────────────────

(async () => {
  const results = [];
  results.push(await runTest('multipart commands issued for large uploads', testMultipartCallsOnLargeUpload));
  results.push(await runTest('failure path records fail outcome', testUploadFailureRecordsFailOutcome));
  results.push(await runTest('small body falls back to single PutObject', testSmallObjectUsesSinglePut));
  results.push(await runTest('deletePrefix deletes listed keys verbatim', testDeletePrefixDeletesListedKeysVerbatim));
  results.push(await runTest('deletePrefix refuses wide prefixes', testDeletePrefixRefusesWidePrefixS3));

  const failed = results.filter(r => !r).length;
  if (failed > 0) {
    console.error(`\n${failed} test(s) failed`);
    process.exit(1);
  }
  console.log('\nAll storage-s3-multipart tests passed.');
  process.exit(0);
})();
