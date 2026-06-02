/**
 * Lazy stage-token refresh — every SDK request routes through
 * `getAuthToken`. When the cached token is within REFRESH_THRESHOLD_SECONDS
 * of expiry AND a refresh hook is provided, refresh before serving.
 *
 * Concurrent callers share one in-flight refresh — we guard with an
 * in-flight promise instead of a boolean so callers awaiting the refresh
 * receive the new token (not the stale one).
 *
 * Pure factory — no React. Hook layer holds the storage refs.
 */

'use strict';

import { jwtSecondsRemaining } from './jwt.js';

export const REFRESH_THRESHOLD_SECONDS = 90;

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
 * @returns {() => Promise<string>}
 */
export function makeLazyRefreshGetAuthToken(deps) {
  const threshold = typeof deps.thresholdSeconds === 'number'
    ? deps.thresholdSeconds
    : REFRESH_THRESHOLD_SECONDS;

  return async function getAuthToken() {
    const cur = deps.getCurrent() || '';
    if (!deps.refreshStageToken || !cur) return cur;

    const secsLeft = jwtSecondsRemaining(cur);
    // Refresh when the JWT has no comparable exp (null) only if it's a
    // not-a-JWT placeholder — preserve the "treat opaque tokens as
    // non-expiring" contract by NOT refreshing on null.
    if (secsLeft === null || secsLeft > threshold) return cur;

    const inFlight = deps.getInFlight();
    if (inFlight) return inFlight;

    const promise = (async () => {
      try {
        const next = await deps.refreshStageToken();
        if (typeof next === 'string' && next.length > 0 && next !== deps.getCurrent()) {
          deps.setCurrent(next);
          if (deps.log) deps.log('stage token refreshed', 'info');
        }
        return deps.getCurrent();
      } catch (err) {
        if (deps.log) deps.log(`refreshStageToken failed: ${err && err.message ? err.message : err}`, 'warn');
        return deps.getCurrent();
      } finally {
        deps.setInFlight(null);
      }
    })();
    deps.setInFlight(promise);
    return promise;
  };
}
