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

// Returns an error message when this s3 config would use the pod's
// credentials on a bucket that is not allowlisted, or null when acceptable.
function podCredentialBucketError(s3, env = process.env) {
  if (!s3 || !s3.bucket || hasOwnCredentials(s3)) return null;
  if (bucketAllowlist(env).includes(String(s3.bucket))) return null;
  return `s3.bucket "${s3.bucket}" is not allowed without the channel's own accessKey and secretKey `
    + '(the server only uses its own credentials on buckets in RECORDING_BUCKET_ALLOWLIST)';
}

module.exports = { bucketAllowlist, hasOwnCredentials, podCredentialBucketError };
