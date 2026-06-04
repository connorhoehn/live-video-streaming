/**
 * Unit tests for computeSustainedPliInterval (whep.js).
 *
 * Locks the hangout-N scaling contract: the WHEP sustained-PLI cadence
 * backs off linearly with per-transport video consumer count so the
 * in-channel PLI rate stays bounded at high N. Live-stream (1 video
 * consumer per WHEP transport) is unaffected.
 */

const assert = require('assert');
const { describe, it } = require('node:test');
const { computeSustainedPliInterval } = require('../src/api/channels/whep');

describe('whep.computeSustainedPliInterval', () => {
  it('returns base interval when there is 1 video consumer (live-stream)', () => {
    // 1:N broadcast — each subscriber gets ONE video consumer. Cadence
    // is unchanged so packet-loss recovery stays at the historical 2s.
    assert.strictEqual(computeSustainedPliInterval(2000, 1), 2000);
    assert.strictEqual(computeSustainedPliInterval(1500, 1), 1500);
  });

  it('adds 1s per additional video consumer above 1', () => {
    // N=3 hangout: each WHEP has 2 video consumers.
    assert.strictEqual(computeSustainedPliInterval(2000, 2), 3000);
    // N=4 hangout: 3 video consumers.
    assert.strictEqual(computeSustainedPliInterval(2000, 3), 4000);
    // N=5 hangout: 4 video consumers — primary target of the fix.
    assert.strictEqual(computeSustainedPliInterval(2000, 4), 5000);
    // N=9 hangout: 8 video consumers.
    assert.strictEqual(computeSustainedPliInterval(2000, 8), 9000);
  });

  it('treats 0 / negative / non-finite consumer count as 1 (no scaling)', () => {
    // Defense: requestKeyFrames isn't even called when videoConsumers is
    // empty, but the helper should never throw on a stale-call edge case.
    assert.strictEqual(computeSustainedPliInterval(2000, 0), 2000);
    assert.strictEqual(computeSustainedPliInterval(2000, -3), 2000);
    assert.strictEqual(computeSustainedPliInterval(2000, NaN), 2000);
  });

  it('falls back to 2000ms when base interval is non-finite or non-positive', () => {
    // Defense: env mis-config (WHEP_SUSTAINED_PLI_INTERVAL_MS=abc) yields
    // NaN through parseInt; the helper still produces a usable cadence.
    assert.strictEqual(computeSustainedPliInterval(NaN, 1), 2000);
    assert.strictEqual(computeSustainedPliInterval(0, 1), 2000);
    assert.strictEqual(computeSustainedPliInterval(-500, 1), 2000);
    // Scaling still applies on top of the recovered base.
    assert.strictEqual(computeSustainedPliInterval(NaN, 4), 5000);
  });

  it('respects a custom base interval', () => {
    // Operator may tune WHEP_SUSTAINED_PLI_INTERVAL_MS for a specific
    // deployment (e.g. higher-loss network → tighter cadence).
    assert.strictEqual(computeSustainedPliInterval(1000, 1), 1000);
    assert.strictEqual(computeSustainedPliInterval(1000, 4), 4000);
    assert.strictEqual(computeSustainedPliInterval(3000, 4), 6000);
  });
});
