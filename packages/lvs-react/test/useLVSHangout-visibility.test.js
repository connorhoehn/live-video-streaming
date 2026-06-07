/**
 * Visibility-recovery policy — pure decision logic.
 *
 * The hook's visibilitychange useEffect schedules `refreshParticipants()`
 * (microtask) + a delayed second nudge after the tab returns to
 * foreground following a hidden window. That refresh re-runs
 * buildMemberView, which re-reads `.muted` on each track and lets
 * consumer tiles re-render away from the stale-mute-after-background
 * state.
 *
 * The decision of WHEN to trigger lives in `_shouldRecoverOnRefocus`,
 * the exported pure helper. This file covers that policy. The
 * useEffect plumbing (addEventListener/cleanup/timer arming) is
 * structural — covered by the websocket-gateway e2e spec
 * `calls/backgrounded-tab.spec.ts` which unfixmes once this lands.
 *
 * Why a separate test file: ergonomically grouping the policy with
 * its rationale + boundary cases so a future reader sees the entire
 * contract in one place.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _shouldRecoverOnRefocus,
  VISIBILITY_RECOVERY_THRESHOLD_MS,
  VISIBILITY_RECOVERY_DELAYED_NUDGE_MS,
} from '../src/useLVSHangout.js';

// ── Threshold-window decisions ──────────────────────────────────────────

test('cold mount (no hidden timestamp) → no recovery', () => {
  // The hook starts with hiddenSince=null. A pure mount + render is
  // not a refocus and must not trigger refresh.
  const ok = _shouldRecoverOnRefocus(null, 1_000_000, VISIBILITY_RECOVERY_THRESHOLD_MS);
  assert.equal(ok, false);
});

test('alt-tab flicker (hidden < threshold) → no recovery', () => {
  // Brief Alt-Tab — hidden for 1s. Shouldn't repaint the world.
  const ok = _shouldRecoverOnRefocus(1_000_000, 1_001_000, VISIBILITY_RECOVERY_THRESHOLD_MS);
  assert.equal(ok, false, '1s hidden < 5s threshold');
});

test('exact threshold boundary → recovery (>=, not >)', () => {
  // Locked semantics: at exactly threshold, recover. Browsers fire
  // visibilitychange with sub-ms jitter so >= avoids a class of
  // boundary-miss bugs.
  const ok = _shouldRecoverOnRefocus(
    1_000_000,
    1_000_000 + VISIBILITY_RECOVERY_THRESHOLD_MS,
    VISIBILITY_RECOVERY_THRESHOLD_MS,
  );
  assert.equal(ok, true);
});

test('30s background (spec scenario) → recovery', () => {
  // The websocket-gateway backgrounded-tab spec backgrounds for 30s,
  // expects recovery within 10s of refocus. 30s >> threshold.
  const ok = _shouldRecoverOnRefocus(1_000_000, 1_030_000, VISIBILITY_RECOVERY_THRESHOLD_MS);
  assert.equal(ok, true);
});

test('10-minute hidden window → recovery', () => {
  // Long-haul background — laptop closed, user came back. Definitely
  // refresh.
  const ok = _shouldRecoverOnRefocus(0, 600_000, VISIBILITY_RECOVERY_THRESHOLD_MS);
  assert.equal(ok, true);
});

// ── Defensive — never throw, never recover on garbage ───────────────────

test('non-number hiddenSince → no recovery (defensive)', () => {
  assert.equal(_shouldRecoverOnRefocus('1000', 1_000_000, 5_000), false);
  assert.equal(_shouldRecoverOnRefocus(undefined, 1_000_000, 5_000), false);
  assert.equal(_shouldRecoverOnRefocus({}, 1_000_000, 5_000), false);
});

test('non-number now → no recovery (defensive)', () => {
  assert.equal(_shouldRecoverOnRefocus(1_000_000, '2000', 5_000), false);
  assert.equal(_shouldRecoverOnRefocus(1_000_000, undefined, 5_000), false);
});

test('NaN / Infinity → no recovery', () => {
  assert.equal(_shouldRecoverOnRefocus(NaN, 1_000, 5_000), false);
  assert.equal(_shouldRecoverOnRefocus(1_000, NaN, 5_000), false);
  assert.equal(_shouldRecoverOnRefocus(Infinity, 1_000, 5_000), false);
  assert.equal(_shouldRecoverOnRefocus(1_000, Infinity, 5_000), false,
    'Infinity is rejected — defensive against a sentinel Date.now() == Infinity that should not paper over a stale hiddenSince');
  // Defensive on threshold itself:
  assert.equal(_shouldRecoverOnRefocus(1_000, 2_000, NaN), false);
  assert.equal(_shouldRecoverOnRefocus(1_000, 2_000, -1), false, 'negative threshold rejected');
});

test('clock skew — now before hiddenSince → no recovery (no negative-duration recovery)', () => {
  // System clock went backwards (NTP adjust). Don't blow up.
  const ok = _shouldRecoverOnRefocus(1_000_000, 999_000, 5_000);
  assert.equal(ok, false);
});

// ── Constants surface ───────────────────────────────────────────────────

test('VISIBILITY_RECOVERY_THRESHOLD_MS is exported and reasonable', () => {
  assert.equal(typeof VISIBILITY_RECOVERY_THRESHOLD_MS, 'number');
  assert.ok(VISIBILITY_RECOVERY_THRESHOLD_MS > 0);
  assert.ok(VISIBILITY_RECOVERY_THRESHOLD_MS < 30_000,
    'threshold under 30s — Bob shouldn\'t need a half-minute Alt-Tab to trigger recovery');
});

test('VISIBILITY_RECOVERY_DELAYED_NUDGE_MS is exported and shorter than the spec recovery deadline', () => {
  assert.equal(typeof VISIBILITY_RECOVERY_DELAYED_NUDGE_MS, 'number');
  assert.ok(VISIBILITY_RECOVERY_DELAYED_NUDGE_MS > 0);
  // backgrounded-tab.spec.ts uses RECOVERY_DEADLINE_MS = 10_000 — our
  // second nudge must land well before that, otherwise the test loses
  // its tail-recovery window.
  assert.ok(VISIBILITY_RECOVERY_DELAYED_NUDGE_MS < 10_000);
});
