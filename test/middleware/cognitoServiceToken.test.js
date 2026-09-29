/**
 * cognito-auth.js — the LVS_SERVICE_TOKEN path (OrgIQ, 2026-09-29).
 *
 * platform-api calls the session-lifecycle routes as a SERVICE instead of
 * forwarding its user's bearer. The token is env-configured; unset, nothing
 * about the Cognito path changes. Locked in here:
 *   - the configured token passes with no Cognito pool configured at all;
 *   - a wrong token, or any token with the var unset, falls to Cognito (401);
 *   - production does not change that (the service path is not a bypass).
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');

const MOD = '../../src/middleware/cognito-auth';
const KEYS = ['LVS_SERVICE_TOKEN', 'LVS_AUTH_BYPASS', 'COGNITO_USER_POOL_ID', 'NODE_ENV'];

function makeRes() {
  const res = { _status: null, _body: null };
  res.status = (code) => { res._status = code; return res; };
  res.json = (body) => { res._body = body; return res; };
  return res;
}

// cognitoAuth answers synchronously on every path except the JWKS verify,
// which is async; wait for either next() or a response.
function run(cognitoAuth, authorization) {
  return new Promise((resolve) => {
    const req = { path: '/', headers: authorization ? { authorization } : {} };
    const res = makeRes();
    const origJson = res.json;
    res.json = (body) => { origJson(body); resolve({ req, res, nextCalled: false }); return res; };
    cognitoAuth(req, res, () => resolve({ req, res, nextCalled: true }));
  });
}

describe('cognito-auth — LVS_SERVICE_TOKEN', () => {
  let saved;
  let cognitoAuth;

  beforeEach(() => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    for (const k of KEYS) delete process.env[k];
    process.env.NODE_ENV = 'test';
    delete require.cache[require.resolve(MOD)];
    cognitoAuth = require(MOD);
    cognitoAuth._resetJwksCache();
  });

  afterEach(() => {
    for (const k of KEYS) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });

  it('the configured service token passes as a service, with no Cognito pool configured', async () => {
    process.env.LVS_SERVICE_TOKEN = 'svc-secret-1';
    const { req, nextCalled } = await run(cognitoAuth, 'Bearer svc-secret-1');
    assert.strictEqual(nextCalled, true);
    assert.strictEqual(req.serviceCaller, true);
    assert.strictEqual(req.authMode, 'service');
    assert.strictEqual(req.cognitoSub, undefined);
  });

  it('passes in production too — it is a credential, not a bypass', async () => {
    process.env.NODE_ENV = 'production';
    process.env.LVS_SERVICE_TOKEN = 'svc-secret-1';
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    const { nextCalled } = await run(cognitoAuth, 'Bearer svc-secret-1');
    assert.strictEqual(nextCalled, true);
  });

  it('a wrong token falls through to Cognito and is refused', async () => {
    process.env.LVS_SERVICE_TOKEN = 'svc-secret-1';
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    // Not a JWT at all, so jose rejects it before any JWKS fetch.
    const { res, nextCalled } = await run(cognitoAuth, 'Bearer svc-secret-2');
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res._status, 401);
    assert.strictEqual(res._body.error, 'auth_failed');
  });

  it('unset → no token is a service token (the Cognito path is unchanged)', async () => {
    process.env.COGNITO_USER_POOL_ID = 'us-east-1_TESTPOOL';
    assert.strictEqual(cognitoAuth.isServiceToken(''), false);
    assert.strictEqual(cognitoAuth.isServiceToken('anything'), false);
    const { res } = await run(cognitoAuth, 'Bearer anything');
    assert.strictEqual(res._status, 401);
  });

  it('unset pool + wrong token is still a config error, not a pass', async () => {
    process.env.LVS_SERVICE_TOKEN = 'svc-secret-1';
    const { res, nextCalled } = await run(cognitoAuth, 'Bearer nope');
    assert.strictEqual(nextCalled, false);
    assert.strictEqual(res._status, 500);
  });

  it('ignores surrounding whitespace in the configured value', async () => {
    process.env.LVS_SERVICE_TOKEN = '  svc-secret-1\n';
    const { nextCalled } = await run(cognitoAuth, 'Bearer svc-secret-1');
    assert.strictEqual(nextCalled, true);
  });
});
