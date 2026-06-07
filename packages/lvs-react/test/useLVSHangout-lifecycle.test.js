/**
 * Lifecycle evidence for blocker #58 (bug class #2 — hang-up ghosts).
 *
 * The 2026-06-05 revert (websocket-gateway commit beac124) cited three
 * runtime bug classes from the lvs-react adoption:
 *
 *   1. Remote tile won't paint        → fixed by lvs-client v0.4.1 W3C
 *                                       MediaStreamTrack mute/unmute
 *                                       bridge (covered by
 *                                       track-mute-bridge.test.js).
 *   2. Hang-up ghosts / lifecycle     ← THIS FILE
 *      races
 *   3. ~10s silence before audio plays → covered by
 *                                       useLVSHangout-audio-first.test.js
 *
 * For #2, the operator's question is: "is the SDK contract for
 * participant departure sound, such that re-attempting the WSG
 * migration won't just reproduce the revert?". This file proves it at
 * the lvs-react boundary by driving the two pure helpers that the
 * participantLeft handler now delegates to:
 *
 *   - `_reconcileTrackSubs(subsMap, seenTracks, scheduleRefresh)` —
 *     after a participant leaves, every per-track mute/unmute/ended
 *     listener attached for their tracks is detached AND the Map
 *     entry is removed. No leak.
 *   - `_pruneParticipantRefs(participantId, firstSeenAtRef, memberOwnerRef)` —
 *     the participant's late-arrival fingerprint and owner cache are
 *     pruned. No ghost entry survives.
 *
 * If both pass: lvs-react does NOT leak state on departure. The
 * residual risk for a re-attempt is concentrated in the WSG consumer's
 * end-frame handling (af6dff0), not in the SDK.
 *
 * This complements (not duplicates) `useLVSHangout-members.test.js:8`
 * which deferred cleanup coverage to the gateway e2e suite — that
 * deferral is what made this evidence missing in the first place.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _reconcileTrackSubs,
  _pruneParticipantRefs,
} from '../src/useLVSHangout.js';

// ── Mocks ───────────────────────────────────────────────────────────────

function makeTrack(label = 't') {
  const listeners = new Map(); // event → Set<handler>
  const detachCounts = new Map();
  const t = {
    label,
    on(event, handler) {
      let s = listeners.get(event);
      if (!s) { s = new Set(); listeners.set(event, s); }
      s.add(handler);
    },
    off(event, handler) {
      const s = listeners.get(event);
      if (!s) return;
      if (s.delete(handler)) {
        detachCounts.set(event, (detachCounts.get(event) || 0) + 1);
      }
    },
    _fire(event) {
      const s = listeners.get(event);
      if (!s) return;
      for (const h of s) h();
    },
    _listenerCount(event) {
      const s = listeners.get(event);
      return s ? s.size : 0;
    },
    _totalListeners() {
      let n = 0;
      for (const s of listeners.values()) n += s.size;
      return n;
    },
    _detachCount(event) {
      return detachCounts.get(event) || 0;
    },
  };
  return t;
}

// ── _reconcileTrackSubs ─────────────────────────────────────────────────

test('reconcile attaches mute/unmute/ended listeners on newly-seen tracks', () => {
  const subs = new Map();
  const t1 = makeTrack('t1');
  const t2 = makeTrack('t2');
  let refreshes = 0;
  _reconcileTrackSubs(subs, new Set([t1, t2]), () => { refreshes++; });

  assert.equal(subs.size, 2);
  assert.equal(t1._totalListeners(), 3, 't1 has mute/unmute/ended listeners');
  assert.equal(t2._totalListeners(), 3, 't2 has mute/unmute/ended listeners');
});

test('reconcile is idempotent — re-passing the same set adds no extra listeners', () => {
  const subs = new Map();
  const t1 = makeTrack('t1');
  _reconcileTrackSubs(subs, new Set([t1]), () => {});
  _reconcileTrackSubs(subs, new Set([t1]), () => {});
  _reconcileTrackSubs(subs, new Set([t1]), () => {});
  assert.equal(t1._totalListeners(), 3, 'still exactly 3 listeners after 3 reconciles');
  assert.equal(subs.size, 1);
});

test('reconcile detaches listeners on a track that drops out of the seen set', () => {
  const subs = new Map();
  const t1 = makeTrack('t1');
  const t2 = makeTrack('t2');
  _reconcileTrackSubs(subs, new Set([t1, t2]), () => {});
  assert.equal(subs.size, 2);

  _reconcileTrackSubs(subs, new Set([t2]), () => {});
  assert.equal(subs.size, 1, 'subs map drops the missing track');
  assert.equal(t1._totalListeners(), 0, 't1 listeners detached');
  assert.equal(t2._totalListeners(), 3, 't2 listeners untouched');
});

test('PARTICIPANT LEFT — every track listener detaches AND the map empties', () => {
  // This is the load-bearing assertion for blocker #58 bug class #2.
  // Simulates: participant has 3 tracks (camera, audio, screen), then
  // leaves. After the hook re-runs refreshParticipants with no tracks
  // seen, every listener is detached and the subs Map is empty.
  const subs = new Map();
  const camera = makeTrack('camera');
  const audio = makeTrack('audio');
  const screen = makeTrack('screen');

  _reconcileTrackSubs(subs, new Set([camera, audio, screen]), () => {});
  assert.equal(subs.size, 3);

  // Participant leaves → next refresh sees zero tracks.
  _reconcileTrackSubs(subs, new Set(), () => {});

  assert.equal(subs.size, 0, 'subs map is empty after participant left');
  assert.equal(camera._totalListeners(), 0, 'camera detached');
  assert.equal(audio._totalListeners(), 0, 'audio detached');
  assert.equal(screen._totalListeners(), 0, 'screen detached');
  // And every event class was specifically detached, not just the count.
  assert.equal(camera._detachCount('mute'), 1);
  assert.equal(camera._detachCount('unmute'), 1);
  assert.equal(camera._detachCount('ended'), 1);
});

test('LEAVE DURING MUTE — track muted mid-call then participant leaves', () => {
  // The variant of bug class #2 the operator specifically called out:
  // a participant's track fires `mute` (decoder starvation or sender
  // mute), and DURING that mute-state the participant leaves. The
  // detach contract must hold even though the listener fired recently.
  const subs = new Map();
  const t = makeTrack('flaky-track');
  let refreshes = 0;
  _reconcileTrackSubs(subs, new Set([t]), () => { refreshes++; });
  assert.equal(subs.size, 1);

  t._fire('mute');     // decoder starvation
  t._fire('mute');     // again
  t._fire('unmute');
  assert.equal(refreshes, 3, 'refresh callback drove 3 schedulings');

  // Participant leaves while still in the mute-toggling state.
  _reconcileTrackSubs(subs, new Set(), () => { refreshes++; });
  assert.equal(subs.size, 0);
  assert.equal(t._totalListeners(), 0, 'all listeners detached despite recent fires');

  // Post-leave fires must NOT call scheduleRefresh — the detached
  // listeners shouldn't exist anymore.
  const refreshesBeforeStray = refreshes;
  t._fire('mute');
  t._fire('unmute');
  t._fire('ended');
  assert.equal(refreshes, refreshesBeforeStray, 'no listeners fired post-detach');
});

test('reconcile survives a track whose .off() throws', () => {
  // Defensive — if mediasoup or lvs-client has already torn down the
  // EventEmitter, calling off() shouldn't break the reconcile loop and
  // leave other tracks attached.
  const subs = new Map();
  const goodTrack = makeTrack('good');
  const evilTrack = {
    on() {},
    off() { throw new Error('listener registry already torn down'); },
  };
  // Pre-populate the subs Map with both — simulates a state where both
  // are already subscribed.
  subs.set(goodTrack, () => { throw new Error('boom'); });
  subs.set(evilTrack, () => { throw new Error('boom too'); });

  // Reconcile with no tracks — both should be removed from the Map.
  _reconcileTrackSubs(subs, new Set(), () => {});
  assert.equal(subs.size, 0, 'subs map empty even when detach thunks throw');
});

test('reconcile ignores tracks lacking the .on() method', () => {
  // Defensive — a half-constructed track (or a test stub) shouldn't
  // crash the reconcile or pollute the subs Map.
  const subs = new Map();
  const real = makeTrack('real');
  const bogus = { someOtherField: 42 };
  _reconcileTrackSubs(subs, new Set([real, bogus, null, undefined]), () => {});
  assert.equal(subs.size, 1);
  assert.ok(subs.has(real));
});

// ── _pruneParticipantRefs ───────────────────────────────────────────────

test('prune removes the participant from firstSeenAt + memberOwner refs', () => {
  const firstSeen = new Map([['p-leaver', 1000], ['p-stays', 2000]]);
  const owner    = new Map([['p-leaver', { ownerClientId: 'oc-1' }], ['p-stays', { ownerClientId: 'oc-2' }]]);

  _pruneParticipantRefs('p-leaver', firstSeen, owner);

  assert.equal(firstSeen.size, 1);
  assert.ok(!firstSeen.has('p-leaver'));
  assert.ok(firstSeen.has('p-stays'), 'unrelated entries untouched');
  assert.equal(owner.size, 1);
  assert.ok(!owner.has('p-leaver'));
  assert.ok(owner.has('p-stays'));
});

test('prune is idempotent', () => {
  const firstSeen = new Map([['p-leaver', 1000]]);
  const owner    = new Map([['p-leaver', { ownerClientId: 'oc' }]]);
  _pruneParticipantRefs('p-leaver', firstSeen, owner);
  // Second prune should be a no-op (no throw, no spurious behavior).
  _pruneParticipantRefs('p-leaver', firstSeen, owner);
  assert.equal(firstSeen.size, 0);
  assert.equal(owner.size, 0);
});

test('prune ignores a falsy participantId', () => {
  const firstSeen = new Map([['p', 1]]);
  const owner    = new Map([['p', { x: 1 }]]);
  _pruneParticipantRefs(null, firstSeen, owner);
  _pruneParticipantRefs(undefined, firstSeen, owner);
  _pruneParticipantRefs('', firstSeen, owner);
  assert.equal(firstSeen.size, 1, 'falsy id does not blanket-clear');
  assert.equal(owner.size, 1);
});

test('prune defensively handles missing maps', () => {
  assert.doesNotThrow(() => _pruneParticipantRefs('p-leaver', null, undefined));
  assert.doesNotThrow(() => _pruneParticipantRefs('p-leaver', new Map(), null));
});

// ── COMPOUND: simulate the full participantLeft path ───────────────────

test('FULL PARTICIPANT LEFT — both refs pruned + every track detached', () => {
  // Simulates the hook's participantLeft handler:
  //   1. _pruneParticipantRefs(p.id, firstSeenAt, memberOwner)
  //   2. refreshParticipants() — which re-runs buildMemberView with no
  //      tracks for the gone participant, then calls
  //      reconcileTrackSubs(seenTracks=remainingTracks)
  // Asserts no ghost remains anywhere.
  const firstSeen = new Map([['ghost', 1000], ['survivor', 2000]]);
  const owner    = new Map([['ghost', { ownerClientId: 'oc-g' }], ['survivor', { ownerClientId: 'oc-s' }]]);

  const ghostCam   = makeTrack('ghost-cam');
  const ghostMic   = makeTrack('ghost-mic');
  const survivorCam = makeTrack('survivor-cam');

  const subs = new Map();
  // Pre-leave state: both members publishing.
  _reconcileTrackSubs(subs, new Set([ghostCam, ghostMic, survivorCam]), () => {});
  assert.equal(subs.size, 3);

  // Participant 'ghost' leaves.
  _pruneParticipantRefs('ghost', firstSeen, owner);
  // refresh: only survivor's track is still seen.
  _reconcileTrackSubs(subs, new Set([survivorCam]), () => {});

  // Refs: ghost gone, survivor remains.
  assert.equal(firstSeen.size, 1);
  assert.equal(owner.size, 1);
  assert.ok(firstSeen.has('survivor'));
  assert.ok(owner.has('survivor'));

  // Subs: ghost tracks fully detached, survivor untouched.
  assert.equal(subs.size, 1);
  assert.equal(ghostCam._totalListeners(), 0);
  assert.equal(ghostMic._totalListeners(), 0);
  assert.equal(survivorCam._totalListeners(), 3);
});
