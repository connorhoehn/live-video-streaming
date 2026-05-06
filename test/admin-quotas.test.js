/**
 * Unit tests for src/api/admin/quotas.js — admin quota management endpoints.
 *
 * Tests cover:
 *   - GET /api/admin/quotas: retrieves usage for account, handles errors
 *   - PUT /api/admin/quotas: sets limits, validates body, handles missing deps
 *   - Error paths: missing quotaEnforcer (503), invalid body (400), enforcer errors (500)
 */

'use strict';

const assert = require('assert');
const { getQuotas, setQuotas } = require('../src/api/admin/quotas');

function makeReq({ query = {}, body = {} } = {}) {
  return { query, body };
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; }
  };
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`✔ ${name}`);
    return true;
  } catch (err) {
    console.error(`✘ ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack);
    return false;
  }
}

// ──────────────────────────────────────────────────────────────────────
// getQuotas tests
// ──────────────────────────────────────────────────────────────────────

async function testGetQuotasReturnsUsage() {
  const enforcer = {
    getUsage: async (account) => ({
      account,
      streams: { current: 5, limit: 10 },
      viewers: { 'arn:channel:1': { current: 50, limit: 100 } }
    })
  };

  const req = makeReq({ query: { account: 'test-acct' } });
  const res = makeRes();

  await getQuotas({ quotaEnforcer: enforcer })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.account, 'test-acct');
  assert.strictEqual(res.body.streams.current, 5);
  assert.strictEqual(res.body.streams.limit, 10);
}

async function testGetQuotasDefaultsToDefaultAccount() {
  const enforcer = {
    getUsage: async (account) => ({
      account,
      streams: { current: 0, limit: 5 }
    })
  };

  const req = makeReq({}); // no query.account
  const res = makeRes();

  await getQuotas({ quotaEnforcer: enforcer })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.account, 'default');
}

async function testGetQuotasReturns503WhenEnforcerMissing() {
  const req = makeReq();
  const res = makeRes();

  await getQuotas({})(req, res);

  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.error, 'Quota enforcer not available');
}

async function testGetQuotasHandlesEnforcerError() {
  const enforcer = {
    getUsage: async () => {
      throw new Error('Redis connection failed');
    }
  };

  const req = makeReq({ query: { account: 'test' } });
  const res = makeRes();

  await getQuotas({ quotaEnforcer: enforcer })(req, res);

  assert.strictEqual(res.statusCode, 500);
  assert.match(res.body.error, /Redis connection failed/);
}

// ──────────────────────────────────────────────────────────────────────
// setQuotas tests
// ──────────────────────────────────────────────────────────────────────

async function testSetQuotasUpdatesLimits() {
  const calls = [];
  const enforcer = {
    setAccountQuota: (account, limits) => {
      calls.push({ account, limits });
    }
  };

  const req = makeReq({
    body: {
      account: 'premium-tier',
      limits: {
        MAX_CONCURRENT_STREAMS: 50,
        MAX_VIEWERS_PER_CHANNEL: 1000
      }
    }
  });
  const res = makeRes();

  await setQuotas({ quotaEnforcer: enforcer })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.ok, true);
  assert.strictEqual(res.body.account, 'premium-tier');
  assert.strictEqual(res.body.limits.MAX_CONCURRENT_STREAMS, 50);
  assert.strictEqual(res.body.limits.MAX_VIEWERS_PER_CHANNEL, 1000);

  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].account, 'premium-tier');
  assert.strictEqual(calls[0].limits.MAX_CONCURRENT_STREAMS, 50);
}

async function testSetQuotasReturns400WhenAccountMissing() {
  const enforcer = {
    setAccountQuota: () => {}
  };

  const req = makeReq({
    body: { limits: { MAX_CONCURRENT_STREAMS: 10 } }
    // account missing
  });
  const res = makeRes();

  await setQuotas({ quotaEnforcer: enforcer })(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /account and limits required/);
}

async function testSetQuotasReturns400WhenLimitsMissing() {
  const enforcer = {
    setAccountQuota: () => {}
  };

  const req = makeReq({
    body: { account: 'test' }
    // limits missing
  });
  const res = makeRes();

  await setQuotas({ quotaEnforcer: enforcer })(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /account and limits required/);
}

async function testSetQuotasReturns400WhenBodyMissing() {
  const enforcer = {
    setAccountQuota: () => {}
  };

  const req = makeReq({}); // no body
  const res = makeRes();

  await setQuotas({ quotaEnforcer: enforcer })(req, res);

  assert.strictEqual(res.statusCode, 400);
  assert.match(res.body.error, /account and limits required/);
}

async function testSetQuotasReturns503WhenEnforcerMissing() {
  const req = makeReq({
    body: {
      account: 'test',
      limits: { MAX_CONCURRENT_STREAMS: 5 }
    }
  });
  const res = makeRes();

  await setQuotas({})(req, res);

  assert.strictEqual(res.statusCode, 503);
  assert.strictEqual(res.body.error, 'Quota enforcer not available');
}

async function testSetQuotasHandlesEnforcerError() {
  const enforcer = {
    setAccountQuota: () => {
      throw new Error('Persistence layer unavailable');
    }
  };

  const req = makeReq({
    body: {
      account: 'test',
      limits: { MAX_CONCURRENT_STREAMS: 5 }
    }
  });
  const res = makeRes();

  await setQuotas({ quotaEnforcer: enforcer })(req, res);

  assert.strictEqual(res.statusCode, 500);
  assert.match(res.body.error, /Persistence layer unavailable/);
}

async function testSetQuotasAcceptsPartialLimits() {
  const calls = [];
  const enforcer = {
    setAccountQuota: (account, limits) => {
      calls.push({ account, limits });
    }
  };

  const req = makeReq({
    body: {
      account: 'test',
      limits: { MAX_CONCURRENT_STREAMS: 10 }
      // MAX_VIEWERS_PER_CHANNEL not provided
    }
  });
  const res = makeRes();

  await setQuotas({ quotaEnforcer: enforcer })(req, res);

  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].limits.MAX_CONCURRENT_STREAMS, 10);
  assert.strictEqual(calls[0].limits.MAX_VIEWERS_PER_CHANNEL, undefined);
}

// ──────────────────────────────────────────────────────────────────────
// Runner
// ──────────────────────────────────────────────────────────────────────

(async () => {
  const tests = [
    // getQuotas
    ['getQuotas returns usage for specified account', testGetQuotasReturnsUsage],
    ['getQuotas defaults to "default" account', testGetQuotasDefaultsToDefaultAccount],
    ['getQuotas returns 503 when enforcer missing', testGetQuotasReturns503WhenEnforcerMissing],
    ['getQuotas handles enforcer errors with 500', testGetQuotasHandlesEnforcerError],

    // setQuotas
    ['setQuotas updates account limits', testSetQuotasUpdatesLimits],
    ['setQuotas returns 400 when account missing', testSetQuotasReturns400WhenAccountMissing],
    ['setQuotas returns 400 when limits missing', testSetQuotasReturns400WhenLimitsMissing],
    ['setQuotas returns 400 when body missing', testSetQuotasReturns400WhenBodyMissing],
    ['setQuotas returns 503 when enforcer missing', testSetQuotasReturns503WhenEnforcerMissing],
    ['setQuotas handles enforcer errors with 500', testSetQuotasHandlesEnforcerError],
    ['setQuotas accepts partial limits', testSetQuotasAcceptsPartialLimits]
  ];

  let passed = 0;
  for (const [name, fn] of tests) {
    if (await runTest(name, fn)) passed++;
  }

  console.log(`\n${passed}/${tests.length} tests passed`);
  process.exit(passed === tests.length ? 0 : 1);
})();
