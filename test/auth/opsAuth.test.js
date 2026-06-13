/**
 * Unit tests for src/auth/opsAuth.js — two-tier token separation (Wave 7).
 *
 * opsAuth gates operational mutations (channel delete, drain, key rotation, …).
 * It accepts OPS_TOKEN when set, falls back to ADMIN_TOKEN (with a deprecation
 * warning) when OPS_TOKEN is unset, and returns 500 when both are unset.
 *
 * Test matrix:
 *   1. misconfiguration → 500 (both tokens unset)
 *   2. OPS_TOKEN set, correct token → 200 (next called)
 *   3. OPS_TOKEN set, wrong token → 401
 *   4. OPS_TOKEN set, ADMIN_TOKEN presented → 401 (not a fallback when OPS_TOKEN is set)
 *   5. OPS_TOKEN unset, ADMIN_TOKEN set, ADMIN_TOKEN presented → next called (fallback, deprecation warn)
 *   6. OPS_TOKEN unset, ADMIN_TOKEN set, wrong token → 401
 *   7. Missing Authorization header → 401
 *   8. Non-Bearer scheme → 401
 *   9. isOpsAuthorized boolean helper — various cases
 *  10. module exports shape
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');

describe('auth/opsAuth', () => {
  let savedOpsToken;
  let savedAdminToken;
  let opsAuthMod;
  let opsAuth;
  let isOpsAuthorized;

  beforeEach(() => {
    savedOpsToken = process.env.OPS_TOKEN;
    savedAdminToken = process.env.ADMIN_TOKEN;
    delete process.env.OPS_TOKEN;
    delete process.env.ADMIN_TOKEN;
    // Fresh require on each test to pick up env changes.
    delete require.cache[require.resolve('../../src/auth/opsAuth')];
    opsAuthMod = require('../../src/auth/opsAuth');
    opsAuth = opsAuthMod;
    isOpsAuthorized = opsAuthMod.isOpsAuthorized;
  });

  afterEach(() => {
    if (savedOpsToken === undefined) delete process.env.OPS_TOKEN;
    else process.env.OPS_TOKEN = savedOpsToken;

    if (savedAdminToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = savedAdminToken;

    delete require.cache[require.resolve('../../src/auth/opsAuth')];
  });

  function makeRes() {
    const res = { _status: null, _body: null };
    res.status = (code) => { res._status = code; return res; };
    res.json = (body) => { res._body = body; return res; };
    res.type = () => res; // satisfy express type() calls if used
    res.send = (body) => { res._body = body; return res; };
    return res;
  }

  function makeReq(authorization) {
    return { headers: authorization ? { authorization } : {}, path: '/test', method: 'POST' };
  }

  // ── Misconfiguration (500) ──────────────────────────────────────────────────

  describe('misconfiguration — both tokens unset → 500', () => {
    it('returns 500 when both OPS_TOKEN and ADMIN_TOKEN are unset', () => {
      delete process.env.OPS_TOKEN;
      delete process.env.ADMIN_TOKEN;
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('Bearer anything'), res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 500);
      assert.ok(res._body && res._body.error, 'response has error field');
      assert.ok(
        res._body.error.includes('OPS_TOKEN') || res._body.error.includes('misconfigured'),
        `error message should mention OPS_TOKEN or misconfigured, got: ${res._body.error}`
      );
      assert.strictEqual(nextCalled, false);
    });

    it('returns 500 when OPS_TOKEN is empty string and ADMIN_TOKEN is unset', () => {
      process.env.OPS_TOKEN = '';
      delete process.env.ADMIN_TOKEN;
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('Bearer anything'), res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 500);
      assert.strictEqual(nextCalled, false);
    });
  });

  // ── OPS_TOKEN set, normal cases ─────────────────────────────────────────────

  describe('OPS_TOKEN set', () => {
    beforeEach(() => {
      process.env.OPS_TOKEN = 'ops-secret-xyz';
      process.env.ADMIN_TOKEN = 'admin-secret-abc';
    });

    it('calls next() when OPS_TOKEN is presented', () => {
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('Bearer ops-secret-xyz'), res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true);
      assert.strictEqual(res._status, null, 'no response on success');
    });

    it('returns 401 for wrong token', () => {
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('Bearer wrong-token'), res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 401);
      assert.strictEqual(nextCalled, false);
    });

    it('returns 401 when ADMIN_TOKEN is presented but OPS_TOKEN is set (no downgrade)', () => {
      // When OPS_TOKEN is set, presenting ADMIN_TOKEN must NOT pass — a leaked
      // ADMIN_TOKEN must not grant write access when OPS_TOKEN is configured.
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('Bearer admin-secret-abc'), res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 401,
        'ADMIN_TOKEN should not pass opsAuth when OPS_TOKEN is configured');
      assert.strictEqual(nextCalled, false);
    });

    it('returns 401 when no Authorization header is present', () => {
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq(), res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 401);
      assert.strictEqual(nextCalled, false);
    });

    it('returns 401 for non-Bearer scheme (e.g. Basic)', () => {
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('Basic dXNlcjpwYXNz'), res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 401);
      assert.strictEqual(nextCalled, false);
    });

    it('accepts case-insensitive BEARER scheme', () => {
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('BEARER ops-secret-xyz'), res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true);
    });

    it('trims surrounding whitespace around token', () => {
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('Bearer   ops-secret-xyz   '), res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true);
    });
  });

  // ── OPS_TOKEN unset — ADMIN_TOKEN fallback ──────────────────────────────────

  describe('OPS_TOKEN unset — ADMIN_TOKEN fallback (backward-compat)', () => {
    beforeEach(() => {
      delete process.env.OPS_TOKEN;
      process.env.ADMIN_TOKEN = 'admin-only-secret';
    });

    it('calls next() when ADMIN_TOKEN is presented (fallback path)', () => {
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('Bearer admin-only-secret'), res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true,
        'fallback to ADMIN_TOKEN must pass when OPS_TOKEN is not set');
      assert.strictEqual(res._status, null, 'no error response on successful fallback');
    });

    it('returns 401 when wrong token is presented on the fallback path', () => {
      const res = makeRes();
      let nextCalled = false;
      opsAuth(makeReq('Bearer wrong-token'), res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 401);
      assert.strictEqual(nextCalled, false);
    });
  });

  // ── isOpsAuthorized boolean helper ──────────────────────────────────────────

  describe('isOpsAuthorized boolean helper', () => {
    it('returns false when both tokens are unset (misconfiguration)', () => {
      delete process.env.OPS_TOKEN;
      delete process.env.ADMIN_TOKEN;
      assert.strictEqual(isOpsAuthorized(makeReq('Bearer anything')), false);
    });

    it('returns true when OPS_TOKEN matches', () => {
      process.env.OPS_TOKEN = 'ops-tok';
      process.env.ADMIN_TOKEN = 'admin-tok';
      assert.strictEqual(isOpsAuthorized(makeReq('Bearer ops-tok')), true);
    });

    it('returns false when OPS_TOKEN is set but ADMIN_TOKEN is presented', () => {
      process.env.OPS_TOKEN = 'ops-tok';
      process.env.ADMIN_TOKEN = 'admin-tok';
      assert.strictEqual(isOpsAuthorized(makeReq('Bearer admin-tok')), false,
        'ADMIN_TOKEN must not pass isOpsAuthorized when OPS_TOKEN is configured');
    });

    it('returns true when OPS_TOKEN unset and ADMIN_TOKEN matches (fallback)', () => {
      delete process.env.OPS_TOKEN;
      process.env.ADMIN_TOKEN = 'admin-tok';
      assert.strictEqual(isOpsAuthorized(makeReq('Bearer admin-tok')), true);
    });

    it('returns false when both set but presented token matches neither', () => {
      process.env.OPS_TOKEN = 'ops-tok';
      process.env.ADMIN_TOKEN = 'admin-tok';
      assert.strictEqual(isOpsAuthorized(makeReq('Bearer other-tok')), false);
    });

    it('returns false when Authorization header is absent', () => {
      process.env.OPS_TOKEN = 'ops-tok';
      assert.strictEqual(isOpsAuthorized(makeReq()), false);
    });

    it('returns a boolean type, not a truthy non-boolean', () => {
      process.env.OPS_TOKEN = 'tok';
      const result = isOpsAuthorized(makeReq('Bearer tok'));
      assert.strictEqual(typeof result, 'boolean');
      assert.strictEqual(result, true);
    });
  });

  // ── adminAuth route still accepts ADMIN_TOKEN (regression guard) ───────────

  describe('adminAuth read-only route not affected by opsAuth change', () => {
    it('GET /debug/state still accepts ADMIN_TOKEN via adminAuth', () => {
      process.env.ADMIN_TOKEN = 'admin-only';
      delete process.env.OPS_TOKEN;

      delete require.cache[require.resolve('../../src/auth/adminAuth')];
      const adminAuth = require('../../src/auth/adminAuth');

      const res = makeRes();
      let nextCalled = false;
      adminAuth(makeReq('Bearer admin-only'), res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true, 'adminAuth must still accept ADMIN_TOKEN');
    });

    it('GET /debug/state rejects with 401 when token is absent', () => {
      process.env.ADMIN_TOKEN = 'admin-only';

      delete require.cache[require.resolve('../../src/auth/adminAuth')];
      const adminAuth = require('../../src/auth/adminAuth');

      const res = makeRes();
      adminAuth(makeReq(), res, () => {});
      assert.strictEqual(res._status, 401);
    });

    it('adminAuth rejects OPS_TOKEN (tokens are strictly separated when both set)', () => {
      process.env.ADMIN_TOKEN = 'admin-tok';
      process.env.OPS_TOKEN = 'ops-tok';

      delete require.cache[require.resolve('../../src/auth/adminAuth')];
      const adminAuth = require('../../src/auth/adminAuth');

      const res = makeRes();
      let nextCalled = false;
      adminAuth(makeReq('Bearer ops-tok'), res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, false,
        'adminAuth must NOT accept OPS_TOKEN — tokens are strictly separated');
      assert.strictEqual(res._status, 401);
    });
  });

  // ── module exports shape ────────────────────────────────────────────────────

  describe('module exports', () => {
    it('default export is the opsAuth middleware (arity 3)', () => {
      assert.strictEqual(typeof opsAuthMod, 'function');
      assert.strictEqual(opsAuthMod.length, 3, 'middleware arity must be (req, res, next)');
    });

    it('exposes named .opsAuth pointing to the same function', () => {
      assert.strictEqual(opsAuthMod.opsAuth, opsAuthMod);
    });

    it('exposes named .isOpsAuthorized boolean helper (arity 1)', () => {
      assert.strictEqual(typeof opsAuthMod.isOpsAuthorized, 'function');
      assert.strictEqual(opsAuthMod.isOpsAuthorized.length, 1);
    });
  });
});
