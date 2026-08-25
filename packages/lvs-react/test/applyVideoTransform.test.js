/**
 * Camera-video transform seam (v0.6.0): `_applyVideoTransform(transform,
 * track, reason, log)` — the pure helper all three camera-acquisition
 * sites (join / enableCamera / setCameraEnabled re-acquire) route the
 * outgoing video track through before publish/replace.
 *
 * Policy under test (mirrors the transformVideoTrack option docs):
 *   - No transform → identity (raw track back, untouched).
 *   - Transform returns a track-shaped value → that value.
 *   - Transform THROWS → raw track + a warn via log. An effects failure
 *     must never break a call.
 *   - Falsy / non-track return → raw track, no log noise.
 *   - `info.reason` is forwarded so an app can vary behavior per site.
 *
 * Screen share never routes through this helper — only the camera sites
 * call it (asserted by the join/enableCamera/reacquire reasons being the
 * complete reason vocabulary).
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { _applyVideoTransform } from '../src/useLVSHangout.js';

function makeTrack(label = 'raw') {
  return {
    kind: 'video',
    label,
    readyState: 'live',
    stop() { this.readyState = 'ended'; },
  };
}

function makeLogSpy() {
  const calls = [];
  const log = (msg, level) => { calls.push({ msg, level }); };
  log.calls = calls;
  return log;
}

test('identity when no transform is supplied', () => {
  const raw = makeTrack();
  assert.equal(_applyVideoTransform(undefined, raw, 'join'), raw);
  assert.equal(_applyVideoTransform(null, raw, 'join'), raw);
});

test('identity when transform is not a function (misconfiguration)', () => {
  const raw = makeTrack();
  assert.equal(_applyVideoTransform('blur', raw, 'join'), raw);
  assert.equal(_applyVideoTransform({}, raw, 'join'), raw);
});

test('no track in → no crash, value passed through', () => {
  const transform = () => makeTrack('should-not-be-called');
  assert.equal(_applyVideoTransform(transform, null, 'join'), null);
  assert.equal(_applyVideoTransform(transform, undefined, 'join'), undefined);
});

test('transformed track is returned when the transform produces one', () => {
  const raw = makeTrack('raw');
  const blurred = makeTrack('blurred');
  const transform = (track, info) => {
    assert.equal(track, raw, 'raw track handed to the transform');
    assert.deepEqual(info, { reason: 'join' });
    return blurred;
  };
  const out = _applyVideoTransform(transform, raw, 'join');
  assert.equal(out, blurred);
  assert.equal(raw.readyState, 'live', 'raw track left alone — hook owns its lifecycle');
});

test('reason is forwarded per call site', () => {
  const seen = [];
  const transform = (_t, info) => { seen.push(info.reason); return null; };
  const raw = makeTrack();
  _applyVideoTransform(transform, raw, 'join');
  _applyVideoTransform(transform, raw, 'enable-camera');
  _applyVideoTransform(transform, raw, 'reacquire');
  assert.deepEqual(seen, ['join', 'enable-camera', 'reacquire']);
});

test('throwing transform → raw track + warn logged (call never breaks)', () => {
  const raw = makeTrack();
  const log = makeLogSpy();
  const transform = () => { throw new Error('WASM pipeline OOM'); };
  const out = _applyVideoTransform(transform, raw, 'enable-camera', log);
  assert.equal(out, raw, 'falls back to the raw track');
  assert.equal(log.calls.length, 1);
  assert.equal(log.calls[0].level, 'warn');
  assert.match(log.calls[0].msg, /transformVideoTrack threw/);
  assert.match(log.calls[0].msg, /enable-camera/, 'reason included for debuggability');
  assert.match(log.calls[0].msg, /WASM pipeline OOM/, 'original error surfaced');
});

test('throwing transform with NO log wired still returns raw (log optional)', () => {
  const raw = makeTrack();
  const transform = () => { throw new Error('boom'); };
  assert.equal(_applyVideoTransform(transform, raw, 'join'), raw);
  assert.equal(_applyVideoTransform(transform, raw, 'join', undefined), raw);
});

test('a throwing LOGGER never breaks the call either', () => {
  const raw = makeTrack();
  const badLog = () => { throw new Error('logger exploded'); };
  const transform = () => { throw new Error('boom'); };
  assert.equal(_applyVideoTransform(transform, raw, 'join', badLog), raw);
});

test('falsy return → raw track', () => {
  const raw = makeTrack();
  const log = makeLogSpy();
  for (const falsy of [null, undefined, false, 0, '']) {
    assert.equal(_applyVideoTransform(() => falsy, raw, 'join', log), raw);
  }
  assert.equal(log.calls.length, 0, 'falsy fallback is silent — not an error');
});

test('non-track return (no .stop) → raw track', () => {
  const raw = makeTrack();
  assert.equal(_applyVideoTransform(() => ({}), raw, 'join'), raw);
  assert.equal(_applyVideoTransform(() => ({ kind: 'video' }), raw, 'join'), raw);
  assert.equal(_applyVideoTransform(() => 42, raw, 'join'), raw);
  assert.equal(_applyVideoTransform(() => 'not-a-track', raw, 'join'), raw);
});

test('track-shaped is duck-typed on .stop — canvas/insertable outputs pass', () => {
  const raw = makeTrack();
  // Minimal duck: only .stop. Real canvas-capture tracks obviously have
  // more, but the gate must not demand instanceof MediaStreamTrack
  // (unavailable in workers/tests, hostile to wrappers).
  const duck = { stop() { /* */ } };
  assert.equal(_applyVideoTransform(() => duck, raw, 'reacquire'), duck);
});

test('returning the raw track itself is a clean identity transform', () => {
  const raw = makeTrack();
  const out = _applyVideoTransform((t) => t, raw, 'join');
  assert.equal(out, raw);
});
