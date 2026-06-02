/**
 * Unit tests for src/auth/memberId.js — deterministic memberId derivation
 * (Wave 5 of the lvs-react migration; see
 * `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md`).
 *
 * Run: node test/auth/memberId.test.js
 */

'use strict';

const assert = require('assert');
const { deriveMemberId, MEMBER_NAMESPACE } = require('../../src/auth/memberId');

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ok — ${name}`);
  } catch (err) {
    console.error(`  FAIL — ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

async function testDeterministic() {
  const a = deriveMemberId('arn:test:1', 'user-alice');
  const b = deriveMemberId('arn:test:1', 'user-alice');
  assert.strictEqual(a, b, 'same inputs → same memberId');
}

async function testIsUuidV5Shape() {
  const m = deriveMemberId('arn:test:shape', 'user-x');
  // UUID v5: xxxxxxxx-xxxx-5xxx-yxxx-xxxxxxxxxxxx where y ∈ {8,9,a,b}.
  assert.match(m, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
}

async function testDistinctPerSession() {
  const m1 = deriveMemberId('arn:test:s1', 'user-alice');
  const m2 = deriveMemberId('arn:test:s2', 'user-alice');
  assert.notStrictEqual(m1, m2, 'same user, different session → different memberId');
}

async function testDistinctPerUser() {
  const m1 = deriveMemberId('arn:test:s', 'user-alice');
  const m2 = deriveMemberId('arn:test:s', 'user-bob');
  assert.notStrictEqual(m1, m2, 'same session, different user → different memberId');
}

async function testNullOnMissingInput() {
  assert.strictEqual(deriveMemberId(null, 'u'), null);
  assert.strictEqual(deriveMemberId('arn', null), null);
  assert.strictEqual(deriveMemberId('', 'u'), null);
  assert.strictEqual(deriveMemberId('arn', ''), null);
}

async function testNamespaceConstant() {
  // The MEMBER_NAMESPACE UUID is locked. Changing it would invalidate
  // every persisted memberId on every gateway. This test exists so the
  // suite fails loudly if someone regenerates it.
  assert.strictEqual(MEMBER_NAMESPACE, 'b6c1f0ec-6f0a-4f3a-a9e5-1e2d3c4b5a69');
}

async function main() {
  console.log('memberId — deterministic per-(session, user) seat key:');
  await runTest('deriveMemberId is deterministic for same inputs', testDeterministic);
  await runTest('output is a valid UUID v5', testIsUuidV5Shape);
  await runTest('distinct sessions → distinct memberIds for same user', testDistinctPerSession);
  await runTest('distinct users → distinct memberIds in same session', testDistinctPerUser);
  await runTest('null on missing/empty input', testNullOnMissingInput);
  await runTest('namespace UUID is locked', testNamespaceConstant);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
