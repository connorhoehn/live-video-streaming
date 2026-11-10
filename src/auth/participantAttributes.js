'use strict';

// Participant token attributes (AWS IVS CreateParticipantToken `attributes`):
// a flat map of string keys to string values, carried in the token's
// `attributes` claim and shown to the participant's peers. IVS caps the whole
// map at 1 KB; LVS measures that as the UTF-8 bytes of every key plus every
// value, and also caps a single key at 128 bytes and the map at 64 entries.
const ATTRIBUTES_MAX_TOTAL_BYTES = 1024;
const ATTRIBUTE_KEY_MAX_BYTES = 128;
const ATTRIBUTES_MAX_ENTRIES = 64;
// Characters below 0x20 (and DEL) are refused in keys: they never belong in
// a label and make logs and UI rendering ambiguous.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

/**
 * Check a participant token `attributes` value.
 *
 * @param {unknown} raw  the caller's value; undefined/null means "none"
 * @returns {{ ok: true, attributes: Record<string,string>|undefined } | { ok: false, error: string }}
 *   `attributes` is a fresh plain object (undefined when absent or empty)
 */
function validateAttributes(raw) {
  if (raw === undefined || raw === null) return { ok: true, attributes: undefined };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'attributes must be an object of string values' };
  }
  const entries = Object.entries(raw);
  if (entries.length > ATTRIBUTES_MAX_ENTRIES) {
    return { ok: false, error: `attributes may have at most ${ATTRIBUTES_MAX_ENTRIES} entries` };
  }
  let total = 0;
  const out = {};
  for (const [key, value] of entries) {
    if (key === '' || CONTROL_CHARS_RE.test(key)) {
      return { ok: false, error: 'attribute keys must be non-empty and contain no control characters' };
    }
    const keyBytes = Buffer.byteLength(key, 'utf8');
    if (keyBytes > ATTRIBUTE_KEY_MAX_BYTES) {
      return { ok: false, error: `attribute key exceeds ${ATTRIBUTE_KEY_MAX_BYTES} bytes` };
    }
    if (typeof value !== 'string') {
      return { ok: false, error: `attribute ${JSON.stringify(key.slice(0, 32))} must be a string` };
    }
    total += keyBytes + Buffer.byteLength(value, 'utf8');
    if (total > ATTRIBUTES_MAX_TOTAL_BYTES) {
      return { ok: false, error: `attributes exceed ${ATTRIBUTES_MAX_TOTAL_BYTES} bytes in total (keys plus values, UTF-8)` };
    }
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return { ok: true, attributes: entries.length ? out : undefined };
}

module.exports = {
  validateAttributes,
  ATTRIBUTES_MAX_TOTAL_BYTES,
  ATTRIBUTE_KEY_MAX_BYTES,
  ATTRIBUTES_MAX_ENTRIES,
};
