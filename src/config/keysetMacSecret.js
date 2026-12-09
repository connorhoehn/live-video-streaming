'use strict';
// JWT_KEYSET_MAC_SECRET at boot (OPS-10).
//
// Every pod publishes its public signing key to Redis (lvs:jwks:*) and
// trusts the keys it finds there. Without a MAC secret those entries are
// unauthenticated, so anyone who can write to Redis can add a verification
// key and mint tokens every pod accepts. In production (NODE_ENV=production,
// where INSECURE_DEV_MODE is ignored) the server refuses to start without
// it. Elsewhere it warns. With the secret set, entries without a valid MAC
// are ignored (src/auth/sharedKeySet.js).

const { insecureDevMode, INSECURE_DEV_FLAG } = require('./insecureDev');

const MIN_KEYSET_MAC_SECRET_LENGTH = 32;

function keysetMacSecretProblem(secret) {
  if (secret === undefined || secret === null || String(secret).trim() === '') return 'JWT_KEYSET_MAC_SECRET is unset';
  if (String(secret).trim().length < MIN_KEYSET_MAC_SECRET_LENGTH) {
    return `JWT_KEYSET_MAC_SECRET is shorter than ${MIN_KEYSET_MAC_SECRET_LENGTH} characters`;
  }
  return null;
}

/**
 * Throws in production when the secret is missing or short. Outside
 * production it logs a warning and returns the reason (null when fine).
 */
function assertKeysetMacSecret(env = process.env, warn = (line) => console.warn(line)) {
  const problem = keysetMacSecretProblem(env.JWT_KEYSET_MAC_SECRET);
  if (!problem) return null;
  if (env.NODE_ENV === 'production' && !insecureDevMode(env)) {
    throw new Error(`${problem}: refusing to start. Anyone who can write to Redis could add a signing key. `
      + 'Set the same random value (openssl rand -hex 32) on every pod: sfu-secrets key keyset-mac-secret (k8s/README.md).');
  }
  warn(`${problem}; shared signing-key entries in Redis are not authenticated. Required when NODE_ENV=production`
    + (insecureDevMode(env) ? ` (accepted here: ${INSECURE_DEV_FLAG} is on).` : '.'));
  return problem;
}

module.exports = { MIN_KEYSET_MAC_SECRET_LENGTH, keysetMacSecretProblem, assertKeysetMacSecret };
