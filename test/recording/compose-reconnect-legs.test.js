/**
 * Compose with several legs for one participant.
 *
 * A participant who reconnects mid-recording gets a new leg in the same
 * recording. Compose builds one tile per active leg per presence window, so
 * where the old leg's end and the new leg's start overlap (the new producer
 * is registered before the old publisher is retired) the participant showed
 * up as two tiles. The plan now gives each participant one tile at a time:
 * the earlier leg is cut at the later one's start (video windows and the
 * audio mix alike). A gap between legs stays a gap.
 *
 * Run: node --test test/recording/compose-reconnect-legs.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const RecordingManager = require('../../src/recording/RecordingManager');
const { separateParticipantLegs } = require('../../src/recording/composeLayout');

function manager() {
  return new RecordingManager({
    router: null,
    transportManager: { transports: new Map() },
    channelStore: null,
    roomManager: null,
    meshPipeManager: null,
    webhookDispatcher: null,
    coordination: null,
    uploadRetry: null,
    recordingRepair: null,
    streamEventsHub: null,
    outputDir: os.tmpdir(),
  });
}

const kept = (ids) => ids.map((legId) => ({ legId, file: `/s/peer_${legId}.mp4`, hasVideo: true, hasAudio: true }));

describe('separateParticipantLegs', () => {
  it('cuts an overlapping earlier leg of the same participant at the later start', () => {
    const out = separateParticipantLegs([
      { legId: 'leg-001', participantId: 'alice', startedAtMs: 0, endedAtMs: 10500 },
      { legId: 'leg-002', participantId: 'bob', startedAtMs: 0, endedAtMs: 30000 },
      { legId: 'leg-003', participantId: 'alice', startedAtMs: 10000, endedAtMs: 30000 },
    ]);
    assert.deepStrictEqual(out.map((l) => [l.legId, l.startedAtMs, l.endedAtMs]), [
      ['leg-001', 0, 10000], ['leg-002', 0, 30000], ['leg-003', 10000, 30000],
    ]);
    assert.strictEqual(out[0].clippedFromMs, 10500);
    assert.strictEqual(out[2].clippedFromMs, undefined);
  });

  it('leaves gaps, other participants and unidentified legs alone', () => {
    const legs = [
      { legId: 'leg-001', participantId: 'alice', startedAtMs: 0, endedAtMs: 8000 },
      { legId: 'leg-002', participantId: 'alice', startedAtMs: 12000, endedAtMs: 30000 },
      { legId: 'leg-003', participantId: null, startedAtMs: 0, endedAtMs: 30000 },
      { legId: 'leg-004', participantId: null, startedAtMs: 5000, endedAtMs: 30000 },
    ];
    assert.deepStrictEqual(separateParticipantLegs(legs), legs);
  });
});

describe('windowed compose plan with a reconnecting participant', () => {
  it('never shows the same participant twice in one window', () => {
    const plan = manager()._buildWindowedComposePlan({
      kept: kept(['leg-001', 'leg-002', 'leg-003']),
      tracks: [
        { legId: 'leg-001', participantId: 'alice', startedAtMs: 0, endedAtMs: 10500 },
        { legId: 'leg-002', participantId: 'bob', startedAtMs: 0, endedAtMs: 30000 },
        { legId: 'leg-003', participantId: 'alice', startedAtMs: 10000, endedAtMs: 30000 },
      ],
      recordingDurationMs: 30000,
      segDir: '/s',
      composedTmp: '/s/composed.mp4.tmp-J',
      jobId: 'J',
    });
    // Two people → a 2×1 grid throughout; three tiles would be 2×2.
    assert.strictEqual(plan.maxCols, 2);
    assert.strictEqual(plan.maxRows, 1);
    for (const w of plan.windows) {
      assert.ok(!(w.activeLegIds.includes('leg-001') && w.activeLegIds.includes('leg-003')),
        `window ${w.startMs}-${w.endMs} shows alice twice`);
    }
    assert.strictEqual(plan.plannedDurationMs, 30000);
    // The cut leg's audio stops where the new leg's starts.
    const audio = plan.audioArgv.join(' ');
    assert.match(audio, /\[0:a\]asetpts=PTS-STARTPTS,atrim=end=10\.000,adelay=0\|0\[a0\]/);
    assert.doesNotMatch(audio, /\[1:a\][^;]*atrim/);
  });

  it('a gap while the participant was away is a window without them', () => {
    const plan = manager()._buildWindowedComposePlan({
      kept: kept(['leg-001', 'leg-002', 'leg-003']),
      tracks: [
        { legId: 'leg-001', participantId: 'alice', startedAtMs: 0, endedAtMs: 8000 },
        { legId: 'leg-002', participantId: 'bob', startedAtMs: 0, endedAtMs: 30000 },
        { legId: 'leg-003', participantId: 'alice', startedAtMs: 12000, endedAtMs: 30000 },
      ],
      recordingDurationMs: 30000,
      segDir: '/s',
      composedTmp: '/s/composed.mp4.tmp-K',
      jobId: 'K',
    });
    assert.deepStrictEqual(plan.windows.map((w) => [w.startMs, w.endMs, w.activeLegIds]), [
      [0, 8000, ['leg-001', 'leg-002']],
      [8000, 12000, ['leg-002']],
      [12000, 30000, ['leg-002', 'leg-003']],
    ]);
  });
});
