'use strict';
// SEC-10: the pod's own AWS credentials reach only buckets in
// RECORDING_BUCKET_ALLOWLIST; any other bucket needs the channel's own keys.
const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { bucketAllowlist, podCredentialBucketError, podCredentialPolicyError } = require('../../src/storage/bucketPolicy');
const { createBackend, S3Backend } = require('../../src/storage');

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

describe('the pod\'s credentials are only signed for the server\'s own endpoint', () => {
  const VHOST = 'https://victim-bucket.s3.us-east-1.amazonaws.com';
  const PATH = 'https://s3.us-east-1.amazonaws.com/victim-bucket';
  const saved = { a: process.env.RECORDING_BUCKET_ALLOWLIST, e: process.env.S3_ENDPOINT };
  afterEach(() => {
    for (const [k, v] of [['RECORDING_BUCKET_ALLOWLIST', saved.a], ['S3_ENDPOINT', saved.e]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  for (const [form, endpoint] of [['virtual-host', VHOST], ['path', PATH]]) {
    it(`createBackend refuses a listed bucket with a ${form} endpoint and no keys`, () => {
      process.env.RECORDING_BUCKET_ALLOWLIST = 'pod-recordings';
      delete process.env.S3_ENDPOINT;
      assert.throws(
        () => createBackend({ destination: 's3', s3: { bucket: 'pod-recordings', region: 'us-east-1', endpoint } }),
        (err) => err.code === 'ENDPOINT_NOT_ALLOWED');
    });

    it(`S3Backend built directly ignores a ${form} channel endpoint for the pod's credentials`, async () => {
      delete process.env.S3_ENDPOINT;
      const prev = [process.env.AWS_ACCESS_KEY_ID, process.env.AWS_SECRET_ACCESS_KEY];
      process.env.AWS_ACCESS_KEY_ID = 'AKIAPODKEY';
      process.env.AWS_SECRET_ACCESS_KEY = 'podsecret';
      try {
        const b = new S3Backend({ s3: { bucket: 'pod-recordings', region: 'us-east-1', endpoint } });
        const url = new URL(await b.presignGet('rec/a.mp4'));
        assert.equal(url.host, 'pod-recordings.s3.us-east-1.amazonaws.com');
        assert.doesNotMatch(url.href, /victim-bucket/);
      } finally {
        if (prev[0] === undefined) delete process.env.AWS_ACCESS_KEY_ID; else process.env.AWS_ACCESS_KEY_ID = prev[0];
        if (prev[1] === undefined) delete process.env.AWS_SECRET_ACCESS_KEY; else process.env.AWS_SECRET_ACCESS_KEY = prev[1];
      }
    });
  }

  it('an endpoint equal to the server\'s S3_ENDPOINT is accepted', () => {
    process.env.RECORDING_BUCKET_ALLOWLIST = 'pod-recordings';
    process.env.S3_ENDPOINT = 'http://minio.example:9000';
    const b = createBackend({ destination: 's3', s3: { bucket: 'pod-recordings', region: 'us-east-1', endpoint: 'http://minio.example:9000/' } });
    assert.equal(b.endpoint, 'http://minio.example:9000');
  });

  it('a channel with its own complete key pair keeps its endpoint', () => {
    delete process.env.RECORDING_BUCKET_ALLOWLIST;
    delete process.env.S3_ENDPOINT;
    const b = createBackend({ destination: 's3', s3: { bucket: 'own', region: 'us-east-1', endpoint: VHOST, accessKey: 'A', secretKey: 'S' } });
    assert.equal(b.endpoint, VHOST);
    assert.equal(podCredentialPolicyError({ bucket: 'own', endpoint: VHOST, accessKey: 'A' }, {}).code, 'ENDPOINT_NOT_ALLOWED');
  });

  it('a non-string bucket is refused, not stringified', () => {
    assert.equal(podCredentialPolicyError({ bucket: ['pod-recordings'] }, { RECORDING_BUCKET_ALLOWLIST: 'pod-recordings' }).code,
      'BUCKET_NOT_ALLOWED');
  });
});

