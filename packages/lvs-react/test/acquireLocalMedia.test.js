/**
 * A busy camera must not cost you the call.
 *
 * Another app holding the webcam — a second tab, Zoom, Photo Booth — rejects
 * the whole getUserMedia, so asking for video AND audio got you neither. The
 * session then goes to `failed` and HangoutOverlay tears it down, which
 * presents as a call button that appears to do nothing: the click joins, ends
 * ~320ms later, and the real reason never reaches the person.
 *
 * Observed live as NotReadableError "Could not start video source", with
 * audio-only opening fine on the same machine a second later.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { acquireLocalMedia } from '../src/useLVSHangout.js';

const AV = { audio: true, video: { width: { ideal: 1280 } } };
const AUDIO_STREAM = { id: 'audio-only' };
const AV_STREAM = { id: 'audio-video' };

function mockGum(impl) {
  const calls = [];
  // Node ships its own read-only `navigator`, so plain assignment throws.
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        async getUserMedia(c) { calls.push(c); return impl(c); },
      },
    },
  });
  return calls;
}

const busy = (name = 'NotReadableError') => {
  const e = new Error('Could not start video source');
  e.name = name;
  return e;
};

test('returns the stream when everything opens', async () => {
  const calls = mockGum(async () => AV_STREAM);
  const out = await acquireLocalMedia(AV);
  assert.equal(out.stream, AV_STREAM);
  assert.equal(out.videoUnavailable, null);
  assert.equal(out.error, null);
  assert.equal(calls.length, 1);
});

test('falls back to audio when the camera is held by something else', async () => {
  const calls = mockGum(async (c) => { if (c.video) throw busy(); return AUDIO_STREAM; });
  const out = await acquireLocalMedia(AV);

  assert.equal(out.stream, AUDIO_STREAM);
  // NOT an error: the call is up, and consumers treat `error` as fatal —
  // which is exactly how the whole call was being destroyed.
  assert.equal(out.error, null);
  assert.match(out.videoUnavailable, /camera unavailable/i);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].video, false);
  assert.equal(calls[1].audio, true);
});

for (const name of ['TrackStartError', 'AbortError']) {
  test(`treats ${name} as a busy camera too`, async () => {
    mockGum(async (c) => { if (c.video) throw busy(name); return AUDIO_STREAM; });
    const out = await acquireLocalMedia(AV);
    assert.equal(out.stream, AUDIO_STREAM);
  });
}

test('does not retry when permission was refused — nothing left to join with', async () => {
  const calls = mockGum(async () => { throw busy('NotAllowedError'); });
  const out = await acquireLocalMedia(AV);
  assert.equal(out.stream, null);
  assert.match(out.error, /could not start video source/i);
  assert.equal(calls.length, 1);
});

test('does not retry an audio-only request — dropping video leaves nothing', async () => {
  const calls = mockGum(async () => { throw busy(); });
  const out = await acquireLocalMedia({ audio: true });
  assert.equal(out.stream, null);
  assert.equal(calls.length, 1);
});

test('reports the audio failure when the fallback fails too', async () => {
  mockGum(async (c) => {
    if (c.video) throw busy();
    const e = new Error('No microphone found'); e.name = 'NotFoundError'; throw e;
  });
  const out = await acquireLocalMedia(AV);
  assert.equal(out.stream, null);
  assert.match(out.error, /no microphone/i);
  assert.equal(out.videoUnavailable, null);
});
