'use strict';
// OPS-10: production refuses to boot without JWT_KEYSET_MAC_SECRET.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { MIN_KEYSET_MAC_SECRET_LENGTH, assertKeysetMacSecret } = require('../../src/config/keysetMacSecret');

const GOOD = 'k'.repeat(MIN_KEYSET_MAC_SECRET_LENGTH);

describe('assertKeysetMacSecret', () => {
  it('production without the secret refuses to start, even with INSECURE_DEV_MODE', () => {
    assert.throws(() => assertKeysetMacSecret({ NODE_ENV: 'production' }, () => {}), /refusing to start/);
    assert.throws(() => assertKeysetMacSecret({ NODE_ENV: 'production', INSECURE_DEV_MODE: 'true' }, () => {}), /refusing to start/);
  });
  it('production with a short secret refuses to start', () => {
    assert.throws(() => assertKeysetMacSecret({ NODE_ENV: 'production', JWT_KEYSET_MAC_SECRET: 'short' }, () => {}), /shorter than/);
  });
  it('production with a good secret starts', () => {
    assert.equal(assertKeysetMacSecret({ NODE_ENV: 'production', JWT_KEYSET_MAC_SECRET: GOOD }, () => {}), null);
  });
  it('development warns and starts (the local social compose profile)', () => {
    const lines = [];
    const env = { NODE_ENV: 'development', INSECURE_DEV_MODE: 'true' };
    assert.match(assertKeysetMacSecret(env, (l) => lines.push(l)), /unset/);
    assert.equal(lines.length, 1);
    assert.match(assertKeysetMacSecret({ NODE_ENV: 'development' }, () => {}), /unset/);
  });
});
