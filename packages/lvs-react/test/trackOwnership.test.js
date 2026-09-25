/**
 * Track ownership: the hook stops ONLY the tracks it acquired itself.
 *
 * Bug (v0.6.0): `replaceLocalVideoTrack` treated every non-raw published
 * track as a transformed track it owned and stopped it on the next
 * swap. An app that re-acquired its own camera after join, published it
 * via replaceLocalVideoTrack, then swapped in a canvas/effects track had
 * its camera track stopped by the hook — dead camera, effects black.
 *
 * Covers the pure helpers the hook's stop paths now go through:
 *
 *   - `_createTrackLedger()` — adopt / stop / stopStream / stopAll.
 *   - `_retirePublishedVideoTrack(ledger, publishedRef, localStream, next)`
 *     — the replaceLocalVideoTrack bookkeeping.
 *
 * The hook's leave() / effect cleanup are `stopPublishedTransformedTrack()`
 * + `ledger.stopAll()`; the leave test drives exactly that sequence.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _createTrackLedger,
  _retirePublishedVideoTrack,
} from '../src/useLVSHangout.js';

function makeTrack(label, kind = 'video') {
  return {
    label,
    kind,
    readyState: 'live',
    stopCalls: 0,
    stop() { this.stopCalls += 1; this.readyState = 'ended'; },
  };
}

function makeStream(...tracks) {
  return {
    getTracks: () => tracks,
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
  };
}

// ── ledger ──────────────────────────────────────────────────────────────

test('ledger: stop() ends an adopted track once and forgets it', () => {
  const ledger = _createTrackLedger();
  const t = ledger.adopt(makeTrack('cam'));
  assert.equal(ledger.owns(t), true);
  assert.equal(ledger.stop(t), true);
  assert.equal(t.stopCalls, 1);
  assert.equal(ledger.owns(t), false);
  assert.equal(ledger.stop(t), false, 'second stop is a no-op');
  assert.equal(t.stopCalls, 1);
});

test('ledger: stop() leaves a track it never adopted running', () => {
  const ledger = _createTrackLedger();
  const callers = makeTrack('app-cam');
  assert.equal(ledger.stop(callers), false);
  assert.equal(callers.stopCalls, 0);
  assert.equal(callers.readyState, 'live');
  assert.equal(ledger.stop(null), false, 'null is tolerated');
});

test('ledger: stopStream() stops only the hook-owned tracks of a stream', () => {
  const ledger = _createTrackLedger();
  const gumVideo = makeTrack('gum-video');
  const gumAudio = makeTrack('gum-audio', 'audio');
  const supplied = makeTrack('canvas');
  ledger.adoptStream(makeStream(gumVideo, gumAudio));
  // A caller-supplied screen track wrapped in a stream (startScreenShare(track)).
  assert.equal(ledger.stopStream(makeStream(supplied)), 0);
  assert.equal(supplied.stopCalls, 0);
  assert.equal(ledger.stopStream(makeStream(gumVideo, gumAudio)), 2);
  assert.equal(gumVideo.stopCalls, 1);
  assert.equal(gumAudio.stopCalls, 1);
  assert.equal(ledger.stopStream(null), 0, 'missing stream is tolerated');
});

test('ledger: a throwing stop() does not break the sweep', () => {
  const ledger = _createTrackLedger();
  const bad = ledger.adopt({ kind: 'video', stop() { throw new Error('closed sender'); } });
  const good = ledger.adopt(makeTrack('ok'));
  assert.equal(ledger.stopAll(), 2);
  assert.equal(good.stopCalls, 1);
  assert.equal(ledger.owns(bad), false);
  assert.equal(ledger.size, 0);
});

// ── replaceLocalVideoTrack bookkeeping ──────────────────────────────────

test('replace: an LVS-acquired (transformed) track is stopped when replaced', () => {
  const ledger = _createTrackLedger();
  const raw = makeTrack('gum-video');
  const localStream = ledger.adoptStream(makeStream(raw));
  const transformed = ledger.adopt(makeTrack('lvs-blur'));
  const publishedRef = { current: transformed };

  const next = makeTrack('app-canvas');
  _retirePublishedVideoTrack(ledger, publishedRef, localStream, next);

  assert.equal(transformed.stopCalls, 1, 'hook-owned transform output is released');
  assert.equal(raw.stopCalls, 0, 'raw camera keeps running for a later swap-back');
  assert.equal(publishedRef.current, next, 'the app track is now the published non-raw track');
  assert.equal(ledger.owns(next), false, 'the hook never adopts a caller track');
});

test('replace: a caller-supplied track is NOT stopped when replaced (the bug)', () => {
  const ledger = _createTrackLedger();
  const raw = makeTrack('gum-video');
  const localStream = ledger.adoptStream(makeStream(raw));
  const publishedRef = { current: null };

  // App re-acquires its own camera after join and publishes it…
  const appCam = makeTrack('app-cam');
  _retirePublishedVideoTrack(ledger, publishedRef, localStream, appCam);
  assert.equal(publishedRef.current, appCam);

  // …then swaps in an effects track derived from that camera.
  const effects = makeTrack('app-effects');
  _retirePublishedVideoTrack(ledger, publishedRef, localStream, effects);

  assert.equal(appCam.stopCalls, 0, 'the app camera must stay alive — effects read from it');
  assert.equal(appCam.readyState, 'live');
  assert.equal(publishedRef.current, effects);

  // Swapping back to the app camera leaves the effects track to the app too.
  _retirePublishedVideoTrack(ledger, publishedRef, localStream, appCam);
  assert.equal(effects.stopCalls, 0);
  assert.equal(publishedRef.current, appCam);
});

test('replace: swapping back to the raw gUM track clears the non-raw slot without stopping raw', () => {
  const ledger = _createTrackLedger();
  const raw = makeTrack('gum-video');
  const localStream = ledger.adoptStream(makeStream(raw));
  const transformed = ledger.adopt(makeTrack('lvs-blur'));
  const publishedRef = { current: transformed };

  _retirePublishedVideoTrack(ledger, publishedRef, localStream, raw);

  assert.equal(transformed.stopCalls, 1);
  assert.equal(raw.stopCalls, 0);
  assert.equal(publishedRef.current, null, 'raw track is owned by the local-stream teardown');
});

test('replace: re-publishing the same track is a no-op for its lifecycle', () => {
  const ledger = _createTrackLedger();
  const transformed = ledger.adopt(makeTrack('lvs-blur'));
  const publishedRef = { current: transformed };
  _retirePublishedVideoTrack(ledger, publishedRef, makeStream(), transformed);
  assert.equal(transformed.stopCalls, 0);
  assert.equal(publishedRef.current, transformed);
});

// ── leave / unmount ─────────────────────────────────────────────────────

test('leave: only LVS-owned tracks are stopped; app-supplied tracks keep running', () => {
  const ledger = _createTrackLedger();
  // join: gUM stream (audio + video) is hook-acquired.
  const gumVideo = makeTrack('gum-video');
  const gumAudio = makeTrack('gum-audio', 'audio');
  const localStream = ledger.adoptStream(makeStream(gumVideo, gumAudio));
  // setCameraEnabled re-acquire: a second hook-acquired camera.
  const reacquired = ledger.adoptStream(makeStream(makeTrack('gum-video-2'))).getVideoTracks()[0];
  // startScreenShare(): hook-acquired display capture.
  const display = ledger.adoptStream(makeStream(makeTrack('display'))).getVideoTracks()[0];
  // App-supplied: a camera it opened itself, then its effects track on top.
  const appCam = makeTrack('app-cam');
  const appEffects = makeTrack('app-effects');
  const publishedRef = { current: null };
  _retirePublishedVideoTrack(ledger, publishedRef, localStream, appCam);
  _retirePublishedVideoTrack(ledger, publishedRef, localStream, appEffects);
  // startScreenShare(track): a caller-supplied canvas track — never adopted.
  const appCanvas = makeTrack('app-canvas');
  const screenStream = makeStream(appCanvas);

  // The hook's leave() / cleanup sequence.
  const published = publishedRef.current;
  publishedRef.current = null;
  ledger.stop(published);
  ledger.stopStream(screenStream);
  const stopped = ledger.stopAll();

  assert.equal(stopped, 4, 'gum video + gum audio + re-acquired camera + display capture');
  for (const t of [gumVideo, gumAudio, reacquired, display]) {
    assert.equal(t.stopCalls, 1, `${t.label} is hook-acquired and must be released`);
  }
  for (const t of [appCam, appEffects, appCanvas]) {
    assert.equal(t.stopCalls, 0, `${t.label} is the app's and must be left running`);
    assert.equal(t.readyState, 'live');
  }
  assert.equal(ledger.size, 0, 'nothing leaks past leave');
});
