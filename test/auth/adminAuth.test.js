/**
 * Unit tests for src/auth/adminAuth.js.
 *
 * adminAuth is the shared Bearer-token middleware mounted on every admin-
 * gated route (admin/quotas, cleanup, disconnect, channels, diagnose, keys,
 * participant-reap, channels/chatTokens, channels/timedMetadata, …). A
 * regression in this 45-LOC module simultaneously compromises auth across
 * ~10 surfaces. The strict "500-on-misconfig" posture (loud-fail rather
 * than silent allow) is what makes the contract operator-friendly — that
 * branch is the most important to lock in.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');

describe('auth/adminAuth', () => {
  let savedToken;
  let adminAuthMod;
  let adminAuth;
  let isAuthorized;

  beforeEach(() => {
    savedToken = process.env.ADMIN_TOKEN;
    delete process.env.ADMIN_TOKEN;
    delete require.cache[require.resolve('../../src/auth/adminAuth')];
    adminAuthMod = require('../../src/auth/adminAuth');
    adminAuth = adminAuthMod;
    isAuthorized = adminAuthMod.isAuthorized;
  });

  afterEach(() => {
    if (savedToken === undefined) {
      delete process.env.ADMIN_TOKEN;
    } else {
      process.env.ADMIN_TOKEN = savedToken;
    }
  });

  function makeRes() {
    const res = { _status: null, _body: null };
    res.status = (code) => { res._status = code; return res; };
    res.json = (body) => { res._body = body; return res; };
    return res;
  }

  describe('middleware — misconfiguration (500, loud-fail)', () => {
    it('returns 500 with explanatory error when ADMIN_TOKEN is unset', () => {
      delete process.env.ADMIN_TOKEN;
      const req = { headers: { authorization: 'Bearer anything' } };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 500);
      assert.deepStrictEqual(res._body, { error: 'server misconfigured: ADMIN_TOKEN unset' });
      assert.strictEqual(nextCalled, false, 'next() must NOT be called on misconfig');
    });

    it('returns 500 when ADMIN_TOKEN is empty string', () => {
      process.env.ADMIN_TOKEN = '';
      const req = { headers: { authorization: 'Bearer x' } };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 500, 'empty string is falsy → misconfig');
      assert.strictEqual(nextCalled, false);
    });
  });

  describe('middleware — authorization checks', () => {
    beforeEach(() => { process.env.ADMIN_TOKEN = 'secret-123'; });

    it('returns 401 when Authorization header is absent entirely', () => {
      const req = { headers: {} };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 401);
      assert.deepStrictEqual(res._body, { error: 'admin token required' });
      assert.strictEqual(nextCalled, false);
    });

    it('returns 401 for a non-Bearer scheme (e.g. Basic)', () => {
      const req = { headers: { authorization: 'Basic dXNlcjpwYXNz' } };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 401);
      assert.strictEqual(nextCalled, false);
    });

    it('returns 401 for Bearer with no token after the scheme', () => {
      // "Bearer" alone — the regex requires \s+(.+) so no match.
      const req = { headers: { authorization: 'Bearer' } };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 401);
      assert.strictEqual(nextCalled, false);
    });

    it('returns 401 for Bearer with a mismatched token', () => {
      const req = { headers: { authorization: 'Bearer wrong-token' } };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(res._status, 401);
      assert.strictEqual(nextCalled, false);
    });

    it('calls next() exactly once with no argument on matching Bearer token', () => {
      const req = { headers: { authorization: 'Bearer secret-123' } };
      const res = makeRes();
      let nextCallCount = 0;
      let nextArg = 'sentinel';
      adminAuth(req, res, (arg) => { nextCallCount++; nextArg = arg; });
      assert.strictEqual(nextCallCount, 1, 'next called exactly once');
      assert.strictEqual(nextArg, undefined, 'next called with no error arg');
      assert.strictEqual(res._status, null, 'no response status set on success');
      assert.strictEqual(res._body, null, 'no response body sent on success');
    });

    it('accepts uppercase BEARER scheme (case-insensitive match)', () => {
      const req = { headers: { authorization: 'BEARER secret-123' } };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true);
    });

    it('accepts lowercase bearer scheme (case-insensitive match)', () => {
      const req = { headers: { authorization: 'bearer secret-123' } };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true);
    });

    it('tolerates trailing whitespace around the captured token (trim applied)', () => {
      const req = { headers: { authorization: 'Bearer   secret-123   ' } };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, true, 'trim() tolerates surrounding spaces');
    });

    it('rejects a token whose internal whitespace differs from ADMIN_TOKEN', () => {
      // The regex /^Bearer\s+(.+)$/ greedy-captures the rest of the line;
      // .trim() strips edges only, so "secret 123" !== "secret-123".
      const req = { headers: { authorization: 'Bearer secret 123' } };
      const res = makeRes();
      let nextCalled = false;
      adminAuth(req, res, () => { nextCalled = true; });
      assert.strictEqual(nextCalled, false);
      assert.strictEqual(res._status, 401);
    });

    it('treats a missing headers.authorization key as the empty-string fallback', () => {
      // `(req.headers.authorization || '')` keeps the regex from throwing on
      // undefined. The empty string fails the match → 401.
      const req = { headers: {} }; // no authorization key
      const res = makeRes();
      adminAuth(req, res, () => {});
      assert.strictEqual(res._status, 401);
    });
  });

  describe('isAuthorized boolean helper', () => {
    it('returns false when ADMIN_TOKEN is unset, regardless of header', () => {
      delete process.env.ADMIN_TOKEN;
      assert.strictEqual(isAuthorized({ headers: { authorization: 'Bearer secret' } }), false);
    });

    it('returns false when ADMIN_TOKEN is empty string', () => {
      process.env.ADMIN_TOKEN = '';
      assert.strictEqual(isAuthorized({ headers: { authorization: 'Bearer secret' } }), false);
    });

    it('returns false when Authorization header is absent', () => {
      process.env.ADMIN_TOKEN = 'secret';
      assert.strictEqual(isAuthorized({ headers: {} }), false);
    });

    it('returns false on Bearer token mismatch', () => {
      process.env.ADMIN_TOKEN = 'secret';
      assert.strictEqual(isAuthorized({ headers: { authorization: 'Bearer wrong' } }), false);
    });

    it('returns true on Bearer token exact match', () => {
      process.env.ADMIN_TOKEN = 'secret';
      assert.strictEqual(isAuthorized({ headers: { authorization: 'Bearer secret' } }), true);
    });

    it('accepts BEARER / bearer (case-insensitive scheme)', () => {
      process.env.ADMIN_TOKEN = 'secret';
      assert.strictEqual(isAuthorized({ headers: { authorization: 'BEARER secret' } }), true);
      assert.strictEqual(isAuthorized({ headers: { authorization: 'bearer secret' } }), true);
    });

    it('returns false on non-Bearer scheme', () => {
      process.env.ADMIN_TOKEN = 'secret';
      assert.strictEqual(isAuthorized({ headers: { authorization: 'Basic secret' } }), false);
    });

    it('trims surrounding whitespace around the captured token', () => {
      process.env.ADMIN_TOKEN = 'secret';
      assert.strictEqual(isAuthorized({ headers: { authorization: 'Bearer  secret  ' } }), true);
    });

    it('returns false on undefined Authorization header (empty-string fallback)', () => {
      process.env.ADMIN_TOKEN = 'secret';
      assert.strictEqual(isAuthorized({ headers: {} }), false);
    });

    it('returns a boolean — not a truthy non-boolean — on the match path', () => {
      process.env.ADMIN_TOKEN = 'secret';
      // Source wraps with Boolean(...) — verify type, not just truthiness.
      assert.strictEqual(isAuthorized({ headers: { authorization: 'Bearer secret' } }), true);
      assert.strictEqual(typeof isAuthorized({ headers: { authorization: 'Bearer secret' } }), 'boolean');
      assert.strictEqual(typeof isAuthorized({ headers: { authorization: 'Bearer nope' } }), 'boolean');
    });
  });

  describe('module exports', () => {
    it('default export is the adminAuth middleware function', () => {
      assert.strictEqual(typeof adminAuthMod, 'function');
      assert.strictEqual(adminAuthMod.length, 3, 'middleware signature is (req, res, next)');
    });

    it('exposes a named .adminAuth export pointing to the same function', () => {
      assert.strictEqual(adminAuthMod.adminAuth, adminAuthMod, 'named export aliases default');
    });

    it('exposes a named .isAuthorized boolean helper', () => {
      assert.strictEqual(typeof adminAuthMod.isAuthorized, 'function');
      assert.strictEqual(adminAuthMod.isAuthorized.length, 1, 'isAuthorized signature is (req)');
    });
  });
});
