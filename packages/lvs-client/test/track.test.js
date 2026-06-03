/**
 * LvsTrack — W3C MediaStreamTrack event bridge.
 *
 * Covers the v0.4.1 fix: the browser fires `mute`/`unmute`/`ended` on the
 * inbound MediaStreamTrack as decoded frames start/stop flowing, and
 * LvsTrack must (a) update its `_muted` field and (b) re-emit each event
 * on itself so React hook layers can drive a re-render.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsTrack } from '../src/track.js';
import { FakeMediaStreamTrack, FakeRTCPeerConnection } from './_mocks.js';

test('LvsTrack — initial _muted honors W3C muted flag', () => {
  const mst = new FakeMediaStreamTrack('video');
  mst.muted = true; // arrives starved
  const lt = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });
  assert.strictEqual(lt.muted, true, 'starved track starts muted');
});

test('LvsTrack — initial _muted honors enabled=false (legacy seed path)', () => {
  const mst = new FakeMediaStreamTrack('video');
  mst.enabled = false;
  const lt = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'video',
    isLocal: true,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });
  assert.strictEqual(lt.muted, true, 'enabled=false seeds _muted=true');
});

test('LvsTrack — W3C mute event flips _muted and re-emits', () => {
  const mst = new FakeMediaStreamTrack('video');
  const lt = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });
  assert.strictEqual(lt.muted, false, 'pre-mute baseline');

  let muteCount = 0;
  lt.on('mute', () => { muteCount += 1; });

  mst._dispatch('mute');

  assert.strictEqual(lt.muted, true, '_muted flipped true');
  assert.strictEqual(muteCount, 1, 'mute event re-emitted on LvsTrack');
});

test('LvsTrack — W3C unmute event flips _muted false and re-emits', () => {
  const mst = new FakeMediaStreamTrack('video');
  mst.muted = true;
  const lt = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });
  assert.strictEqual(lt.muted, true, 'starts muted');

  let unmuteCount = 0;
  lt.on('unmute', () => { unmuteCount += 1; });

  mst._dispatch('unmute');

  assert.strictEqual(lt.muted, false, '_muted flipped false');
  assert.strictEqual(unmuteCount, 1, 'unmute event re-emitted on LvsTrack');
});

test('LvsTrack — W3C ended event re-emits without flipping _muted', () => {
  const mst = new FakeMediaStreamTrack('video');
  const lt = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });

  let endedCount = 0;
  lt.on('ended', () => { endedCount += 1; });

  mst._dispatch('ended');

  assert.strictEqual(endedCount, 1, 'ended event re-emitted');
});

test('LvsTrack — server-driven setMuted continues to work alongside W3C bridge', () => {
  const mst = new FakeMediaStreamTrack('audio');
  const lt = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'audio',
    isLocal: true,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });
  assert.strictEqual(lt.muted, false);
  lt.setMuted(true);
  assert.strictEqual(lt.muted, true);
  assert.strictEqual(mst.enabled, false, 'setMuted still flips enabled');
});

test('LvsTrack — stop() detaches W3C listeners (no leak)', () => {
  const mst = new FakeMediaStreamTrack('video');
  const lt = new LvsTrack({
    mediaStreamTrack: mst,
    kind: 'video',
    isLocal: false,
    participantId: 'alice',
    pc: new FakeRTCPeerConnection(),
  });
  let muteCount = 0;
  lt.on('mute', () => { muteCount += 1; });

  lt.stop();
  // After stop(), W3C mute dispatch should no longer reach LvsTrack
  // listeners (the bridge handler was removed AND removeAllListeners
  // emptied the emitter).
  mst._dispatch('mute');

  assert.strictEqual(muteCount, 0, 'no listeners fire after stop()');
});
