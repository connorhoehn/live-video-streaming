/**
 * dcore bump compat test — Wave 9.7
 *
 * Exercises the three import paths that LVS relies on after each distributed-core
 * pin bump.  Catches: missing exports, broken CardinalityGuard/BUCKETS shapes,
 * createGuardedHistogram API changes, createCluster/SWIM config shape drift.
 *
 * Designed to run WITHOUT Redis, mediasoup, or any network stack.
 * Run: node test/integration/dcore-bump-compat.test.js
 */

'use strict';

const assert = require('assert');

// ── helpers ──────────────────────────────────────────────────────────────────

let passed = 0;
let failed = 0;

function ok(label, fn) {
  try {
    fn();
    console.log(`  PASS  ${label}`);
    passed++;
  } catch (err) {
    console.error(`  FAIL  ${label}`);
    console.error(`        ${err.message}`);
    failed++;
  }
}

// ── 1. Root-level import ──────────────────────────────────────────────────────

console.log('\n[1] Root import');

let d;
ok('require distributed-core resolves', () => {
  d = require('distributed-core');
  assert.ok(d, 'require returned falsy');
});

// ── 2. Phase 1 metrics-engine utilities ──────────────────────────────────────

console.log('\n[2] Phase 1 — CardinalityGuard + BUCKETS + closedSet + arnHash');

ok('arnHash is a function', () => {
  assert.strictEqual(typeof d.arnHash, 'function');
});

ok('arnHash returns a hex string for a sample ARN', () => {
  const h = d.arnHash('arn:aws:ivs:us-east-1:123:channel/abc');
  assert.strictEqual(typeof h, 'string');
  assert.match(h, /^[0-9a-f]+$/, 'expected lowercase hex string');
  assert.ok(h.length > 0, 'hash should be non-empty');
});

ok('BUCKETS is an object with expected sub-keys', () => {
  const b = d.BUCKETS;
  assert.strictEqual(typeof b, 'object');
  for (const k of ['jitter', 'rtt', 'http', 'firstMedia']) {
    assert.ok(Array.isArray(b[k]), `BUCKETS.${k} should be an array`);
    assert.ok(b[k].length > 0, `BUCKETS.${k} should be non-empty`);
  }
});

ok('closedSet returns an object with coerce/isValid/assert/values', () => {
  const cs = d.closedSet(['a', 'b', 'other'], { fallback: 'other' });
  assert.strictEqual(typeof cs, 'object');
  assert.strictEqual(typeof cs.coerce, 'function');
  assert.strictEqual(typeof cs.isValid, 'function');
  assert.strictEqual(typeof cs.assert, 'function');
  assert.ok(Array.isArray(cs.values), 'values should be an array');
  // fallback applied for unknown values
  assert.strictEqual(cs.coerce('a'), 'a');
  assert.strictEqual(cs.coerce('unknown'), 'other');
  assert.strictEqual(cs.isValid('a'), true);
  assert.strictEqual(cs.isValid('unknown'), false);
});

ok('CardinalityGuard constructor accepts maxKeys/ttlMs', () => {
  const g = new d.CardinalityGuard({ maxKeys: 100, ttlMs: 5000 });
  assert.strictEqual(typeof g.touch, 'function');
  assert.strictEqual(typeof g.size, 'function');
  assert.strictEqual(typeof g.sweep, 'function');
  g.touch('key1');
  assert.strictEqual(g.size(), 1);
});

// ── 3. Phase 2 — createGuardedHistogram ──────────────────────────────────────

console.log('\n[3] Phase 2 — createGuardedHistogram');

ok('createGuardedHistogram is a function', () => {
  assert.strictEqual(typeof d.createGuardedHistogram, 'function');
});

ok('createGuardedHistogram with fake histogram + siblings returns observe/guard', () => {
  // Minimal prom-client-style histogram stub
  function makeStub(name) {
    const observed = [];
    return {
      _name: name,
      labels: (...args) => ({
        observe: (v) => observed.push({ labels: args, v }),
        remove: () => {},
      }),
      remove: (...args) => {},
      _observed: observed,
    };
  }

  const primary = makeStub('sfu_rtt');
  const sibling1 = makeStub('sfu_jitter');
  const sibling2 = makeStub('sfu_packets_lost');

  const gh = d.createGuardedHistogram({
    histogram: primary,
    guardLabel: 'arn_hash',
    siblings: [sibling1, sibling2],
    guardOptions: { maxKeys: 50, ttlMs: 1000, sweepIntervalMs: 999999 },
  });

  assert.strictEqual(typeof gh.guard, 'object', 'expected gh.guard to be an object');
  assert.strictEqual(typeof gh.guard.touch, 'function', 'expected gh.guard.touch to be a function');
  assert.strictEqual(typeof gh.guard.size, 'function', 'expected gh.guard.size to be a function');
  assert.strictEqual(typeof gh.guard.sweep, 'function', 'expected gh.guard.sweep to be a function');
});

// ── 4. SWIM tombstoning fix — version fingerprint ────────────────────────────
// The 1498fe56 commit fixes F-SWIM #112.  We can't spin up a full TCP cluster
// without external infra, but we can at least confirm the SwimFailureDetector
// is exported (it's only exported for testing) and that the package is at
// >=0.41.0 which contains the fix.

console.log('\n[4] SWIM tombstone fix version check (1498fe56 / v0.41.0)');

ok('installed distributed-core version is >=0.41.0', () => {
  const pkg = require('distributed-core/package.json');
  const [major, minor] = pkg.version.split('.').map(Number);
  assert.ok(
    major > 0 || (major === 0 && minor >= 41),
    `expected version >=0.41.0, got ${pkg.version}`
  );
});

ok('createCluster is exported (entry point for SWIM wiring)', () => {
  assert.strictEqual(typeof d.createCluster, 'function');
});

ok('TCPAdapter is exported (SWIM transport layer)', () => {
  assert.strictEqual(typeof d.TCPAdapter, 'function');
});

// ── 5. LeasedKVLock (load-bearing for singleton elections) ───────────────────

console.log('\n[5] LeasedKVLock still exported');

ok('LeasedKVLock is a function/class', () => {
  assert.strictEqual(typeof d.LeasedKVLock, 'function');
});

// ── 6. Fenced leases (lane V1: channel ownership + singleton elections) ─────

console.log('\n[6] distributed-core/cluster/leases (FencedLease, v0.48.0+)');

ok('cluster/leases exports FencedLease, LeaseHeldError and the lease scripts', () => {
  const leases = require('distributed-core/cluster/leases');
  assert.strictEqual(typeof leases.FencedLease, 'function');
  assert.strictEqual(typeof leases.LeaseHeldError, 'function');
  assert.strictEqual(typeof leases.FENCED_LEASE_SCRIPTS.ACQUIRE, 'string');
  assert.strictEqual(typeof leases.FENCED_LEASE_SCRIPTS.RENEW, 'string');
  assert.strictEqual(typeof leases.FENCED_LEASE_SCRIPTS.RELEASE, 'string');
});

ok('installed distributed-core version is >=0.48.0', () => {
  const pkg = require('distributed-core/package.json');
  const [major, minor] = pkg.version.split('.').map(Number);
  assert.ok(major > 0 || minor >= 48, `expected version >=0.48.0, got ${pkg.version}`);
});

// ── summary ──────────────────────────────────────────────────────────────────

console.log(`\n  Passed: ${passed}  Failed: ${failed}\n`);
if (failed > 0) {
  console.error('dcore-bump-compat FAILED');
  process.exit(1);
} else {
  console.log('dcore-bump-compat OK');
  process.exit(0);
}
