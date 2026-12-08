'use strict';
// ADMIN_TOKEN strength check at boot.
//
// ADMIN_TOKEN is the operator credential: it lists and deletes every tap,
// mints chat tokens, reads the cluster. A guessable value ('admin', the old
// dashboard default) is as good as none, so the server refuses to start with
// one. INSECURE_DEV_MODE=true (outside production, see insecureDev.js) lets
// a local stack keep a short token, with a loud warning. An unset token is
// not this check's business: every admin route already answers 500 for it.

const { insecureDevMode, INSECURE_DEV_FLAG } = require('./insecureDev');

const MIN_ADMIN_TOKEN_LENGTH = 24;

/** Why `token` is too weak to be the admin token, or null when it is fine (or unset). */
function adminTokenWeakness(token) {
  if (token === undefined || token === null || token === '') return null;
  const t = String(token).trim();
  if (t.toLowerCase() === 'admin') return "ADMIN_TOKEN is the literal 'admin'";
  if (t.length < MIN_ADMIN_TOKEN_LENGTH) return `ADMIN_TOKEN is shorter than ${MIN_ADMIN_TOKEN_LENGTH} characters`;
  return null;
}

/**
 * Throws when ADMIN_TOKEN is weak and the dev flag is off (or this is
 * production). Under the dev flag it logs a warning and returns the reason.
 */
function assertAdminTokenStrong(env = process.env, warn = (line) => console.warn(line)) {
  const weakness = adminTokenWeakness(env.ADMIN_TOKEN);
  if (!weakness) return null;
  if (insecureDevMode(env)) {
    warn(`[${INSECURE_DEV_FLAG}] ${weakness}; accepted only because insecure development mode is on. Generate a real one with hack/genadmin.sh.`);
    return weakness;
  }
  throw new Error(`${weakness}: refusing to start. Use a random token of at least ${MIN_ADMIN_TOKEN_LENGTH} characters (hack/genadmin.sh), or set ${INSECURE_DEV_FLAG}=true for local development only.`);
}

module.exports = { MIN_ADMIN_TOKEN_LENGTH, adminTokenWeakness, assertAdminTokenStrong };
