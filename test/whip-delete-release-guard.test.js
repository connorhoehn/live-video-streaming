/**
 * Unit tests for shouldReleaseArnOnDelete (src/api/channels/index.js).
 *
 * Regression for the BUG #4 race surfaced by the 2026-06-04 screen-share
 * fan-out sweep: pre-c8a0c22 the WHIP DELETE handler unconditionally
 * called releaseChannel(arn) after every transport teardown. Pre-fix
 * this was masked because camera+screen shared one transport (the
 * `memberId`-precedence collapse). Post-fix (camera and screen on
 * independent transports), stopping screen-share would unclaim the arn
 * while the camera is still publishing — a sibling pod could then
 * claim the arn for itself, splitting ownership.
 *
 * The helper keeps ownership when ANY participant in the room still has
 * producers, and releases when the last publisher leaves (or the room
 * has been auto-closed).
 */

const assert = require('assert');
const { describe, it } = require('node:test');
const { shouldReleaseArnOnDelete } = require('../src/api/channels');

function makeRoom(participants) {
  return {
    participants: new Map(
      participants.map(([id, producerCount]) => [
        id,
        {
          id,
          producers: new Map(
            Array.from({ length: producerCount }, (_, i) => [`prod-${id}-${i}`, {}]),
          ),
        },
      ]),
    ),
  };
}

describe('shouldReleaseArnOnDelete', () => {
  it('releases when room is null (already auto-closed)', () => {
    assert.strictEqual(shouldReleaseArnOnDelete(null), true);
    assert.strictEqual(shouldReleaseArnOnDelete(undefined), true);
  });

  it('releases when room has no remaining participants', () => {
    const room = makeRoom([]);
    assert.strictEqual(shouldReleaseArnOnDelete(room), true);
  });

  it('releases when remaining participants exist but none own producers', () => {
    // Subscribers / observers count as participants in the room map but
    // shouldn't gate ownership — only publishers do.
    const room = makeRoom([['subscriber-1', 0], ['subscriber-2', 0]]);
    assert.strictEqual(shouldReleaseArnOnDelete(room), true);
  });

  it('KEEPS ownership when at least one sibling publisher transport remains', () => {
    // Alice stops screen-share. Her camera participant still has 2
    // producers (audio + video). releaseChannel must NOT fire.
    const room = makeRoom([['alice', 2]]);
    assert.strictEqual(shouldReleaseArnOnDelete(room), false);
  });

  it('KEEPS ownership when co-publishers are still in the room', () => {
    // Hangout: Alice DELETEs her transport. Bob + Carol are still
    // publishing. releaseChannel must NOT fire.
    const room = makeRoom([['bob', 2], ['carol', 2]]);
    assert.strictEqual(shouldReleaseArnOnDelete(room), false);
  });

  it('KEEPS ownership when a participant exists with even ONE producer', () => {
    // Edge: one publisher, one producer (audio-only call).
    const room = makeRoom([['solo', 1]]);
    assert.strictEqual(shouldReleaseArnOnDelete(room), false);
  });

  it('is defensive against malformed participant entries', () => {
    // Defense: a participant entry missing the producers Map (shouldn't
    // happen but the helper must not crash and must not falsely keep
    // ownership over a corrupt entry).
    const room = {
      participants: new Map([
        ['ghost-1', {}],
        ['ghost-2', { producers: null }],
        ['ghost-3', { producers: undefined }],
      ]),
    };
    assert.strictEqual(shouldReleaseArnOnDelete(room), true);
  });

  it('mixes: publisher + pure subscribers → keep ownership', () => {
    const room = makeRoom([['alice', 2], ['viewer-1', 0], ['viewer-2', 0]]);
    assert.strictEqual(shouldReleaseArnOnDelete(room), false);
  });
});
