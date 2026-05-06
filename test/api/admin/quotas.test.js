'use strict';
/**
 * Unit tests for src/api/admin/quotas.js handlers (hub task #2072).
 */

const assert = require('assert');
const { getQuotas, setQuotas } = require('../../../src/api/admin/quotas');

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeReq({ query = {}, body = {} } = {}) {
  return { headers: {}, query, body };
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(obj)   { this.body = obj; return this; },
  };
  return res;
}

function makeQuotaEnforcer(usage = { streams: 0 }) {
  return {
    getUsage: async () => usage,
    setAccountQuota: () => {},
  };
}

// ── Simple test runner ────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok - ${name}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    failed++;
  }
}

// ── Tests ─────────────────────────────────────────────────────────────────────

async function main() {
  console.log('quotas.js — getQuotas');

  await test('503 when quotaEnforcer is not available', async () => {
    const h = getQuotas({ quotaEnforcer: null });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 503);
  });

  await test('200 with usage for the default account when no query param', async () => {
    const usage = { streams: 3, viewers: 12 };
    let capturedAccount;
    const enforcer = {
      getUsage: async (acct) => { capturedAccount = acct; return usage; },
    };
    const h = getQuotas({ quotaEnforcer: enforcer });
    const res = makeRes();
    await h(makeReq({ query: {} }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.deepStrictEqual(res.body, usage);
    assert.strictEqual(capturedAccount, 'default');
  });

  await test('200 using the specified ?account= query parameter', async () => {
    let capturedAccount;
    const enforcer = {
      getUsage: async (acct) => { capturedAccount = acct; return { streams: 1 }; },
    };
    const h = getQuotas({ quotaEnforcer: enforcer });
    const res = makeRes();
    await h(makeReq({ query: { account: 'org-acme' } }), res);
    assert.strictEqual(capturedAccount, 'org-acme');
    assert.strictEqual(res.statusCode, 200);
  });

  await test('500 when quotaEnforcer.getUsage throws', async () => {
    const enforcer = { getUsage: async () => { throw new Error('db error'); } };
    const h = getQuotas({ quotaEnforcer: enforcer });
    const res = makeRes();
    await h(makeReq(), res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── setQuotas ───────────────────────────────────────────────────────────────

  console.log('quotas.js — setQuotas');

  await test('503 when quotaEnforcer is not available', async () => {
    const h = setQuotas({ quotaEnforcer: null });
    const res = makeRes();
    await h(makeReq({ body: { account: 'a', limits: {} } }), res);
    assert.strictEqual(res.statusCode, 503);
  });

  await test('400 when account is missing from body', async () => {
    const h = setQuotas({ quotaEnforcer: makeQuotaEnforcer() });
    const res = makeRes();
    await h(makeReq({ body: { limits: { MAX_CONCURRENT_STREAMS: 5 } } }), res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('400 when limits is missing from body', async () => {
    const h = setQuotas({ quotaEnforcer: makeQuotaEnforcer() });
    const res = makeRes();
    await h(makeReq({ body: { account: 'org-x' } }), res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('200 with ok + echoed account + limits on success', async () => {
    const limits = { MAX_CONCURRENT_STREAMS: 10 };
    let called = false;
    const enforcer = { setAccountQuota: () => { called = true; } };
    const h = setQuotas({ quotaEnforcer: enforcer });
    const res = makeRes();
    await h(makeReq({ body: { account: 'org-x', limits } }), res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.ok, true);
    assert.strictEqual(res.body.account, 'org-x');
    assert.deepStrictEqual(res.body.limits, limits);
    assert.ok(called, 'setAccountQuota should have been called');
  });

  await test('500 when setAccountQuota throws', async () => {
    const enforcer = { setAccountQuota: () => { throw new Error('persist error'); } };
    const h = setQuotas({ quotaEnforcer: enforcer });
    const res = makeRes();
    await h(makeReq({ body: { account: 'a', limits: {} } }), res);
    assert.strictEqual(res.statusCode, 500);
  });

  // ── Summary ─────────────────────────────────────────────────────────────────

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  } else {
    console.log(`\n${passed} passed`);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
