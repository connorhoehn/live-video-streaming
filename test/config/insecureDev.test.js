'use strict';
const { describe, it, beforeEach } = require('node:test');
const assert = require('assert');
const {
  insecureDevMode, assertDevShortcutAllowed, announceInsecureDevMode, resetInsecureDevModeAnnouncement,
} = require('../../src/config/insecureDev');

describe('insecureDevMode', () => {
  it('needs the flag', () => {
    assert.strictEqual(insecureDevMode({ NODE_ENV: 'development' }), false);
    assert.strictEqual(insecureDevMode({ INSECURE_DEV_MODE: 'false' }), false);
    assert.strictEqual(insecureDevMode({ INSECURE_DEV_MODE: '1' }), false);
  });
  it('accepts a trimmed, case-insensitive true', () => {
    assert.strictEqual(insecureDevMode({ INSECURE_DEV_MODE: ' TRUE ', NODE_ENV: 'development' }), true);
    assert.strictEqual(insecureDevMode({ INSECURE_DEV_MODE: 'true', NODE_ENV: 'test' }), true);
  });
  it('is never on in production', () => {
    assert.strictEqual(insecureDevMode({ INSECURE_DEV_MODE: 'true', NODE_ENV: 'production' }), false);
  });
});

describe('assertDevShortcutAllowed', () => {
  it('passes when the shortcut is unset or off', () => {
    assertDevShortcutAllowed('X', {});
    assertDevShortcutAllowed('X', { X: 'false', NODE_ENV: 'production' });
  });
  it('throws without the flag', () => {
    assert.throws(() => assertDevShortcutAllowed('X', { X: 'true', NODE_ENV: 'development' }),
      /X=true requires INSECURE_DEV_MODE=true \(local development only\)/);
    assert.throws(() => assertDevShortcutAllowed('X', { X: '1' }), /requires INSECURE_DEV_MODE=true/);
  });
  it('throws in production even with the flag', () => {
    assert.throws(() => assertDevShortcutAllowed('X', { X: 'true', INSECURE_DEV_MODE: 'true', NODE_ENV: 'production' }),
      /X=true is not allowed in production/);
  });
  it('passes with the flag outside production', () => {
    assertDevShortcutAllowed('X', { X: 'true', INSECURE_DEV_MODE: 'true', NODE_ENV: 'development' });
  });
});

describe('announceInsecureDevMode', () => {
  beforeEach(() => resetInsecureDevModeAnnouncement());
  it('logs once when on, returns the mode', () => {
    const lines = [];
    const env = { INSECURE_DEV_MODE: 'true', NODE_ENV: 'development' };
    assert.strictEqual(announceInsecureDevMode(env, (l) => lines.push(l)), true);
    announceInsecureDevMode(env, (l) => lines.push(l));
    assert.strictEqual(lines.length, 1);
    assert.match(lines[0], /INSECURE_DEV_MODE/);
  });
  it('is silent when off', () => {
    const lines = [];
    assert.strictEqual(announceInsecureDevMode({ NODE_ENV: 'development' }, (l) => lines.push(l)), false);
    assert.strictEqual(lines.length, 0);
  });
});
