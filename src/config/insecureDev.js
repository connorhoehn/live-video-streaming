'use strict';
// One explicit switch for every insecure local-development shortcut.
//
// A security default may open only when INSECURE_DEV_MODE=true is set AND
// NODE_ENV is not 'production'. The image sets NODE_ENV=production, so
// deployed runs never qualify. Named
// shortcuts (LVS_AUTH_BYPASS) count only together with the flag, and a
// shortcut set without it refuses to start (assertDevShortcutAllowed).
// Copied from service-runtime's insecure-dev-mode.ts; this repo does not
// depend on that package.

const INSECURE_DEV_FLAG = 'INSECURE_DEV_MODE';

/** The dev flag is on (trimmed, case-insensitive `true`) and this is not production. */
function insecureDevMode(env = process.env) {
  return String(env[INSECURE_DEV_FLAG] || '').trim().toLowerCase() === 'true' && env.NODE_ENV !== 'production';
}

/** Throws when `name` is 'true'/'1' but the dev flag is off or this is production. */
function assertDevShortcutAllowed(name, env = process.env) {
  const value = String(env[name] || '').trim().toLowerCase();
  if (value !== 'true' && value !== '1') return;
  if (env.NODE_ENV === 'production') {
    throw new Error(`${name}=${env[name]} is not allowed in production`);
  }
  if (!insecureDevMode(env)) {
    throw new Error(`${name}=${env[name]} requires ${INSECURE_DEV_FLAG}=true (local development only)`);
  }
}

let announced = false;
/** Log the one loud start-up line (once per process). Returns the mode. */
function announceInsecureDevMode(env = process.env, log = (line) => console.warn(line)) {
  const on = insecureDevMode(env);
  if (on && !announced) {
    announced = true;
    log(`[${INSECURE_DEV_FLAG}] insecure development mode is ON: authentication, authorization and signing shortcuts are enabled. Never set this in a deployed environment.`);
  }
  return on;
}

/** Test seam. */
function resetInsecureDevModeAnnouncement() { announced = false; }

module.exports = {
  INSECURE_DEV_FLAG,
  insecureDevMode,
  assertDevShortcutAllowed,
  announceInsecureDevMode,
  resetInsecureDevModeAnnouncement,
};
