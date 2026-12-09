'use strict';

// SEC-10: which buckets may be reached with the pod's own AWS credentials.
//
// A channel's recording configuration names an S3 bucket. When it carries
// its own accessKey and secretKey, LVS talks to that bucket with those keys:
// the channel owner can only reach what their own keys reach. Without them
// S3Backend falls back to the pod's credentials (AWS_* env or the SDK's
// default chain, e.g. an IRSA role), and a channel owner could aim those at
// any bucket. RECORDING_BUCKET_ALLOWLIST (comma-separated bucket names) lists
// the buckets the pod's credentials may be used on. Unset or empty means
// none: every s3 channel must bring its own keys.

function bucketAllowlist(env = process.env) {
  return String(env.RECORDING_BUCKET_ALLOWLIST || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

function hasOwnCredentials(s3) {
  return !!(s3 && typeof s3.accessKey === 'string' && s3.accessKey
    && typeof s3.secretKey === 'string' && s3.secretKey);
}

// The pod's credentials only ever go to the server's own object store:
// S3_ENDPOINT from the environment, or the AWS default when that is unset.
// A channel-supplied s3.endpoint is refused for a config without its own key
// pair, because the endpoint, not the bucket field, decides which bucket S3
// reads the signed request as (https://<other>.s3.<region>.amazonaws.com or
// https://s3.<region>.amazonaws.com/<other>). An endpoint equal to S3_ENDPOINT
// changes nothing and is accepted so stored configs that repeat it still work.
function normalizeEndpoint(v) {
  return String(v).trim().replace(/\/+$/, '').toLowerCase();
}

function channelEndpointIsServerEndpoint(endpoint, env = process.env) {
  if (endpoint === undefined || endpoint === null || endpoint === '') return true;
  if (typeof endpoint !== 'string' || !env.S3_ENDPOINT) return false;
  return normalizeEndpoint(endpoint) === normalizeEndpoint(env.S3_ENDPOINT);
}

// Returns { code, message } when this s3 config would use the pod's
// credentials somewhere they may not go, or null when acceptable.
//   BUCKET_NOT_ALLOWED   — the bucket is not in RECORDING_BUCKET_ALLOWLIST
//   ENDPOINT_NOT_ALLOWED — the config names its own s3.endpoint
// Region is not checked: the SDK only accepts a host label there, so it
// cannot move the request to another bucket. forcePathStyle is not a channel
// field (S3Backend derives it from the endpoint it was allowed to use).
function podCredentialPolicyError(s3, env = process.env) {
  if (!s3 || hasOwnCredentials(s3)) return null;
  if (!channelEndpointIsServerEndpoint(s3.endpoint, env)) {
    return {
      code: 'ENDPOINT_NOT_ALLOWED',
      message: 's3.endpoint is not allowed without the channel\'s own accessKey and secretKey '
        + '(the server only uses its own credentials on its own configured endpoint)',
    };
  }
  if (!s3.bucket) return null;
  if (typeof s3.bucket === 'string' && bucketAllowlist(env).includes(s3.bucket)) return null;
  return {
    code: 'BUCKET_NOT_ALLOWED',
    message: `s3.bucket "${String(s3.bucket)}" is not allowed without the channel's own accessKey and secretKey `
      + '(the server only uses its own credentials on buckets in RECORDING_BUCKET_ALLOWLIST)',
  };
}

// Message-only form, kept for callers that only need the text.
function podCredentialBucketError(s3, env = process.env) {
  const e = podCredentialPolicyError(s3, env);
  return e ? e.message : null;
}

module.exports = {
  bucketAllowlist,
  hasOwnCredentials,
  channelEndpointIsServerEndpoint,
  podCredentialPolicyError,
  podCredentialBucketError,
};
