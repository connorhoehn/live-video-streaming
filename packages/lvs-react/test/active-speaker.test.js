/**
 * Speaker state behind useLVSHangout's dominantSpeakerId / audioLevels /
 * speakingParticipantIds. The hook itself is not rendered here (no React DOM
 * in node:test, same as the other hook tests); the reducer it feeds from
 * lvs-client's activeSpeakerChanged / audioLevels events is.
 *
 * Run: node --test test/active-speaker.test.js
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  EMPTY_SPEAKER_STATE, reduceSpeakerState, speakingParticipantIds,
} from '../src/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('dominant speaker changes, and an unchanged id keeps the same state object', () => {
  let s = EMPTY_SPEAKER_STATE;
  s = reduceSpeakerState(s, { type: 'dominant', participantId: 'bob' });
  assert.equal(s.dominantSpeakerId, 'bob');
  const same = reduceSpeakerState(s, { type: 'dominant', participantId: 'bob' });
  assert.equal(same, s, 'no re-render for a repeated speaker');
  s = reduceSpeakerState(s, { type: 'dominant', participantId: null });
  assert.equal(s.dominantSpeakerId, null);
});

test('levels: only speakers are kept, loudest first; identical reports are no-ops', () => {
  let s = reduceSpeakerState(EMPTY_SPEAKER_STATE, {
    type: 'levels',
    levels: [
      { participantId: 'carol', audioLevel: 0.02 },
      { participantId: 'bob', audioLevel: 0.3 },
      { participantId: 'dan', audioLevel: 0 },
      { participantId: undefined, audioLevel: 0.5 },
    ],
  });
  assert.deepEqual({ ...s.audioLevels }, { carol: 0.02, bob: 0.3 });
  assert.deepEqual(speakingParticipantIds(s), ['bob', 'carol']);
  const again = reduceSpeakerState(s, {
    type: 'levels',
    levels: [{ participantId: 'bob', audioLevel: 0.3 }, { participantId: 'carol', audioLevel: 0.02 }],
  });
  assert.equal(again, s);
  s = reduceSpeakerState(s, { type: 'levels', levels: [] });
  assert.deepEqual(speakingParticipantIds(s), []);
  assert.equal(s.dominantSpeakerId, null);
});

test('reset returns the empty state', () => {
  const s = reduceSpeakerState(EMPTY_SPEAKER_STATE, { type: 'dominant', participantId: 'bob' });
  assert.equal(reduceSpeakerState(s, { type: 'reset' }), EMPTY_SPEAKER_STATE);
});

test('useLVSHangout listens for the lvs-client events and returns the fields', () => {
  const src = fs.readFileSync(path.join(here, '../src/useLVSHangout.js'), 'utf8');
  for (const ev of ['activeSpeakerChanged', 'audioLevels']) {
    assert.match(src, new RegExp(`client\\.on\\('${ev}'`), `useLVSHangout does not subscribe to ${ev}`);
  }
  const dts = fs.readFileSync(path.join(here, '../src/index.d.ts'), 'utf8');
  for (const field of ['dominantSpeakerId', 'audioLevels', 'speakingParticipantIds']) {
    assert.match(src, new RegExp(`\\b${field}[,:]`), `useLVSHangout does not return ${field}`);
    assert.match(dts, new RegExp(`\\b${field}:`), `UseLVSHangoutResult does not declare ${field}`);
  }
});
