'use strict';
/**
 * POST /api/admin/keys/rotate — admin-gated RS256 signing-key rotation.
 *
 * With the shared key set attached (src/auth/keyring.js) the rotation is
 * fleet-wide: it bumps the rotation epoch, every pod generates a new key,
 * publishes its public half, waits until peers have it, then signs with it.
 * The call returns once this pod has switched (one propagation interval,
 * default ~6s); the other pods follow within one refresh interval. Tokens
 * issued before the rotation keep verifying until they expire
 * (gracePeriodSeconds: the longest token lifetime, or KEY_GRACE_PERIOD).
 *
 * Without the shared set: pod-local rotation in development; refused in
 * production (409), where it would leave the other pods unable to verify
 * this pod's tokens. 503 when the shared set is unreachable in production.
 */

const express = require('express');
const opsAuth = require('../../auth/opsAuth');
const keys = require('../../auth/keys');
const log = require('../../log').child({ subsystem: 'admin-keys' });

module.exports = () => {
  const r = express.Router();

  // POST /rotate — key rotation is a write; requires OPS_TOKEN (or ADMIN_TOKEN fallback).
  r.post('/rotate', opsAuth, async (req, res) => {
    try {
      const result = await keys.rotateSigningKeys();
      const graceSeconds = keys.retentionSeconds();
      log.info(
        { activeKid: result.activeKid, deprecatedKid: result.deprecatedKid, scope: result.scope, graceSeconds },
        'admin key rotation triggered'
      );
      return res.status(200).json({
        activeKid: result.activeKid,
        deprecatedKid: result.deprecatedKid,
        scope: result.scope,
        gracePeriodSeconds: graceSeconds,
        retireAfter: result.retireAfter ? new Date(result.retireAfter).toISOString() : null,
        kids: keys.allPublicKeys().map((k) => k.kid),
      });
    } catch (err) {
      log.error({ err: err.message, code: err.code }, 'key rotation failed');
      const status = err.code === 'KEYRING_NOT_SHARED' ? 409 : err.code === 'KEYSET_UNAVAILABLE' ? 503 : 500;
      return res.status(status).json({ error: err.message, code: err.code || 'ROTATION_FAILED' });
    }
  });

  return r;
};
