// Participant token attributes are checked against the server's bounds
// (src/auth/participantAttributes.js) before anything is sent: 1024 UTF-8
// bytes of keys plus values, keys of 1..128 bytes without control
// characters, at most 64 entries, string values.
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  validateParticipantAttributes,
  LvsAttributesError,
  PARTICIPANT_ATTRIBUTE_LIMITS,
} from '../src/index.js';

const refusedWith = (reason) => (err) => err instanceof LvsAttributesError
  && err.code === 'LVS_INVALID_ATTRIBUTES' && err.reason === reason && err.local === true;

test('the limits are the server\'s', () => {
  assert.deepEqual({ ...PARTICIPANT_ATTRIBUTE_LIMITS }, { maxTotalBytes: 1024, maxKeyBytes: 128, maxEntries: 64 });
  assert.ok(Object.isFrozen(PARTICIPANT_ATTRIBUTE_LIMITS));
});

test('none, null and an empty map mean no attributes; a valid map comes back as a copy', () => {
  assert.equal(validateParticipantAttributes(undefined), undefined);
  assert.equal(validateParticipantAttributes(null), undefined);
  assert.equal(validateParticipantAttributes({}), undefined);
  const input = { seat: 'guest', team: 'blue' };
  const out = validateParticipantAttributes(input);
  assert.deepEqual(out, input);
  assert.notEqual(out, input);
});

test('the total is counted in UTF-8 bytes of keys plus values: exactly 1024 passes, 1025 does not', () => {
  // 'k' (1 byte) + 1023 bytes of value.
  assert.ok(validateParticipantAttributes({ k: 'x'.repeat(1023) }));
  assert.throws(() => validateParticipantAttributes({ k: 'x'.repeat(1024) }), refusedWith('TOO_LARGE'));
  // 'é' is two bytes: 511 of them plus 'k' is 1023 bytes, 512 is 1025.
  assert.ok(validateParticipantAttributes({ k: 'é'.repeat(511) }));
  assert.throws(() => validateParticipantAttributes({ k: 'é'.repeat(512) }), refusedWith('TOO_LARGE'));
  // Spread over several entries.
  const many = {};
  for (let i = 0; i < 8; i += 1) many[`k${i}`] = 'v'.repeat(126); // 8 * (2 + 126) = 1024
  assert.ok(validateParticipantAttributes(many));
  many.k8 = '';
  assert.throws(() => validateParticipantAttributes(many), refusedWith('TOO_LARGE'));
});

test('keys: 128 bytes pass, 129 do not; empty keys and control characters are refused', () => {
  assert.ok(validateParticipantAttributes({ ['a'.repeat(128)]: '' }));
  assert.throws(() => validateParticipantAttributes({ ['a'.repeat(129)]: '' }), (err) => refusedWith('KEY_TOO_LONG')(err)
    && err.limit === 128 && err.actual === 129);
  assert.throws(() => validateParticipantAttributes({ ['é'.repeat(65)]: '' }), refusedWith('KEY_TOO_LONG'));
  assert.throws(() => validateParticipantAttributes({ '': 'x' }), refusedWith('INVALID_KEY'));
  assert.throws(() => validateParticipantAttributes({ 'a\nb': 'x' }), (err) => refusedWith('INVALID_KEY')(err) && err.key === 'a\nb');
  assert.throws(() => validateParticipantAttributes({ 'a\u007fb': 'x' }), refusedWith('INVALID_KEY'));
});

test('64 entries pass, 65 do not', () => {
  const ok = {};
  for (let i = 0; i < 64; i += 1) ok[`k${i}`] = '';
  assert.ok(validateParticipantAttributes(ok));
  ok.k64 = '';
  assert.throws(() => validateParticipantAttributes(ok), (err) => refusedWith('TOO_MANY_ENTRIES')(err) && err.actual === 65);
});

test('values must be strings; the map must be a plain object', () => {
  assert.throws(() => validateParticipantAttributes({ n: 5 }), (err) => refusedWith('VALUE_NOT_STRING')(err) && err.key === 'n');
  assert.throws(() => validateParticipantAttributes({ o: { nested: 'x' } }), refusedWith('VALUE_NOT_STRING'));
  assert.throws(() => validateParticipantAttributes(['a']), refusedWith('NOT_AN_OBJECT'));
  assert.throws(() => validateParticipantAttributes('seat=guest'), refusedWith('NOT_AN_OBJECT'));
});

test('a __proto__ key is kept as data, not as the prototype', () => {
  const raw = JSON.parse('{"__proto__":"x","seat":"guest"}');
  const out = validateParticipantAttributes(raw);
  assert.equal(Object.getPrototypeOf(out), Object.prototype);
  assert.deepEqual(Object.keys(out), ['__proto__', 'seat']);
  assert.equal(JSON.stringify(out), '{"__proto__":"x","seat":"guest"}');
});
