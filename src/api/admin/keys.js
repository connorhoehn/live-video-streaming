'use strict';
/**
 * POST /api/admin/keys/rotate — admin-gated RS256 keypair rotation.
 *
 * Closes ROADMAP F7 (docs/auth-rs256-status.md "Optional future enhancement").
 * Previously rotation was filesystem-only (drop a `private-rotation.pem` into
 * /etc/jwt-keys); this endpoint exposes the operation over HTTP so operators
 * can rotate without kubectl access.
 *
 * Effect: new tokens are signed with the new kid immediately. Tokens issued
 * before rotation keep verifying for KEY_GRACE_PERIOD seconds (default 1h)
 * via the prior kid being kept in JWKS.
 */

const express = require('express');
const opsAuth = require('../../auth/opsAuth');
const { rotateKey, allPublicKeys } = require('../../auth/keys');
const log = require('../../log').child({ subsystem: 'admin-keys' });

module.exports = () => {
  const r = express.Router();

  // POST /rotate — key rotation is a write; requires OPS_TOKEN (or ADMIN_TOKEN fallback).
  r.post('/rotate', opsAuth, (req, res) => {
    try {
      const result = rotateKey();
      const graceSeconds = parseInt(process.env.KEY_GRACE_PERIOD, 10) || 3600;
      log.info(
        { activeKid: result.activeKid, deprecatedKid: result.deprecatedKid, graceSeconds },
        'admin key rotation triggered'
      );
      return res.status(200).json({
        activeKid: result.activeKid,
        deprecatedKid: result.deprecatedKid,
        gracePeriodSeconds: graceSeconds,
        kids: allPublicKeys().map((k) => k.kid),
      });
    } catch (err) {
      log.error({ err: err.message }, 'key rotation failed');
      return res.status(500).json({ error: err.message });
    }
  });

  return r;
};
