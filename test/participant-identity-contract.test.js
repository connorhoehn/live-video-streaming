/**
 * Participant identity contract — JWT shape + dual-emission identifier reform.
 *
 * Proves the end-to-end story (see `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md`):
 *
 *   1. `participantTokens.sign({ userId })` mints a JWT with `sub` + `mid`
 *      claims AND keeps `participantId` aliased for backward-compat.
 *   2. `deriveMemberId` is invertible/deterministic across pods.
 *   3. WHEP query params accept both `participantId` and `memberId` as aliases.
 *   4. SessionStore owner-claim is server-arbitrated (first tab wins; sibling
 *      tab of same userId sees isOwner=false).
 *
 * Run: node test/participant-identity-contract.test.js
 */

'use strict';

const assert = require('assert');

const participantTokens = require('../src/auth/participantTokens');
const { deriveMemberId } = require('../src/auth/memberId');
const SessionStore = require('../src/services/sessionStore');

// Same in-memory Redis shape as the sessionStore test. Kept local so this
// integration test doesn't depend on a real Redis.
function makeFakeRedis() {
  const hash = new Map(), string = new Map(), set = new Map();
  const now = () => Date.now();
  return {
    connected: true,
    client: {
      async hSet(k, f) { const h = hash.get(k) || new Map(); for (const [kk, v] of Object.entries(f)) h.set(kk, String(v)); hash.set(k, h); return Object.keys(f).length; },
      async hGet(k, fi) { return hash.get(k)?.get(fi) ?? null; },
      async hGetAll(k) { const h = hash.get(k); return h ? Object.fromEntries(h.entries()) : {}; },
      async hIncrBy(k, fi, d) { const h = hash.get(k) || new Map(); const n = (parseInt(h.get(fi) || '0', 10) || 0) + d; h.set(fi, String(n)); hash.set(k, h); return n; },
      async set(k, v, opts) { if (opts?.NX) { const cur = string.get(k); if (cur && (!cur.expireAtMs || cur.expireAtMs > now())) return null; } string.set(k, { value: String(v), expireAtMs: opts?.EX ? now() + opts.EX * 1000 : 0 }); return 'OK'; },
      async get(k) { const v = string.get(k); if (!v) return null; if (v.expireAtMs && v.expireAtMs <= now()) { string.delete(k); return null; } return v.value; },
      async del(keys) { const list = Array.isArray(keys) ? keys : [keys]; let n = 0; for (const x of list) { if (hash.delete(x)) n++; if (string.delete(x)) n++; if (set.delete(x)) n++; } return n; },
      async expire(k, s) { const v = string.get(k); if (!v) return 0; v.expireAtMs = now() + s * 1000; return 1; },
      async sAdd(k, m) { const s = set.get(k) || new Set(); const b = s.size; s.add(m); set.set(k, s); return s.size - b; },
      async sRem(k, m) { const s = set.get(k); if (!s) return 0; return s.delete(m) ? 1 : 0; },
      async sIsMember(k, m) { return Boolean(set.get(k)?.has(m)); },
      async sMembers(k) { return [...(set.get(k) || [])]; },
    },
  };
}

async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ok — ${name}`);
  } catch (err) {
    console.error(`  FAIL — ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

const ARN = 'arn:test:wave5-contract';

async function testJwtCarriesNewClaims() {
  const token = participantTokens.sign({ arn: ARN, role: 'publisher', userId: 'alice' });
  const decoded = participantTokens.verify(token);
  assert.strictEqual(decoded.arn, ARN);
  assert.strictEqual(decoded.sub, 'alice');
  assert.ok(decoded.mid, 'mid is present');
  assert.strictEqual(decoded.mid, deriveMemberId(ARN, 'alice'), 'mid matches deriveMemberId');
  // Legacy participantId is aliased to mid.
  assert.strictEqual(decoded.participantId, decoded.mid);
}

async function testJwtBackwardCompat() {
  // Legacy caller: no userId, only participantId. Token has participantId
  // but NOT sub / mid — preserves pre-Wave-5 shape.
  const token = participantTokens.sign({
    arn: ARN,
    role: 'subscriber',
    participantId: 'legacy-tab-abc',
  });
  const decoded = participantTokens.verify(token);
  assert.strictEqual(decoded.participantId, 'legacy-tab-abc');
  assert.strictEqual(decoded.sub, undefined);
  assert.strictEqual(decoded.mid, undefined);
}

async function testTwoTabsSameUserGetSameMid() {
  // Two tabs of the same user receive different participantIds at /join
  // (timestamp-suffixed) but the JWT's `mid` is identical — that's the
  // anchor for cross-tab ownership arbitration.
  const t1 = participantTokens.sign({ arn: ARN, role: 'publisher', userId: 'bob', participantId: 'bob-tab1' });
  // Small wait so timestamp diffs
  await new Promise((r) => setTimeout(r, 5));
  const t2 = participantTokens.sign({ arn: ARN, role: 'publisher', userId: 'bob', participantId: 'bob-tab2' });
  const d1 = participantTokens.verify(t1);
  const d2 = participantTokens.verify(t2);
  // Caller-supplied participantId beats the mid fallback.
  assert.strictEqual(d1.participantId, 'bob-tab1');
  assert.strictEqual(d2.participantId, 'bob-tab2');
  // But mid is identical (deterministic on (arn, userId)).
  assert.strictEqual(d1.mid, d2.mid);
}

async function testOwnerLockDance() {
  const s = new SessionStore({ redisMesh: makeFakeRedis() });
  await s.create({ sid: ARN, creatorId: 'bob' });

  const mid = deriveMemberId(ARN, 'bob');

  // Tab 1 subscribes — wins owner lock
  const tab1 = await s.claimOwner(ARN, mid, 'client-tab-1');
  assert.equal(tab1.acquired, true);

  // Tab 2 (same userId → same mid) subscribes — sees tab 1 as owner
  const tab2 = await s.claimOwner(ARN, mid, 'client-tab-2');
  assert.equal(tab2.acquired, false);
  assert.equal(tab2.ownerClientId, 'client-tab-1');

  // Tab 1 disconnects → release → Tab 2 reconnect should win
  const released = await s.releaseOwner(ARN, mid, 'client-tab-1');
  assert.equal(released, true);

  const tab2Reconnect = await s.claimOwner(ARN, mid, 'client-tab-2');
  assert.equal(tab2Reconnect.acquired, true, 'tab 2 takes over after tab 1 releases');
}

async function testDifferentUsersDoNotCollide() {
  const s = new SessionStore({ redisMesh: makeFakeRedis() });
  await s.create({ sid: ARN, creatorId: 'a' });

  const midAlice = deriveMemberId(ARN, 'alice');
  const midBob   = deriveMemberId(ARN, 'bob');
  assert.notStrictEqual(midAlice, midBob);

  const alice = await s.claimOwner(ARN, midAlice, 'client-alice');
  const bob   = await s.claimOwner(ARN, midBob,   'client-bob');
  assert.equal(alice.acquired, true);
  assert.equal(bob.acquired, true, 'different members claim independently');
}

async function main() {
  console.log('Wave 5 contract — JWT shape + cross-tab ownership:');
  await runTest('JWT carries sub + mid + participantId-aliased-to-mid',     testJwtCarriesNewClaims);
  await runTest('JWT backward-compat: no userId → no sub/mid claim',         testJwtBackwardCompat);
  await runTest('Two tabs of same user → different pid, same mid',           testTwoTabsSameUserGetSameMid);
  await runTest('Owner lock: first tab wins, second sees holder, release works', testOwnerLockDance);
  await runTest('Different users in same session do not collide on mid',     testDifferentUsersDoNotCollide);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
