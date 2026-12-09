'use strict';
// ADMIN_TOKEN and OPS_TOKEN strength check at boot.
//
// ADMIN_TOKEN is the operator credential: it lists and deletes every tap,
// mints chat tokens, reads the cluster. OPS_TOKEN, when set, is the one every
// mutation prefers (src/auth/opsAuth.js). A guessable value ('admin', the old
// dashboard default, or one character repeated) is as good as none, so the
// server refuses to start with one. INSECURE_DEV_MODE=true (outside production, see insecureDev.js) lets
// a local stack keep a short token, with a loud warning. An unset token is
// not this check's business: every admin route already answers 500 for it.

const { insecureDevMode, INSECURE_DEV_FLAG } = require('./insecureDev');

const MIN_ADMIN_TOKEN_LENGTH = 24;

const MIN_DISTINCT_CHARACTERS = 6;
const CHECKED = ['ADMIN_TOKEN', 'OPS_TOKEN'];

/** Why `token` is too weak to be an operator token, or null when it is fine (or unset). */
function tokenWeakness(token, name = 'ADMIN_TOKEN') {
  if (token === undefined || token === null || token === '') return null;
  const t = String(token).trim();
  if (['admin', 'ops'].includes(t.toLowerCase())) return `${name} is the literal '${t.toLowerCase()}'`;
  if (t.length < MIN_ADMIN_TOKEN_LENGTH) return `${name} is shorter than ${MIN_ADMIN_TOKEN_LENGTH} characters`;
  if (new Set(t).size < MIN_DISTINCT_CHARACTERS) {
    return `${name} uses fewer than ${MIN_DISTINCT_CHARACTERS} distinct characters`;
  }
  return null;
}

function adminTokenWeakness(token) {
  return tokenWeakness(token, 'ADMIN_TOKEN');
}

/**
 * Throws when ADMIN_TOKEN or OPS_TOKEN is weak and the dev flag is off (or
 * this is production). Under the dev flag it logs a warning and returns the
 * reasons joined.
 */
function assertAdminTokenStrong(env = process.env, warn = (line) => console.warn(line)) {
  const weaknesses = CHECKED.map((name) => tokenWeakness(env[name], name)).filter(Boolean);
  if (!weaknesses.length) return null;
  const weakness = weaknesses.join('; ');
  if (insecureDevMode(env)) {
    warn(`[${INSECURE_DEV_FLAG}] ${weakness}; accepted only because insecure development mode is on. Generate a real one with hack/genadmin.sh.`);
    return weakness;
  }
  throw new Error(`${weakness}: refusing to start. Use a random token of at least ${MIN_ADMIN_TOKEN_LENGTH} characters (hack/genadmin.sh), or set ${INSECURE_DEV_FLAG}=true for local development only.`);
}

module.exports = { MIN_ADMIN_TOKEN_LENGTH, tokenWeakness, adminTokenWeakness, assertAdminTokenStrong };
