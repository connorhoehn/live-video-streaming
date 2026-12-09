'use strict';

// Recording-config input checks shared by every route that stores a
// recordingConfiguration: channel create, PUT /recording-config, and
// POST /api/sessions (which creates a channel for a call).

const { validateWebhookTarget } = require('../../utils/webhookTarget');
const { podCredentialPolicyError } = require('../../storage/bucketPolicy');

const RECORDING_DESTINATIONS = ['local', 's3'];

// Shape and target checks. Returns an error message, or null. An s3.endpoint
// is a URL the recording pipeline uploads to, so it gets the webhook-target
// rule; LVS_WEBHOOK_ALLOWED_HOSTS admits an in-cluster object store.
async function recordingConfigInputError({ destination, s3 } = {}, { lookup } = {}) {
  if (destination !== undefined && !RECORDING_DESTINATIONS.includes(destination)) {
    return `destination must be one of: ${RECORDING_DESTINATIONS.join(', ')}`;
  }
  if (s3 !== undefined && s3 !== null && (typeof s3 !== 'object' || Array.isArray(s3))) {
    return 's3 must be an object';
  }
  if (s3 && s3.endpoint !== undefined && s3.endpoint !== null && s3.endpoint !== '') {
    if (typeof s3.endpoint !== 'string') return 's3.endpoint must be a URL';
    const target = await validateWebhookTarget(s3.endpoint, lookup ? { lookup } : {});
    if (!target.ok) return `s3.endpoint: ${target.reason}`;
  }
  return null;
}

// The whole create-time check for a caller-supplied recordingConfiguration.
// Returns { status, body } to send, or null when acceptable.
async function recordingConfigCreateError(rc, { lookup } = {}) {
  if (rc === undefined || rc === null) return null;
  if (typeof rc !== 'object' || Array.isArray(rc)) {
    return { status: 400, body: { error: 'recordingConfiguration must be an object' } };
  }
  const inputError = await recordingConfigInputError(rc, { lookup });
  if (inputError) return { status: 400, body: { error: inputError } };
  if (rc.destination === 's3') {
    const policyError = podCredentialPolicyError(rc.s3);
    if (policyError) return { status: 403, body: { error: policyError.message, code: policyError.code } };
  }
  return null;
}

module.exports = { RECORDING_DESTINATIONS, recordingConfigInputError, recordingConfigCreateError };
