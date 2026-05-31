/**
 * Test: hub#1231 — atomic CHECK-AND-INCR for per-channel viewer quota.
 *
 * Validates that tryIncrementViewers prevents over-admission at the cap,
 * matches the spec's `if INCR > limit, DECR + return -1 else return v`
 * contract, and handles EVALSHA NOSCRIPT recovery transparently.
 *
 * Distinct from quota-enforcer.test.js (mock has no eval, on the known-
 * failure list per MEMORY.md) — this file ships its own Lua-aware mock so
 * the new admission path is actually exercised, not stubbed out.
 */

const assert = require('assert');
const QuotaEnforcer = require('../src/services/quotaEnforcer');

// ----------------------------------------------------------------------
// Lua-aware mock Redis client. Supports the subset QuotaEnforcer touches:
//   incr / decr / get / set / expire / eval / evalSha / script.
// Executes Lua scripts via a minimal interpreter that handles the exact
// shape used by INCR_WITH_TTL_LUA, DECR_WITH_FLOOR_LUA, and CHECK_INCR_WITH_TTL_LUA.
// ----------------------------------------------------------------------

function makeLuaAwareRedis({ initialData = {}, evalShaMode = 'cached' } = {}) {
  const data = { ...initialData };
  const ttls = {};
  // Map of SHA → script source. The mock's `evalSha` will throw a NOSCRIPT-
  // style error when called with an unknown SHA, mirroring real Redis.
  const scriptCache = new Map();

  // --- Lua bodies the mock recognizes (matched by structural fingerprints,
  // not exact-string equality — keeps the mock from brittle-coupling to the
  // production source's whitespace). The match keys mirror the three real
  // scripts in quotaEnforcer.js.

  function execLua(script, keys, args) {
    const key = keys[0];
    if (script.includes("redis.call('INCR'") && script.includes("ARGV[1]) then") && script.includes("'DECR'") && script.includes('return -1')) {
      // CHECK_INCR_WITH_TTL_LUA: INCR; if > limit, DECR + return -1; else EXPIRE + return v
      const limit = parseInt(args[0], 10);
      const ttl = parseInt(args[1], 10);
      const prev = parseInt(data[key], 10) || 0;
      const next = prev + 1;
      if (next > limit) {
        // Rollback inside the script.
        return -1;
      }
      data[key] = String(next);
      ttls[key] = ttl;
      return next;
    }
    if (script.includes("redis.call('INCR'") && script.includes("'EXPIRE'") && script.includes('return v')) {
      // INCR_WITH_TTL_LUA: INCR + EXPIRE
      const ttl = parseInt(args[0], 10);
      const prev = parseInt(data[key], 10) || 0;
      const next = prev + 1;
      data[key] = String(next);
      ttls[key] = ttl;
      return next;
    }
    if (script.includes("redis.call('DECR'") && script.includes('< 0 then') && script.includes("'SET'")) {
      // DECR_WITH_FLOOR_LUA: DECR; if < 0 SET 0 return 0; else return v
      const prev = parseInt(data[key], 10) || 0;
      const next = prev - 1;
      if (next < 0) {
        data[key] = '0';
        return 0;
      }
      data[key] = String(next);
      return next;
    }
    throw new Error('mock: unrecognized Lua script: ' + script.slice(0, 60));
  }

  return {
    connected: true,
    _data: data,
    _ttls: ttls,
    _scriptCache: scriptCache,
    client: {
      async get(k) { return data[k] || null; },
      async set(k, v) { data[k] = String(v); return 'OK'; },
      async incr(k) {
        const v = (parseInt(data[k], 10) || 0) + 1; data[k] = String(v); return v;
      },
      async decr(k) {
        const v = (parseInt(data[k], 10) || 0) - 1; data[k] = String(v); return v;
      },
      async expire(k, sec) { ttls[k] = sec; return 1; },
      async keys(pattern) {
        const allKeys = Object.keys(data);
        if (pattern.endsWith('*')) {
          const prefix = pattern.slice(0, -1);
          return allKeys.filter(k => k.startsWith(prefix));
        }
        return allKeys.filter(k => k === pattern);
      },
      // node-redis v5 style: eval(script, { keys, arguments })
      async eval(script, opts) {
        // Real Redis loads-as-side-effect on EVAL — mirror that so a
        // subsequent EVALSHA succeeds. Computed lazily by SHA helper below.
        const crypto = require('crypto');
        const sha = crypto.createHash('sha1').update(script).digest('hex');
        scriptCache.set(sha, script);
        return execLua(script, opts.keys, opts.arguments);
      },
      // node-redis v5 style: evalSha(sha, { keys, arguments })
      async evalSha(sha, opts) {
        if (evalShaMode === 'never-cached') {
          // Simulate a failover that flushed Redis's script cache — force
          // every EVALSHA to NOSCRIPT, so the helper must fall back to EVAL.
          const err = new Error('NOSCRIPT No matching script. Please use EVAL.');
          throw err;
        }
        const script = scriptCache.get(sha);
        if (!script) {
          const err = new Error('NOSCRIPT No matching script. Please use EVAL.');
          throw err;
        }
        return execLua(script, opts.keys, opts.arguments);
      }
    }
  };
}

// ----------------------------------------------------------------------
// Tests
// ----------------------------------------------------------------------

async function testRejectsAtCap() {
  console.log('🔍 hub#1231: tryIncrementViewers rejects once at cap');
  const arn = 'arn:test:cap';
  const limit = 3;
  // Counter pre-seeded so we hit the cap on the 3rd admission.
  const redis = makeLuaAwareRedis();
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // 3 admits succeed, counter walks 1 → 2 → 3.
  for (let i = 1; i <= 3; i++) {
    const r = await enforcer.tryIncrementViewers(arn, limit);
    assert.strictEqual(r.admitted, true, `admit #${i} should succeed`);
    assert.strictEqual(r.current, i, `admit #${i} counter`);
  }

  // 4th admission rejects without bumping the counter.
  const r4 = await enforcer.tryIncrementViewers(arn, limit);
  assert.strictEqual(r4.admitted, false, '4th admit must reject');
  assert.strictEqual(r4.limit, limit);

  // Counter sits at exactly the cap — Lua rolled the surplus back.
  const final = await redis.client.get(`quota:viewers:${arn}`);
  assert.strictEqual(final, '3', `counter must be at cap, got ${final}`);

  console.log('✅ rejects at cap, counter at exactly limit');
}

async function testConcurrentBurstAtCap() {
  console.log('🔍 hub#1231: 2000 concurrent admissions at cap=500 → final ≤500');
  const arn = 'arn:test:burst';
  const cap = 500;
  const concurrency = 2000;
  const redis = makeLuaAwareRedis();
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // Even with a single-threaded mock, this verifies the script's INCR-then-
  // DECR-on-overshoot contract holds for every admission attempt — the
  // counter must never observe a transient value above the cap that lingers.
  const results = await Promise.all(
    Array.from({ length: concurrency }, () => enforcer.tryIncrementViewers(arn, cap))
  );
  const admitted = results.filter(r => r.admitted).length;
  const rejected = results.filter(r => !r.admitted).length;
  assert.strictEqual(admitted, cap, `must admit exactly ${cap}, got ${admitted}`);
  assert.strictEqual(rejected, concurrency - cap, `must reject the rest, got ${rejected}`);
  const final = await redis.client.get(`quota:viewers:${arn}`);
  assert.strictEqual(parseInt(final, 10), cap, `final counter must be ${cap}, got ${final}`);

  console.log(`✅ admitted=${admitted}, rejected=${rejected}, final=${final}`);
}

async function testDecrementsBackToZero() {
  console.log('🔍 hub#1231: 200 admits + 200 decrements → counter == 0');
  const arn = 'arn:test:churn';
  const cap = 250;
  const redis = makeLuaAwareRedis();
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  for (let i = 0; i < 200; i++) {
    const r = await enforcer.tryIncrementViewers(arn, cap);
    assert.strictEqual(r.admitted, true, `iter ${i} admit`);
  }
  for (let i = 0; i < 200; i++) {
    await enforcer.decrementViewers(arn);
  }
  const final = await redis.client.get(`quota:viewers:${arn}`);
  assert.strictEqual(final, '0', `counter must drain to 0, got ${final}`);

  console.log('✅ counter drains to 0 cleanly');
}

async function testFailOpenOnRedisDown() {
  console.log('🔍 hub#1231: redis disconnected → admit fail-open');
  const arn = 'arn:test:redis-down';
  const redis = makeLuaAwareRedis();
  redis.connected = false;
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  const r = await enforcer.tryIncrementViewers(arn, 10);
  assert.strictEqual(r.admitted, true, 'must fail-open when Redis is down');
  assert.strictEqual(r.error, 'redis-unavailable');

  console.log('✅ fail-open admit when Redis disconnected');
}

async function testUnlimitedShortCircuit() {
  console.log('🔍 hub#1231: limit <= 0 short-circuits to unlimited admit');
  const arn = 'arn:test:unlimited';
  const redis = makeLuaAwareRedis();
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  const r0 = await enforcer.tryIncrementViewers(arn, 0);
  assert.strictEqual(r0.admitted, true);
  const rNeg = await enforcer.tryIncrementViewers(arn, -1);
  assert.strictEqual(rNeg.admitted, true);

  // Counter is untouched — the script never ran (we short-circuited).
  const stored = await redis.client.get(`quota:viewers:${arn}`);
  assert.strictEqual(stored, null);

  console.log('✅ limit=0 short-circuits, counter untouched');
}

async function testEvalShaNoScriptRecovery() {
  console.log('🔍 hub#1231: EVALSHA NOSCRIPT → falls back to EVAL transparently');
  const arn = 'arn:test:noscript';
  const cap = 5;
  // Force every EVALSHA to throw NOSCRIPT — mimics a failover that flushed
  // Redis's script cache. EVAL fallback should load the script + execute.
  const redis = makeLuaAwareRedis({ evalShaMode: 'never-cached' });
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  // Three admits in a row should each transparently fall back to EVAL.
  for (let i = 1; i <= 3; i++) {
    const r = await enforcer.tryIncrementViewers(arn, cap);
    assert.strictEqual(r.admitted, true, `noscript-fallback admit #${i} succeeded`);
    assert.strictEqual(r.current, i);
  }
  const stored = await redis.client.get(`quota:viewers:${arn}`);
  assert.strictEqual(stored, '3', 'EVAL fallback applied increments correctly');

  console.log('✅ NOSCRIPT recovery via EVAL fallback works');
}

async function testCleanupAuditFalseFlagOnReject() {
  console.log('🔍 hub#1231: reject path does NOT set _viewerIncremented sentinel');
  // This mirrors the WHEP handler's audit-C2 invariant: when the atomic
  // gate rejects, we must NOT mark the viewer as counted, otherwise the
  // cleanup hook will issue a spurious decrement and drift the counter
  // negative-then-floored over churn. Verified by inspecting the rejection
  // result shape — the handler's branch keys on admission.admitted.
  const arn = 'arn:test:audit-c2';
  const cap = 2;
  const redis = makeLuaAwareRedis();
  const enforcer = new QuotaEnforcer({ redisMesh: redis });

  await enforcer.tryIncrementViewers(arn, cap); // 1
  await enforcer.tryIncrementViewers(arn, cap); // 2
  const reject = await enforcer.tryIncrementViewers(arn, cap); // would be 3 → reject
  assert.strictEqual(reject.admitted, false);
  assert.strictEqual(reject.current, cap);
  assert.strictEqual(reject.limit, cap);
  // Even though we attempted 3 admissions, the counter must reflect only
  // the 2 that were actually granted.
  const stored = await redis.client.get(`quota:viewers:${arn}`);
  assert.strictEqual(stored, String(cap));

  console.log('✅ reject is a true no-op on the counter (audit-C2 holds)');
}

async function main() {
  await testRejectsAtCap();
  await testConcurrentBurstAtCap();
  await testDecrementsBackToZero();
  await testFailOpenOnRedisDown();
  await testUnlimitedShortCircuit();
  await testEvalShaNoScriptRecovery();
  await testCleanupAuditFalseFlagOnReject();
  console.log('\n✅ All hub#1231 quota-viewer-over-admission tests passed');
}

main().catch(err => {
  console.error('❌ test failure:', err);
  process.exit(1);
});
