/**
 * Honest parsing for capacity-cap environment variables.
 *
 * The cap envs used to be read as `parseInt(v) || DEFAULT`, which turns an
 * explicit `0` into the default (MAX_CONCURRENT_STREAMS=0 silently meant
 * 50, MAX_TRANSPORTS_PER_POD=0 meant 1000). An operator writing 0 almost
 * always means "no cap", so that is what it means now.
 *
 *   unset / empty            → the caller's default (behaviour unchanged)
 *   0, unlimited, none, off,
 *   infinity (any case)      → no cap: returns Infinity
 *   a positive integer       → that integer
 *   anything else (negative,
 *   garbage)                 → the default, with a warning
 *
 * Callers whose internals represent "no cap" differently (QuotaEnforcer
 * uses 0) convert Infinity at the call site.
 */

const UNLIMITED_WORDS = new Set(['0', 'unlimited', 'none', 'off', 'infinity', 'inf']);

let _log = null;
function log() {
  if (!_log) {
    try { _log = require('../log').child({ subsystem: 'caps' }); }
    catch (_) { _log = { warn() {} }; }
  }
  return _log;
}

/**
 * @param {string} name           env var name (used for the warning only)
 * @param {number} defaultValue   value when unset/empty/invalid
 * @param {object} [env]          env source (tests pass a plain object)
 * @returns {number}              positive integer, or Infinity for "no cap"
 */
function parseCapEnv(name, defaultValue, env = process.env) {
  const raw = env[name];
  if (raw === undefined || raw === null) return defaultValue;
  const s = String(raw).trim().toLowerCase();
  if (s === '') return defaultValue;
  if (UNLIMITED_WORDS.has(s)) return Infinity;
  if (/^\d+$/.test(s)) {
    const n = parseInt(s, 10);
    return n > 0 ? n : Infinity; // "000" is still zero → no cap
  }
  log().warn({ name, value: raw, defaultValue }, 'invalid cap env value — using default');
  return defaultValue;
}

module.exports = { parseCapEnv };
