'use strict';
/**
 * Token handling fails closed (security review round 2, 2026-11-07).
 *
 *   - ADMIN_TOKEN no longer works as a wildcard *stage token* (verifyAny →
 *     arn '*') in production; it stays an operator credential on HTTP routes.
 *   - adminAuth / opsAuth compare in constant time.
 *   - ?token= on HLS/WHEP playback is off unless
 *     LVS_LEGACY_QUERY_TOKEN_ENABLED=true; recording media keep their
 *     playback-token query path (a <video src> cannot send headers).
 *
 * Run: node --test test/auth/token-hardening.test.js
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const ADMIN = 'token-hardening-admin';
const saved = {};

beforeEach(() => {
  for (const k of ['ADMIN_TOKEN', 'OPS_TOKEN', 'NODE_ENV', 'INSECURE_DEV_MODE', 'LVS_LEGACY_QUERY_TOKEN_ENABLED']) saved[k] = process.env[k];
  process.env.ADMIN_TOKEN = ADMIN;
  delete process.env.OPS_TOKEN;
  delete process.env.LVS_LEGACY_QUERY_TOKEN_ENABLED;
  delete require.cache[require.resolve('../../src/config/flags')];
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
  delete require.cache[require.resolve('../../src/config/flags')];
});

function req(token, extra = {}) {
  return { headers: token ? { authorization: `Bearer ${token}` } : {}, params: {}, query: {}, ...extra };
}
function res() {
  const r = { statusCode: 200, body: null };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  return r;
}

describe('ADMIN_TOKEN stage-token wildcard', () => {
  it('is refused in production', () => {
    process.env.NODE_ENV = 'production';
    const { verifyAny } = require('../../src/auth/bearerAuth');
    assert.throws(() => verifyAny(ADMIN));
  });

  it('is refused outside production too without INSECURE_DEV_MODE', () => {
    process.env.NODE_ENV = 'development';
    delete process.env.INSECURE_DEV_MODE;
    const { verifyAny } = require('../../src/auth/bearerAuth');
    assert.throws(() => verifyAny(ADMIN));
  });

  it('works under INSECURE_DEV_MODE (local dev hangouts)', () => {
    process.env.NODE_ENV = 'development';
    process.env.INSECURE_DEV_MODE = 'true';
    const { verifyAny } = require('../../src/auth/bearerAuth');
    assert.equal(verifyAny(ADMIN).arn, '*');
  });

  it('the admin token stays an operator credential on HTTP routes in production', async () => {
    process.env.NODE_ENV = 'production';
    const bearerAuth = require('../../src/auth/bearerAuth');
    const mw = bearerAuth({ resolveByKey: async () => null })({ allowJwt: true });
    const r = req(ADMIN, { params: { arn: encodeURIComponent('arn:x') } });
    let passed = false;
    await mw(r, res(), () => { passed = true; });
    assert.equal(passed, true);
    assert.equal(r.authMode, 'admin');
  });
});

describe('constant-time comparisons', () => {
  let calls = 0;
  const real = crypto.timingSafeEqual;
  beforeEach(() => { calls = 0; crypto.timingSafeEqual = (a, b) => { calls += 1; return real(a, b); }; });
  afterEach(() => { crypto.timingSafeEqual = real; });

  it('adminAuth uses timingSafeEqual and still matches exactly', () => {
    const adminAuth = require('../../src/auth/adminAuth');
    assert.equal(adminAuth.isAuthorized(req(ADMIN)), true);
    assert.equal(adminAuth.isAuthorized(req(`${ADMIN}x`)), false);
    assert.equal(adminAuth.isAuthorized(req('short')), false);
    assert.ok(calls >= 3);
    const r = res();
    let passed = false;
    adminAuth(req('wrong'), r, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(r.statusCode, 401);
  });

  it('opsAuth uses timingSafeEqual and still matches exactly', () => {
    process.env.OPS_TOKEN = 'ops-secret';
    const opsAuth = require('../../src/auth/opsAuth');
    let passed = false;
    opsAuth(req('ops-secret'), res(), () => { passed = true; });
    assert.equal(passed, true);
    const r = res();
    passed = false;
    opsAuth(req('ops-secreT'), r, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(r.statusCode, 401);
    assert.equal(opsAuth.isOpsAuthorized(req('ops-secret')), true);
    assert.ok(calls >= 3);
  });
});

describe('query-string tokens', () => {
  it('LVS_LEGACY_QUERY_TOKEN_ENABLED defaults to false', () => {
    assert.equal(require('../../src/config/flags').LVS_LEGACY_QUERY_TOKEN_ENABLED, false);
  });

  it('a private channel refuses ?token= on HLS/WHEP by default', async () => {
    const { generatePlaybackToken } = require('../../src/auth/playbackAuth');
    delete require.cache[require.resolve('../../src/auth/playbackAuth')];
    const playbackAuth = require('../../src/auth/playbackAuth');
    const arn = 'arn:aws:ivs:us-east-1:0:channel/q';
    const mw = playbackAuth({ channelStore: { get: async () => ({ arn, type: 'PRIVATE' }), resolveByKey: async () => null } });
    const r = res();
    let passed = false;
    await mw(req(null, { params: { arn: encodeURIComponent(arn) }, query: { token: generatePlaybackToken(arn) } }), r, () => { passed = true; });
    assert.equal(passed, false);
    assert.equal(r.statusCode, 401);
  });

  it('recording media still take a playback token in ?token=', async () => {
    const { generatePlaybackToken } = require('../../src/auth/playbackAuth');
    const { channelAuth } = require('../../src/auth/channelAuth');
    const arn = 'arn:aws:ivs:us-east-1:0:channel/q';
    const mw = channelAuth({ resolveByKey: async () => null }, { playback: true, queryToken: true });
    let passed = false;
    await mw(req(null, { params: { arn: encodeURIComponent(arn) }, query: { token: generatePlaybackToken(arn) } }), res(), () => { passed = true; });
    assert.equal(passed, true);
  });
});
