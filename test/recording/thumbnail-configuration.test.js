'use strict';
/**
 * Recording-configuration `thumbnailConfiguration` (IVS interval
 * thumbnails): validation, the stored normal form, how a request applies
 * onto a stored configuration, and the safe default for a missing or
 * malformed stored block.
 *
 * Run: node --test test/recording/thumbnail-configuration.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  thumbnailConfigurationError,
  normalizeThumbnailConfiguration,
  applyThumbnailConfiguration,
  effectiveThumbnailConfiguration,
  targetHeight,
  thumbnailKeyPrefix,
  sequentialThumbnailKey,
  latestThumbnailKey,
} = require('../../src/recording/thumbnailConfiguration');

describe('thumbnailConfiguration validation', () => {
  it('accepts the IVS fields and their documented ranges', () => {
    for (const ok of [
      {},
      { recordingMode: 'DISABLED' },
      { recordingMode: 'INTERVAL', targetIntervalSeconds: 1, storage: ['SEQUENTIAL'] },
      { recordingMode: 'INTERVAL', targetIntervalSeconds: 60, storage: ['LATEST', 'SEQUENTIAL'], resolution: 'FULL_HD' },
      { resolution: 'LOWEST_RESOLUTION' },
      { resolution: null },
    ]) {
      assert.equal(thumbnailConfigurationError(ok), null, JSON.stringify(ok));
    }
    assert.equal(thumbnailConfigurationError(undefined), null);
    assert.equal(thumbnailConfigurationError(null), null);
  });

  it('refuses bad shapes, out-of-range intervals, unknown values and unknown fields', () => {
    const cases = [
      ['x', /must be an object/],
      [[], /must be an object/],
      [{ recordingMode: 'ON' }, /recordingMode/],
      [{ targetIntervalSeconds: 0 }, /1 to 60/],
      [{ targetIntervalSeconds: 61 }, /1 to 60/],
      [{ targetIntervalSeconds: 2.5 }, /1 to 60/],
      [{ targetIntervalSeconds: '10' }, /1 to 60/],
      [{ storage: [] }, /non-empty/],
      [{ storage: 'LATEST' }, /non-empty/],
      [{ storage: ['ALL'] }, /storage entries/],
      [{ storage: ['LATEST', 'LATEST'] }, /repeat/],
      [{ resolution: '4K' }, /resolution/],
      [{ intervalSeconds: 10 }, /intervalSeconds is not a known field/],
    ];
    for (const [value, re] of cases) {
      assert.match(thumbnailConfigurationError(value), re, JSON.stringify(value));
    }
  });
});

describe('thumbnailConfiguration normal form', () => {
  it('fills IVS defaults: INTERVAL every 60 s, SEQUENTIAL, source resolution', () => {
    assert.deepEqual(normalizeThumbnailConfiguration({}), {
      recordingMode: 'INTERVAL', targetIntervalSeconds: 60, storage: ['SEQUENTIAL'],
    });
  });

  it('keeps given fields and orders storage canonically', () => {
    assert.deepEqual(
      normalizeThumbnailConfiguration({ targetIntervalSeconds: 5, storage: ['LATEST', 'SEQUENTIAL'], resolution: 'HD' }),
      { recordingMode: 'INTERVAL', targetIntervalSeconds: 5, storage: ['SEQUENTIAL', 'LATEST'], resolution: 'HD' },
    );
  });

  it('throws on an invalid block', () => {
    assert.throws(() => normalizeThumbnailConfiguration({ targetIntervalSeconds: 99 }), /1 to 60/);
  });
});

describe('applying a request onto a stored recording configuration', () => {
  it('undefined keeps the stored block, null removes it, a value replaces it normalized', () => {
    const stored = { enabled: true, thumbnailConfiguration: { recordingMode: 'INTERVAL', targetIntervalSeconds: 10, storage: ['LATEST'] } };

    const kept = { ...stored };
    assert.equal(applyThumbnailConfiguration(kept, undefined), null);
    assert.deepEqual(kept.thumbnailConfiguration, stored.thumbnailConfiguration);

    const removed = { ...stored };
    assert.equal(applyThumbnailConfiguration(removed, null), null);
    assert.equal('thumbnailConfiguration' in removed, false);

    const replaced = { ...stored };
    assert.equal(applyThumbnailConfiguration(replaced, { targetIntervalSeconds: 30 }), null);
    assert.deepEqual(replaced.thumbnailConfiguration, { recordingMode: 'INTERVAL', targetIntervalSeconds: 30, storage: ['SEQUENTIAL'] });
  });

  it('an invalid value returns the error and leaves the configuration alone', () => {
    const cfg = { enabled: true };
    assert.match(applyThumbnailConfiguration(cfg, { storage: ['X'] }), /storage/);
    assert.deepEqual(cfg, { enabled: true });
  });
});

describe('what a recording does with its channel configuration', () => {
  it('no block, or a block that does not validate, records no interval thumbnails', () => {
    assert.deepEqual(effectiveThumbnailConfiguration(undefined), { recordingMode: 'DISABLED' });
    assert.deepEqual(effectiveThumbnailConfiguration({ enabled: true }), { recordingMode: 'DISABLED' });
    assert.deepEqual(effectiveThumbnailConfiguration({ thumbnailConfiguration: { targetIntervalSeconds: 0 } }), { recordingMode: 'DISABLED' });
    assert.deepEqual(effectiveThumbnailConfiguration({ thumbnailConfiguration: 'INTERVAL' }), { recordingMode: 'DISABLED' });
  });

  it('a stored block is used in its normal form', () => {
    assert.deepEqual(effectiveThumbnailConfiguration({ thumbnailConfiguration: { storage: ['LATEST'] } }),
      { recordingMode: 'INTERVAL', targetIntervalSeconds: 60, storage: ['LATEST'] });
  });

  it('resolution names map to a bounded set of heights; absent is source', () => {
    assert.equal(targetHeight('LOWEST_RESOLUTION'), 360);
    assert.equal(targetHeight('SD'), 480);
    assert.equal(targetHeight('HD'), 720);
    assert.equal(targetHeight('FULL_HD'), 1080);
    assert.equal(targetHeight(undefined), null);
  });
});

describe('storage layout', () => {
  it('sits in the recording\'s own key directory, IVS-style', () => {
    const prefix = thumbnailKeyPrefix('arn:aws:ivs:us-east-1:1:channel/abc', '2026-11-10T10-00-00-000Z-0a1b2c3d');
    assert.equal(prefix, 'arn_aws_ivs_us-east-1_1_channel_abc/2026-11-10T10-00-00-000Z-0a1b2c3d/media');
    assert.equal(sequentialThumbnailKey(prefix, 7), `${prefix}/thumbnails/thumb7.jpg`);
    assert.equal(latestThumbnailKey(prefix), `${prefix}/latest_thumbnail/thumb.jpg`);
  });
});
