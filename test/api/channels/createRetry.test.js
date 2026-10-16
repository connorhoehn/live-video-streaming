'use strict';
/**
 * Unit tests for src/api/channels/createRetry.js (hub#997).
 *
 * Covers the transient-error classifier + the retry-with-jitter
 * wrapper. No Redis, no router — pure helper.
 */

const assert = require('assert');
const { isTransient, createWithRetry } = require('../../../src/api/channels/createRetry');

function makeStore(behaviors) {
  // behaviors: array of either Error instances (to throw) or values (to resolve).
  // Each create() call shifts one entry.
  return {
    calls: 0,
    create() {
      this.calls++;
      const next = behaviors.shift();
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next);
    }
  };
}

function err(codeOrMsg) {
  const e = new Error(typeof codeOrMsg === 'string' ? codeOrMsg : 'transient');
  if (typeof codeOrMsg !== 'string') e.code = codeOrMsg.code;
  return e;
}

(async () => {
  console.log('createRetry.js — hub#997 retry-with-jitter');

  // ── isTransient classifier ──────────────────────────────────────────────
  {
    // Recognized errno codes — all true.
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'ENOTFOUND', 'EPIPE']) {
      assert.strictEqual(isTransient(err({ code })), true, `code=${code} should be transient`);
    }
    // err.cause.code also unwrapped.
    const wrapped = new Error('wrapped');
    wrapped.cause = { code: 'ECONNRESET' };
    assert.strictEqual(isTransient(wrapped), true, 'cause.code should be unwrapped');

    // Message-based matches.
    assert.strictEqual(isTransient(new Error('Connection is closed')), true);
    assert.strictEqual(isTransient(new Error('Socket closed unexpectedly')), true);
    assert.strictEqual(isTransient(new Error('The client is closed')), true);

    // Non-transient errors — false.
    // 'Redis not connected' fails fast (712e5b1): the store was never up, so
    // retrying inside one request only adds latency.
    assert.strictEqual(isTransient(new Error('Redis not connected')), false);
    assert.strictEqual(isTransient(new Error('validation: name required')), false);
    assert.strictEqual(isTransient(new Error('admin token missing')), false);
    const enoent = new Error('file gone'); enoent.code = 'ENOENT';
    assert.strictEqual(isTransient(enoent), false);

    // Defensive — null/undefined.
    assert.strictEqual(isTransient(null), false);
    assert.strictEqual(isTransient(undefined), false);

    console.log('  ✓ isTransient classifies errno codes, wrapped causes, and message text');
  }

  // ── Happy path: succeeds first try, store called exactly once ──────────
  {
    const store = makeStore([{ arn: 'arn:test:ch/1' }]);
    let slept = 0;
    const out = await createWithRetry(store, { name: 'x' }, {
      sleep: (ms) => { slept += ms; return Promise.resolve(); }
    });
    assert.deepStrictEqual(out, { arn: 'arn:test:ch/1' });
    assert.strictEqual(store.calls, 1, 'no retry on success');
    assert.strictEqual(slept, 0, 'no sleep on success');
    console.log('  ✓ success on first attempt — no retry, no sleep');
  }

  // ── Transient then success: retries, then returns ──────────────────────
  {
    const store = makeStore([
      err({ code: 'ECONNRESET' }),
      err({ code: 'ECONNRESET' }),
      { arn: 'arn:test:ch/2' }
    ]);
    const retries = [];
    let slept = 0;
    const out = await createWithRetry(store, { name: 'y' }, {
      sleep: (ms) => { slept += ms; return Promise.resolve(); },
      rng: () => 0.5, // deterministic — center of jitter band
      onRetry: (attempt, ms, e) => retries.push({ attempt, ms, msg: e.message })
    });
    assert.deepStrictEqual(out, { arn: 'arn:test:ch/2' });
    assert.strictEqual(store.calls, 3, 'two retries then success');
    assert.strictEqual(retries.length, 2, 'onRetry fired twice');
    assert.strictEqual(retries[0].attempt, 1);
    assert.strictEqual(retries[1].attempt, 2);
    // rng=0.5 → multiplier = 0.8 + 0.5*0.4 = 1.0; backoffs[0]=50ms, [1]=100ms
    assert.strictEqual(slept, 150, 'jitter centered at base = 50+100 = 150ms');
    console.log('  ✓ transient → transient → success with onRetry hook + sleep');
  }

  // ── Non-transient error: throws immediately, no retries ────────────────
  {
    const store = makeStore([new Error('validation: name required')]);
    let slept = 0;
    await assert.rejects(
      createWithRetry(store, { name: '' }, {
        sleep: (ms) => { slept += ms; return Promise.resolve(); }
      }),
      /validation: name required/
    );
    assert.strictEqual(store.calls, 1, 'no retry on non-transient');
    assert.strictEqual(slept, 0, 'no sleep on non-transient');
    console.log('  ✓ non-transient error throws immediately');
  }

  // ── Exhausted retries: throws the most recent transient error ──────────
  {
    const store = makeStore([
      err({ code: 'ECONNRESET' }),
      err({ code: 'ETIMEDOUT' }),
      err({ code: 'ECONNREFUSED' }),
      err({ code: 'EAI_AGAIN' })  // final attempt — exhausts retries
    ]);
    let slept = 0;
    await assert.rejects(
      createWithRetry(store, { name: 'z' }, {
        sleep: (ms) => { slept += ms; return Promise.resolve(); },
        rng: () => 0.5
      }),
      (e) => e.code === 'EAI_AGAIN'
    );
    assert.strictEqual(store.calls, 4, '4 total attempts = initial + 3 retries');
    // Slept after attempts 1,2,3 at bases 50,100,200 → 350ms total.
    assert.strictEqual(slept, 350, 'slept after 1st/2nd/3rd retries');
    console.log('  ✓ exhausts default 3-retry budget then re-throws last transient');
  }

  // ── Jitter bounds: bottom of band (rng=0) and top (rng~1) ──────────────
  {
    const store1 = makeStore([err({ code: 'ECONNRESET' }), { arn: 'ok' }]);
    let lowSlept = 0;
    await createWithRetry(store1, {}, {
      sleep: (ms) => { lowSlept = ms; return Promise.resolve(); },
      rng: () => 0
    });
    assert.strictEqual(lowSlept, 40, 'rng=0 → 50 * 0.8 = 40ms');

    const store2 = makeStore([err({ code: 'ECONNRESET' }), { arn: 'ok' }]);
    let highSlept = 0;
    await createWithRetry(store2, {}, {
      sleep: (ms) => { highSlept = ms; return Promise.resolve(); },
      rng: () => 0.999999
    });
    // 50 * (0.8 + 0.999999 * 0.4) ≈ 50 * 1.2 = 60, rounded.
    assert.ok(highSlept >= 59 && highSlept <= 60, `rng≈1 → ~60ms, got ${highSlept}`);
    console.log('  ✓ jitter band stays within ±20% of base');
  }

  // ── Custom backoff schedule — caller-controlled ────────────────────────
  {
    const store = makeStore([
      err({ code: 'ECONNRESET' }),
      err({ code: 'ECONNRESET' }),
      { arn: 'ok' }
    ]);
    let slept = 0;
    await createWithRetry(store, {}, {
      backoffsMs: [1000, 2000],
      sleep: (ms) => { slept += ms; return Promise.resolve(); },
      rng: () => 0.5
    });
    assert.strictEqual(slept, 3000, 'custom schedule honored');
    console.log('  ✓ caller-supplied backoffsMs honored');
  }

  console.log('createRetry.js — PASS');
})().catch((e) => {
  console.error('FAIL', e);
  process.exit(1);
});
