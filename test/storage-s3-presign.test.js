'use strict';

// S3Backend.presignGet: a SigV4 query-signed GET URL built from the real
// @aws-sdk/client-s3 middleware stack (no network). The signature is checked
// independently here by recomputing it from the AWS SigV4 spec, so a wrong
// payload hash, host or canonical query would fail the test rather than
// being echoed back by the same signer.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { S3Backend } = require('../src/storage');

const AKID = 'AKIDEXAMPLE';
const SECRET = 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY';

function hmac(key, data) { return crypto.createHmac('sha256', key).update(data, 'utf8').digest(); }
function sha256hex(data) { return crypto.createHash('sha256').update(data, 'utf8').digest('hex'); }
function rfc3986(s) {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

// Recompute the presigned URL's signature per
// https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
function expectedSignature(url, { region = 'us-east-1', secret = SECRET } = {}) {
  const u = new URL(url);
  const params = [...u.searchParams.entries()].filter(([k]) => k !== 'X-Amz-Signature');
  const canonicalQuery = params
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : (a[1] < b[1] ? -1 : 1)))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const signedHeaders = u.searchParams.get('X-Amz-SignedHeaders');
  assert.equal(signedHeaders, 'host', 'only host is signed, so a browser can fetch it as-is');
  const canonicalRequest = [
    'GET',
    u.pathname,
    canonicalQuery,
    `host:${u.host}\n`,
    'host',
    'UNSIGNED-PAYLOAD',
  ].join('\n');
  const amzDate = u.searchParams.get('X-Amz-Date');
  const day = amzDate.slice(0, 8);
  const scope = `${day}/${region}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  let k = hmac(`AWS4${secret}`, day);
  k = hmac(k, region);
  k = hmac(k, 's3');
  k = hmac(k, 'aws4_request');
  return crypto.createHmac('sha256', k).update(stringToSign, 'utf8').digest('hex');
}

function backend(s3) {
  return new S3Backend({ s3: { accessKey: AKID, secretKey: SECRET, region: 'us-east-1', ...s3 } });
}

test('presignGet returns a SigV4 query-signed GET URL for the prefixed key', async () => {
  const b = backend({ bucket: 'lvs-recordings', prefix: 'tenant-a' });
  const url = await b.presignGet('ch_1/2026-11-09T10-00-00-000Z-0a1b2c3d/composed.mp4', {
    expiresSeconds: 300, responseContentType: 'video/mp4',
  });
  const u = new URL(url);
  assert.equal(u.protocol, 'https:');
  assert.equal(u.hostname, 'lvs-recordings.s3.us-east-1.amazonaws.com');
  assert.equal(u.pathname, '/tenant-a/ch_1/2026-11-09T10-00-00-000Z-0a1b2c3d/composed.mp4');
  assert.equal(u.searchParams.get('X-Amz-Algorithm'), 'AWS4-HMAC-SHA256');
  assert.equal(u.searchParams.get('X-Amz-Expires'), '300');
  assert.match(u.searchParams.get('X-Amz-Credential'), /^AKIDEXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request$/);
  assert.equal(u.searchParams.get('response-content-type'), 'video/mp4');
  assert.equal(u.searchParams.get('x-amz-checksum-mode'), null);
  assert.equal(u.searchParams.get('X-Amz-Signature'), expectedSignature(url));
});

test('presignGet uses path-style addressing and the port for a custom endpoint', async () => {
  const b = backend({ bucket: 'rec', endpoint: 'http://minio:9000' });
  const url = await b.presignGet('ch/2026-11-09T10-00-00-000Z-0a1b2c3d/peer_leg-001.mp4', { expiresSeconds: 60 });
  const u = new URL(url);
  assert.equal(u.protocol, 'http:');
  assert.equal(u.host, 'minio:9000');
  assert.equal(u.pathname, '/rec/ch/2026-11-09T10-00-00-000Z-0a1b2c3d/peer_leg-001.mp4');
  assert.equal(u.searchParams.get('X-Amz-Expires'), '60');
  assert.equal(u.searchParams.get('X-Amz-Signature'), expectedSignature(url));
});

test('presignGet encodes keys with characters that need escaping', async () => {
  const b = backend({ bucket: 'rec', endpoint: 'http://minio:9000' });
  const url = await b.presignGet("odd name/it's (1).json", { expiresSeconds: 60 });
  assert.equal(new URL(url).searchParams.get('X-Amz-Signature'), expectedSignature(url));
});

test('presignGet carries a session token when the credentials have one', async () => {
  const b = new S3Backend({ s3: { bucket: 'rec', region: 'us-east-1' } });
  b.client.config.credentials = async () => ({ accessKeyId: AKID, secretAccessKey: SECRET, sessionToken: 'tok/en+=' });
  const url = await b.presignGet('a/2026-11-09T10-00-00-000Z-0a1b2c3d/thumbnail.jpg', { expiresSeconds: 30 });
  const u = new URL(url);
  assert.equal(u.searchParams.get('X-Amz-Security-Token'), 'tok/en+=');
  assert.equal(u.searchParams.get('X-Amz-Signature'), expectedSignature(url));
});

test('presignGet rejects an expiry outside 1 s .. 7 days', async () => {
  const b = backend({ bucket: 'rec' });
  await assert.rejects(b.presignGet('k', { expiresSeconds: 0 }), /expiresSeconds/);
  await assert.rejects(b.presignGet('k', { expiresSeconds: 604801 }), /expiresSeconds/);
});

test('presignGet makes no network request', async () => {
  const b = backend({ bucket: 'rec' });
  b.client.send = () => { throw new Error('send must not be called'); };
  b.client.config.requestHandler = { handle: () => { throw new Error('no network'); } };
  const url = await b.presignGet('k/2026-11-09T10-00-00-000Z-0a1b2c3d/composed.mp4');
  assert.equal(new URL(url).searchParams.get('X-Amz-Expires'), '300');
});
