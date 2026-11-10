/**
 * Lazy stage-token refresh — every SDK request routes through
 * `getAuthToken`. When the cached token is within REFRESH_THRESHOLD_SECONDS
 * of expiry AND a refresh hook is provided, refresh before serving.
 *
 * Concurrent callers share one in-flight refresh — we guard with an
 * in-flight promise instead of a boolean so callers awaiting the refresh
 * receive the new token (not the stale one).
 *
 * A failed refresh is not retried on every request. LVS's
 * `POST /api/sessions/:id/refresh-token` answers 409 when the body's role
 * differs from the joined one, 404 when the participant is not registered
 * and 410 when the session has ended — none of which a retry can fix — so
 * when the hook's error carries one of those statuses (`err.status`,
 * `err.statusCode` or `err.response.status`) refreshing stops for the
 * cached token until a new one arrives (a new `stageToken` prop). Any
 * other failure backs off (5 s, doubling, capped at 60 s). Either way the
 * stale token is served, exactly as before: the call survives until LVS
 * itself refuses it. The hook should not send a `role` at all — the server
 * mints the joined role — and must never send a different one.
 *
 * Forced refresh: lvs-client calls `getAuthToken({ forceRefresh: true,
 * reason: 'publish-granted' })` for the first WHIP after the local
 * participant was granted publishing. That call refreshes whatever the
 * token's remaining life and whatever an earlier refresh failure was (a
 * grant changes what LVS mints: a session subscriber now gets a publisher
 * token), after any refresh already in flight. A failed forced refresh
 * rejects, so the publish fails and lvs-client asks again on the next one.
 *
 * Pure factory — no React. Hook layer holds the storage refs.
 */

'use strict';

import { jwtSecondsRemaining } from './jwt.js';

export const REFRESH_THRESHOLD_SECONDS = 90;

/** Refresh statuses a retry cannot fix (role mismatch, unknown participant, ended session). */
export const PERMANENT_REFRESH_STATUSES = Object.freeze([404, 409, 410]);
export const REFRESH_RETRY_BASE_MS = 5000;
export const REFRESH_RETRY_MAX_MS = 60000;

/** HTTP status carried by a refresh-hook error, if any. */
export function refreshErrorStatus(err) {
  if (!err || typeof err !== 'object') return null;
  for (const v of [err.status, err.statusCode, err.response && err.response.status]) {
    if (typeof v === 'number') return v;
  }
  return null;
}

/**
 * Build a getAuthToken function that lazy-refreshes the cached token.
 *
 * @param {object} deps
 * @param {() => string} deps.getCurrent       — read the cached token
 * @param {(t: string) => void} deps.setCurrent — write the cached token
 * @param {() => Promise<string> | null} deps.getInFlight
 * @param {(p: Promise<string> | null) => void} deps.setInFlight
 * @param {(() => Promise<string>) | undefined | null} deps.refreshStageToken
 *        Hook that returns a fresh token. When omitted, the factory
 *        returns a static getter that never refreshes.
 * @param {(msg: string, level?: string) => void} [deps.log]
 * @param {number} [deps.thresholdSeconds=REFRESH_THRESHOLD_SECONDS]
 * @param {() => number} [deps.now=Date.now]  Clock, injectable for tests.
 * @returns {(context?: { forceRefresh?: boolean, reason?: string }) => Promise<string>}
 */
export function makeLazyRefreshGetAuthToken(deps) {
  const threshold = typeof deps.thresholdSeconds === 'number'
    ? deps.thresholdSeconds
    : REFRESH_THRESHOLD_SECONDS;

  const now = typeof deps.now === 'function' ? deps.now : Date.now;
  // Failure memory, keyed to the token it was about: a new cached token
  // (fresh prop, successful refresh) clears it.
  let failedFor = null;    // token whose refresh failed
  let permanent = false;   // that failure cannot be retried
  let retryAt = 0;         // earliest next attempt for a transient failure
  let failures = 0;        // consecutive transient failures (backoff exponent)

  function startRefresh(cur, { forced = false } = {}) {
    const promise = (async () => {
      try {
        const next = await deps.refreshStageToken();
        if (typeof next === 'string' && next.length > 0 && next !== deps.getCurrent()) {
          deps.setCurrent(next);
          if (deps.log) deps.log(forced ? 'stage token refreshed after a publish grant' : 'stage token refreshed', 'info');
        }
        failedFor = null; permanent = false; retryAt = 0; failures = 0;
        return deps.getCurrent();
      } catch (err) {
        const status = refreshErrorStatus(err);
        failedFor = cur;
        if (status !== null && PERMANENT_REFRESH_STATUSES.includes(status)) {
          permanent = true;
          if (deps.log) deps.log(`refreshStageToken refused (${status}); not retrying for this token: ${err && err.message ? err.message : err}`, 'warn');
        } else {
          failures += 1;
          retryAt = now() + Math.min(REFRESH_RETRY_BASE_MS * 2 ** (failures - 1), REFRESH_RETRY_MAX_MS);
          if (deps.log) deps.log(`refreshStageToken failed: ${err && err.message ? err.message : err}`, 'warn');
        }
        if (forced) throw err;
        return deps.getCurrent();
      } finally {
        deps.setInFlight(null);
      }
    })();
    deps.setInFlight(promise);
    return promise;
  }

  return async function getAuthToken(context) {
    if (context && context.forceRefresh && deps.refreshStageToken) {
      const prior = deps.getInFlight();
      if (prior) await prior.catch(() => undefined);
      return startRefresh(deps.getCurrent() || '', { forced: true });
    }
    const cur = deps.getCurrent() || '';
    if (!deps.refreshStageToken || !cur) return cur;
    if (failedFor !== null && failedFor !== cur) {
      failedFor = null; permanent = false; retryAt = 0; failures = 0;
    }
    if (failedFor === cur && (permanent || now() < retryAt)) return cur;

    const secsLeft = jwtSecondsRemaining(cur);
    // Refresh when the JWT has no comparable exp (null) only if it's a
    // not-a-JWT placeholder — preserve the "treat opaque tokens as
    // non-expiring" contract by NOT refreshing on null.
    if (secsLeft === null || secsLeft > threshold) return cur;

    const inFlight = deps.getInFlight();
    if (inFlight) return inFlight;
    return startRefresh(cur);
  };
}
