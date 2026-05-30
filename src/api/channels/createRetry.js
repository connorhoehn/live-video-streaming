// Retry-with-jitter wrapper around channelStore.create (hub#997).
//
// Load-baseline Run 1 (`docs/load-baseline.md`) recorded 3/10
// channel-creates returning empty responses under a concurrent
// publisher burst — the failure shape was `resp=""` from curl, i.e.
// connection torn down mid-response, not a 500 with a body. That
// pattern is consistent with transient Redis-side socket churn
// rather than a logic bug in channelStore.create itself (which mints
// a fresh UUID per call and writes two independent keys, with no
// SET-NX or cross-create contention).
//
// This helper absorbs those transients without changing the success
// path: on the first attempt it runs exactly once and returns, so
// the steady-state hot path is unchanged.

function isTransient(err) {
  if (!err) return false;
  const code = err.code || (err.cause && err.cause.code);
  if (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'ECONNREFUSED'
      || code === 'EAI_AGAIN' || code === 'ENOTFOUND' || code === 'EPIPE') {
    return true;
  }
  const msg = (err.message || '').toLowerCase();
  // node-redis surfaces transient failures with these substrings;
  // matching message text catches the cases where the underlying
  // socket error didn't propagate as `code`.
  if (msg.includes('redis not connected')
      || msg.includes('connection is closed')
      || msg.includes('socket closed unexpectedly')
      || msg.includes('client is closed')) {
    return true;
  }
  return false;
}

// createWithRetry(channelStore, args, opts)
//   opts.backoffsMs  — schedule of base delays before each retry.
//                      Default [50, 100, 200] (4 total attempts).
//   opts.jitter      — random multiplier range; each base is scaled
//                      by (1 - jitter) .. (1 + jitter). Default 0.2.
//   opts.sleep       — async sleep injection point for tests.
//   opts.rng         — Math.random replacement for deterministic tests.
//   opts.onRetry     — invoked as (attempt, retryAfterMs, err) before
//                      each backoff sleep.
//
// Returns the channelStore.create() resolution on success.
// Throws the most recent error on exhausted retries OR the first
// non-transient error encountered.
async function createWithRetry(channelStore, args, opts) {
  const backoffsMs = (opts && opts.backoffsMs) || [50, 100, 200];
  const jitter = (opts && typeof opts.jitter === 'number') ? opts.jitter : 0.2;
  const sleep = (opts && opts.sleep) || ((ms) => new Promise(r => setTimeout(r, ms)));
  const rng = (opts && opts.rng) || Math.random;
  const onRetry = (opts && opts.onRetry) || (() => {});

  let lastErr = null;
  for (let attempt = 0; attempt <= backoffsMs.length; attempt++) {
    try {
      return await channelStore.create(args);
    } catch (e) {
      lastErr = e;
      if (!isTransient(e) || attempt === backoffsMs.length) throw e;
      const base = backoffsMs[attempt];
      const wait = Math.round(base * ((1 - jitter) + rng() * (jitter * 2)));
      onRetry(attempt + 1, wait, e);
      await sleep(wait);
    }
  }
  // Unreachable — the loop either returns on success or throws on
  // the final iteration. Defensive throw to satisfy static analysis.
  throw lastErr;
}

module.exports = { isTransient, createWithRetry };
