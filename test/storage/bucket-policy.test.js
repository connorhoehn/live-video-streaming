'use strict';
// SEC-10: the pod's own AWS credentials reach only buckets in
// RECORDING_BUCKET_ALLOWLIST; any other bucket needs the channel's own keys.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { bucketAllowlist, podCredentialBucketError } = require('../../src/storage/bucketPolicy');
const { createBackend } = require('../../src/storage');

describe('podCredentialBucketError', () => {
  it('empty or unset allowlist: no bucket may use the pod credentials', () => {
    assert.deepEqual(bucketAllowlist({}), []);
    assert.deepEqual(bucketAllowlist({ RECORDING_BUCKET_ALLOWLIST: ' , ' }), []);
    assert.match(podCredentialBucketError({ bucket: 'b' }, {}), /not allowed/);
  });
  it('allowlisted buckets pass, exact names only', () => {
    const env = { RECORDING_BUCKET_ALLOWLIST: 'rec-a, rec-b' };
    assert.equal(podCredentialBucketError({ bucket: 'rec-b' }, env), null);
    assert.match(podCredentialBucketError({ bucket: 'rec' }, env), /not allowed/);
    assert.match(podCredentialBucketError({ bucket: 'rec-a-evil' }, env), /not allowed/);
  });
  it('a channel with both of its own keys may name any bucket; one key is not enough', () => {
    assert.equal(podCredentialBucketError({ bucket: 'x', accessKey: 'A', secretKey: 'S' }, {}), null);
    assert.match(podCredentialBucketError({ bucket: 'x', accessKey: 'A' }, {}), /not allowed/);
    assert.match(podCredentialBucketError({ bucket: 'x', secretKey: 'S' }, {}), /not allowed/);
  });
  it('no bucket is not this check\'s business', () => {
    assert.equal(podCredentialBucketError(undefined, {}), null);
    assert.equal(podCredentialBucketError({}, {}), null);
  });
});

describe('createBackend enforces it at runtime (configs stored before 3.0.3)', () => {
  const saved = process.env.RECORDING_BUCKET_ALLOWLIST;
  afterEach(() => {
    if (saved === undefined) delete process.env.RECORDING_BUCKET_ALLOWLIST;
    else process.env.RECORDING_BUCKET_ALLOWLIST = saved;
  });
  it('refuses an unlisted bucket without keys', () => {
    delete process.env.RECORDING_BUCKET_ALLOWLIST;
    assert.throws(() => createBackend({ destination: 's3', s3: { bucket: 'other', region: 'us-east-1' } }),
      (err) => err.code === 'BUCKET_NOT_ALLOWED');
  });
  it('builds for an allowlisted bucket, and for any bucket with the channel\'s keys', () => {
    process.env.RECORDING_BUCKET_ALLOWLIST = 'mine';
    assert.equal(createBackend({ destination: 's3', s3: { bucket: 'mine', region: 'us-east-1' } }).bucket, 'mine');
    delete process.env.RECORDING_BUCKET_ALLOWLIST;
    const b = createBackend({ destination: 's3', s3: { bucket: 'theirs', region: 'us-east-1', accessKey: 'A', secretKey: 'S' } });
    assert.equal(b.bucket, 'theirs');
  });
  it('local destinations are unaffected', () => {
    delete process.env.RECORDING_BUCKET_ALLOWLIST;
    assert.ok(createBackend({ destination: 'local', outputDir: '/tmp/x' }));
  });
});
