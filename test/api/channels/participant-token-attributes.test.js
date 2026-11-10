'use strict';
/**
 * Participant token attributes (AWS IVS CreateParticipantToken `attributes`).
 *
 *   - sign() carries a validated string map in the `attributes` claim and
 *     verify() hands it back; tokens without attributes carry no claim
 *   - bounds: string values only, 1 KB total (UTF-8 bytes of keys plus
 *     values), keys 1..128 bytes without control characters, 64 entries
 *   - POST /:arn/participant-tokens accepts `attributes`, returns them in the
 *     IVS envelope, and answers 400 for anything outside the bounds
 *
 * Run: node --test test/api/channels/participant-token-attributes.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  sign, verify, validateAttributes,
  ATTRIBUTES_MAX_TOTAL_BYTES, ATTRIBUTE_KEY_MAX_BYTES, ATTRIBUTES_MAX_ENTRIES,
} = require('../../../src/auth/participantTokens');
const participantTokensFactory = require('../../../src/api/channels/participantTokens');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/attrs';
const KEY = 'sk_attrs';

function mint(body) {
  const [auth, handler] = participantTokensFactory({
    channelStore: {
      async get(arn) { return arn === ARN ? { arn, streamKey: KEY } : null; },
      async resolveByKey(k) { return k === KEY ? { arn: ARN, streamKey: KEY } : null; },
    },
  });
  const req = { headers: { authorization: `Bearer ${KEY}` }, params: { arn: encodeURIComponent(ARN) }, body };
  const res = {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(o) { this.body = o; return this; },
  };
  return Promise.resolve(auth(req, res, () => handler(req, res))).then(() => res);
}

describe('participant token attributes', () => {
  it('sign carries the attributes claim and verify returns it', () => {
    const tok = sign({ arn: ARN, role: 'publisher', participantId: 'p1', attributes: { seat: 'host', avatar: 'https://x/a.png' } });
    const claims = verify(tok);
    assert.deepEqual(claims.attributes, { seat: 'host', avatar: 'https://x/a.png' });
  });

  it('a token without attributes has none (verify reports an empty map)', () => {
    const tok = sign({ arn: ARN, role: 'subscriber', participantId: 'p2' });
    const payload = JSON.parse(Buffer.from(tok.split('.')[1], 'base64url').toString('utf8'));
    assert.equal(payload.attributes, undefined);
    assert.deepEqual(verify(tok).attributes, {});
  });

  it('sign refuses attributes outside the bounds with INVALID_ATTRIBUTES', () => {
    assert.throws(() => sign({ arn: ARN, role: 'publisher', participantId: 'p', attributes: { n: 1 } }),
      (err) => err.code === 'INVALID_ATTRIBUTES');
  });

  it('validateAttributes enforces the documented bounds', () => {
    assert.equal(ATTRIBUTES_MAX_TOTAL_BYTES, 1024);
    assert.equal(ATTRIBUTE_KEY_MAX_BYTES, 128);
    assert.equal(ATTRIBUTES_MAX_ENTRIES, 64);
    assert.deepEqual(validateAttributes(undefined), { ok: true, attributes: undefined });
    assert.deepEqual(validateAttributes({}), { ok: true, attributes: undefined });
    assert.equal(validateAttributes('x').ok, false);
    assert.equal(validateAttributes(['a']).ok, false);
    assert.equal(validateAttributes({ a: 1 }).ok, false);
    assert.equal(validateAttributes({ a: null }).ok, false);
    assert.equal(validateAttributes({ '': 'v' }).ok, false);
    assert.equal(validateAttributes({ 'a\nb': 'v' }).ok, false);
    assert.equal(validateAttributes({ ['k'.repeat(129)]: 'v' }).ok, false);
    assert.equal(validateAttributes({ ['k'.repeat(128)]: 'v' }).ok, true);
    // Exactly 1024 bytes of key + value passes; one more byte fails.
    assert.equal(validateAttributes({ k: 'v'.repeat(1023) }).ok, true);
    assert.equal(validateAttributes({ k: 'v'.repeat(1024) }).ok, false);
    // Bytes, not characters: 'é' is two bytes in UTF-8.
    assert.equal(validateAttributes({ k: 'é'.repeat(511) }).ok, true);
    assert.equal(validateAttributes({ k: 'é'.repeat(512) }).ok, false);
    const many = {};
    for (let i = 0; i < 65; i += 1) many[`k${i}`] = '';
    assert.equal(validateAttributes(many).ok, false);
    delete many.k64;
    assert.equal(validateAttributes(many).ok, true);
  });

  it('a __proto__ key is an ordinary attribute, never a prototype change', () => {
    const parsed = JSON.parse('{"__proto__":"x","a":"b"}');
    const r = validateAttributes(parsed);
    assert.equal(r.ok, true);
    assert.equal(Object.getPrototypeOf(r.attributes), Object.prototype);
    assert.deepEqual(Object.keys(r.attributes).sort(), ['__proto__', 'a']);
  });

  it('the mint route returns attributes in the IVS envelope and puts them in the token', async () => {
    const res = await mint({ role: 'publisher', participantId: 'guest-1', attributes: { seat: 'guest' } });
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.participantToken.attributes, { seat: 'guest' });
    assert.deepEqual(verify(res.body.token).attributes, { seat: 'guest' });
  });

  it('the mint route returns an empty map when no attributes are given', async () => {
    const res = await mint({ role: 'subscriber' });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body.participantToken.attributes, {});
  });

  it('the mint route answers 400 for attributes outside the bounds', async () => {
    for (const attributes of [{ big: 'x'.repeat(2000) }, { n: 5 }, 'seat=host']) {
      const res = await mint({ role: 'publisher', attributes });
      assert.equal(res.statusCode, 400, JSON.stringify(attributes));
      assert.match(res.body.error, /attribute/);
    }
  });
});
