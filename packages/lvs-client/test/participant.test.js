import test from 'node:test';
import assert from 'node:assert/strict';

import { LvsParticipant, normalizeParticipantId, isScreenSuffix } from '../src/participant.js';

test('normalizeParticipantId strips :screen suffix', () => {
  assert.equal(normalizeParticipantId('alice'), 'alice');
  assert.equal(normalizeParticipantId('alice:screen'), 'alice');
  assert.equal(normalizeParticipantId('alice:screen:screen'), 'alice:screen');
  assert.equal(normalizeParticipantId(''), '');
});

test('isScreenSuffix detects the :screen suffix only', () => {
  assert.equal(isScreenSuffix('alice'), false);
  assert.equal(isScreenSuffix('alice:screen'), true);
  assert.equal(isScreenSuffix(':screen'), true);
  assert.equal(isScreenSuffix(null), false);
});

test('LvsParticipant.tracks management', () => {
  const p = new LvsParticipant({ id: 'alice' });
  const t1 = { kind: 'video' };
  const t2 = { kind: 'audio' };
  const t3 = { kind: 'screen' };
  p._addTrack(t1);
  p._addTrack(t2);
  p._addTrack(t1); // dedup
  assert.equal(p.tracks.length, 2);
  assert.equal(p.getTrack('video'), t1);
  assert.equal(p.getTrack('audio'), t2);
  assert.equal(p.getTrack('screen'), null);
  assert.equal(p.hasScreenShare, false);
  p._addTrack(t3);
  assert.equal(p.hasScreenShare, true);
  p._removeTrack(t1);
  assert.equal(p.tracks.length, 2);
});
