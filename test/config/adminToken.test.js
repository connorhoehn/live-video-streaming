'use strict';
// A guessable ADMIN_TOKEN ('admin', the old dashboard default, or anything
// short) refuses to boot unless INSECURE_DEV_MODE=true outside production.
const { describe, it } = require('node:test');
const assert = require('assert');
const { MIN_ADMIN_TOKEN_LENGTH, adminTokenWeakness, assertAdminTokenStrong } = require('../../src/config/adminToken');

const STRONG = 'x'.repeat(MIN_ADMIN_TOKEN_LENGTH);

describe('adminTokenWeakness', () => {
  it("flags the literal 'admin' and short tokens", () => {
    assert.match(adminTokenWeakness('admin'), /literal 'admin'/);
    assert.match(adminTokenWeakness(' Admin '), /literal 'admin'/);
    assert.match(adminTokenWeakness('x'.repeat(MIN_ADMIN_TOKEN_LENGTH - 1)), /shorter than/);
  });
  it('accepts a long token and leaves an unset one to the routes (they answer 500)', () => {
    assert.strictEqual(adminTokenWeakness(STRONG), null);
    assert.strictEqual(adminTokenWeakness(undefined), null);
    assert.strictEqual(adminTokenWeakness(''), null);
  });
});

describe('assertAdminTokenStrong', () => {
  it("refuses 'admin' and a short token without the dev flag", () => {
    assert.throws(() => assertAdminTokenStrong({ ADMIN_TOKEN: 'admin' }), /refusing to start/);
    assert.throws(() => assertAdminTokenStrong({ ADMIN_TOKEN: 'short-token' }), /refusing to start/);
  });
  it('refuses a weak token in production even with the dev flag', () => {
    assert.throws(() => assertAdminTokenStrong({ ADMIN_TOKEN: 'admin', INSECURE_DEV_MODE: 'true', NODE_ENV: 'production' }), /refusing to start/);
  });
  it('lets a weak token through under INSECURE_DEV_MODE outside production, with a warning', () => {
    const lines = [];
    const why = assertAdminTokenStrong({ ADMIN_TOKEN: 'admin', INSECURE_DEV_MODE: 'true', NODE_ENV: 'development' }, (l) => lines.push(l));
    assert.match(why, /literal 'admin'/);
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /INSECURE_DEV_MODE/);
  });
  it('a strong or unset token passes silently', () => {
    const lines = [];
    assert.strictEqual(assertAdminTokenStrong({ ADMIN_TOKEN: STRONG }, (l) => lines.push(l)), null);
    assert.strictEqual(assertAdminTokenStrong({}, (l) => lines.push(l)), null);
    assert.deepStrictEqual(lines, []);
  });
});
