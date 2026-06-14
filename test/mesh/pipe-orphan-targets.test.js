/**
 * Unit tests for computePipeOrphanTargets (Wave 9.5).
 *
 * Silent-regression risk: the sfu_pipe_orphan_targets gauge is the primary
 * signal for the SfuPipeOrphanTargetsHigh alert. If computePipeOrphanTargets
 * starts returning wrong counts (e.g. always 0), the alert never fires even
 * when RoomMembership leaks are accumulating stale pipe sessions — operators
 * won't know until black-screen complaints arrive.
 *
 * The function lives in src/observability/fanoutSnapshot.js and is called
 * from both the WHEP handler (on session setup/teardown) and the WHIP
 * handler (on producer add). It takes:
 *   - meshPipeManager: must have pipedProducers Map<id, {roomId, kind, ...}>
 *   - transportManager: must expose transports Map or transportsForArn()
 *
 * An "orphan" is an arn for which this pod holds at least one piped producer
 * but has zero local consumer transports — meaning a producer was fanned in
 * from a remote pod when no viewer wanted it (or the viewer since left without
 * cleaning up the RoomMembership mark).
 *
 * Run: node --test test/mesh/pipe-orphan-targets.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');

const { computePipeOrphanTargets } = require('../../src/observability/fanoutSnapshot');

// ─── Mock builders ─────────────────────────────────────────────────────────────

/**
 * Build a minimal meshPipeManager stub.
 * pipedEntries is an array of { id, roomId, kind } objects — mirrors the
 * shape written by MeshPipeManager.handleRemoteProduce().
 */
function makeMeshPipeManager(pipedEntries = []) {
  const pipedProducers = new Map();
  for (const entry of pipedEntries) {
    pipedProducers.set(entry.id, { roomId: entry.roomId, kind: entry.kind || 'video' });
  }
  return { pipedProducers };
}

/**
 * Build a minimal transportManager stub.
 * consumerEntries is an array of { transportId, roomId, consumersSize } objects.
 * Uses the back-compat transports Map path (no transportsForArn index), which
 * is the same path exercised by test mocks throughout the codebase.
 */
function makeTransportManager(consumerEntries = []) {
  const transports = new Map();
  for (const e of consumerEntries) {
    transports.set(e.transportId, {
      roomId: e.roomId,
      transport: {
        appData: {
          consumers: {
            size: e.consumersSize != null ? e.consumersSize : 1,
          },
        },
      },
    });
  }
  return { transports };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('computePipeOrphanTargets', () => {

  it('case 1: no pipes, no producers → returns 0', () => {
    const mpm = makeMeshPipeManager([]);
    const tm = makeTransportManager([]);
    assert.strictEqual(computePipeOrphanTargets(mpm, tm), 0);
  });

  it('case 2: pipe to arn with matching local consumer → not orphan', () => {
    // One piped producer for arn-A AND one consumer transport for arn-A.
    // The pod has a viewer, so this pipe is legitimate.
    const mpm = makeMeshPipeManager([
      { id: 'prod-1', roomId: 'arn:A', kind: 'video' },
    ]);
    const tm = makeTransportManager([
      { transportId: 't-1', roomId: 'arn:A', consumersSize: 1 },
    ]);
    assert.strictEqual(computePipeOrphanTargets(mpm, tm), 0);
  });

  it('case 3: pipe to arn with no local consumer → orphan', () => {
    // Piped producer arrived for arn-B but zero consumer transports exist for it
    // on this pod — the viewer that triggered the fan-out already left (or the
    // RoomMembership mark was never cleaned up).
    const mpm = makeMeshPipeManager([
      { id: 'prod-2', roomId: 'arn:B', kind: 'video' },
    ]);
    const tm = makeTransportManager([]);
    assert.strictEqual(computePipeOrphanTargets(mpm, tm), 1);
  });

  it('case 4: pipe to arn where no transport for that arn exists → orphan', () => {
    // Consumer transport exists but for a DIFFERENT arn — arn-C's pipe is orphaned.
    const mpm = makeMeshPipeManager([
      { id: 'prod-3', roomId: 'arn:C', kind: 'audio' },
    ]);
    const tm = makeTransportManager([
      { transportId: 't-2', roomId: 'arn:D', consumersSize: 2 },
    ]);
    assert.strictEqual(computePipeOrphanTargets(mpm, tm), 1);
  });

  it('case 5: producer exists locally (no pipe) → not orphan (downstream job)', () => {
    // computePipeOrphanTargets only inspects pipedProducers (the receiving side).
    // A local producer without any pipe to this pod does not count here; that's
    // the sending side's responsibility via fanOutProducer / viewer-filter.
    const mpm = makeMeshPipeManager([]);   // no remote-fan-in
    const tm = makeTransportManager([
      { transportId: 't-3', roomId: 'arn:E', consumersSize: 3 },
    ]);
    assert.strictEqual(computePipeOrphanTargets(mpm, tm), 0);
  });

  it('case 6: empty roomMembership analogue — all pipes are orphans', () => {
    // Three piped producers for three distinct arns, none have consumers.
    const mpm = makeMeshPipeManager([
      { id: 'prod-a', roomId: 'arn:F1', kind: 'video' },
      { id: 'prod-b', roomId: 'arn:F2', kind: 'audio' },
      { id: 'prod-c', roomId: 'arn:F3', kind: 'video' },
    ]);
    const tm = makeTransportManager([]);
    assert.strictEqual(computePipeOrphanTargets(mpm, tm), 3);
  });

  it('case 7: multiple pipes, mixed states — orphans counted correctly', () => {
    // arn:G1 → has consumers → not orphan
    // arn:G2 → no consumers → orphan
    // arn:G3 → has consumers (consumersSize=0, treated as 0) → orphan
    //   (note: consumer transport with size=0 means no actual consumers wired)
    // arn:G4 → two piped producers for same arn, no consumers → still 1 orphan arn
    const mpm = makeMeshPipeManager([
      { id: 'prod-g1', roomId: 'arn:G1', kind: 'video' },
      { id: 'prod-g2', roomId: 'arn:G2', kind: 'audio' },
      { id: 'prod-g3v', roomId: 'arn:G3', kind: 'video' },
      { id: 'prod-g4a', roomId: 'arn:G4', kind: 'video' },
      { id: 'prod-g4b', roomId: 'arn:G4', kind: 'audio' },  // second producer, same arn
    ]);
    const tm = makeTransportManager([
      { transportId: 't-g1', roomId: 'arn:G1', consumersSize: 2 },
      { transportId: 't-g3', roomId: 'arn:G3', consumersSize: 0 },  // transport present but no consumers
    ]);
    // G1 has consumers → 0
    // G2 has no transport at all → 1
    // G3 has transport but consumersSize=0 → 1
    // G4 has two piped producers, no consumer transport → 1 (de-duped by arn Set)
    assert.strictEqual(computePipeOrphanTargets(mpm, tm), 3);
  });

  it('case 8: idempotency — same inputs twice → same output', () => {
    const mpm = makeMeshPipeManager([
      { id: 'prod-h1', roomId: 'arn:H', kind: 'video' },
      { id: 'prod-h2', roomId: 'arn:I', kind: 'audio' },
    ]);
    const tm = makeTransportManager([
      { transportId: 't-h', roomId: 'arn:H', consumersSize: 1 },
    ]);
    const first  = computePipeOrphanTargets(mpm, tm);
    const second = computePipeOrphanTargets(mpm, tm);
    assert.strictEqual(first, second, 'result must be stable across repeated calls');
    assert.strictEqual(first, 1, 'arn:I has no consumer → 1 orphan');
  });

  // ─── Defensive cases ─────────────────────────────────────────────────────

  it('null meshPipeManager → returns 0 (defensive)', () => {
    assert.strictEqual(computePipeOrphanTargets(null, makeTransportManager([])), 0);
  });

  it('missing pipedProducers property → returns 0 (defensive)', () => {
    assert.strictEqual(computePipeOrphanTargets({}, makeTransportManager([])), 0);
  });

  it('pipedProducers entry with no roomId is skipped (does not throw)', () => {
    const mpm = { pipedProducers: new Map([['prod-bad', { kind: 'video' }]]) };
    const tm = makeTransportManager([]);
    assert.strictEqual(computePipeOrphanTargets(mpm, tm), 0,
      'entry missing roomId string must be skipped, not counted as orphan');
  });

  it('pipedProducers entry with empty roomId string is skipped', () => {
    const mpm = { pipedProducers: new Map([['prod-empty', { roomId: '', kind: 'video' }]]) };
    const tm = makeTransportManager([]);
    assert.strictEqual(computePipeOrphanTargets(mpm, tm), 0,
      'empty roomId must be filtered — fanoutSnapshot.js guards roomId.length > 0');
  });

  it('null transportManager → all piped arns counted as orphan', () => {
    // _localConsumerCount returns 0 when transportManager is null (defensive).
    const mpm = makeMeshPipeManager([
      { id: 'prod-null-tm', roomId: 'arn:NULL', kind: 'video' },
    ]);
    assert.strictEqual(computePipeOrphanTargets(mpm, null), 1);
  });
});
