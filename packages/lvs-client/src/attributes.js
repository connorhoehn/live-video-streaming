/**
 * Participant token attributes (AWS IVS CreateParticipantToken `attributes`):
 * a flat map of string keys to string values carried in the token and shown
 * to the participant's peers.
 *
 * The bounds are the server's (src/auth/participantAttributes.js): at most
 * 1024 bytes in total, counted as the UTF-8 bytes of every key plus every
 * value; keys of 1 to 128 bytes without control characters; at most 64
 * entries; string values only. LVS answers 400 for anything else, so the SDK
 * refuses it before sending, with an LvsAttributesError naming the rule.
 */

export const PARTICIPANT_ATTRIBUTE_LIMITS = Object.freeze({
  maxTotalBytes: 1024,
  maxKeyBytes: 128,
  maxEntries: 64,
});

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;

let encoder = null;
function utf8Bytes(s) {
  if (!encoder) encoder = new TextEncoder();
  return encoder.encode(s).length;
}

/**
 * Refused locally: the attributes break one of the server's bounds.
 * `code` is always 'LVS_INVALID_ATTRIBUTES'; `reason` names the rule.
 */
export class LvsAttributesError extends Error {
  /**
   * @param {'NOT_AN_OBJECT'|'TOO_MANY_ENTRIES'|'INVALID_KEY'|'KEY_TOO_LONG'|'VALUE_NOT_STRING'|'TOO_LARGE'} reason
   * @param {string} message
   * @param {{ key?: string, limit?: number, actual?: number }} [fields]
   */
  constructor(reason, message, fields = {}) {
    super(message);
    this.name = 'LvsAttributesError';
    this.code = 'LVS_INVALID_ATTRIBUTES';
    this.reason = reason;
    this.local = true;
    if (fields.key !== undefined) this.key = fields.key;
    if (fields.limit !== undefined) this.limit = fields.limit;
    if (fields.actual !== undefined) this.actual = fields.actual;
  }
}

/**
 * Check participant token attributes against the server's bounds.
 *
 * @param {unknown} raw  undefined / null mean "none"
 * @returns {Record<string, string> | undefined}  a fresh plain object, or
 *          undefined when there are none
 * @throws {LvsAttributesError}
 */
export function validateParticipantAttributes(raw) {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LvsAttributesError('NOT_AN_OBJECT', 'attributes must be an object of string values');
  }
  const entries = Object.entries(raw);
  const { maxEntries, maxKeyBytes, maxTotalBytes } = PARTICIPANT_ATTRIBUTE_LIMITS;
  if (entries.length > maxEntries) {
    throw new LvsAttributesError('TOO_MANY_ENTRIES', `attributes may have at most ${maxEntries} entries`,
      { limit: maxEntries, actual: entries.length });
  }
  let total = 0;
  const out = {};
  for (const [key, value] of entries) {
    if (key === '' || CONTROL_CHARS_RE.test(key)) {
      throw new LvsAttributesError('INVALID_KEY', 'attribute keys must be non-empty and contain no control characters', { key });
    }
    const keyBytes = utf8Bytes(key);
    if (keyBytes > maxKeyBytes) {
      throw new LvsAttributesError('KEY_TOO_LONG', `attribute key exceeds ${maxKeyBytes} bytes`,
        { key, limit: maxKeyBytes, actual: keyBytes });
    }
    if (typeof value !== 'string') {
      throw new LvsAttributesError('VALUE_NOT_STRING', `attribute ${JSON.stringify(key.slice(0, 32))} must be a string`, { key });
    }
    total += keyBytes + utf8Bytes(value);
    if (total > maxTotalBytes) {
      throw new LvsAttributesError('TOO_LARGE',
        `attributes exceed ${maxTotalBytes} bytes in total (keys plus values, UTF-8)`, { key, limit: maxTotalBytes });
    }
    Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
  }
  return entries.length ? out : undefined;
}
