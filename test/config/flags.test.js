/**
 * Unit tests for config/flags feature flag parsing.
 *
 * Migration flags (COORDINATION_KERNEL, COORDINATION_MEMBERSHIP,
 * COORDINATION_WORKERS, COORDINATION_OWNERSHIP, IS_COORDINATOR) have
 * been removed. Only permanent runtime toggles are tested here.
 *
 * The flags module reads process.env at require-time, so each test must
 * mutate env vars and then bust the require cache before re-requiring.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');

describe('config/flags', () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    // Clear all flag-related env vars
    delete process.env.COORDINATION_PLACEMENT;
    delete process.env.COORDINATION_WAL;
    delete process.env.COORDINATION_RECORDINGS_S3;
    delete process.env.HLS_INBAND_METADATA_ENABLED;
    delete process.env.RECORDING_GC_ENABLED;
    delete process.env.WHEP_REQUIRE_AUTH;
    // Clear module cache to force fresh require with new env
    delete require.cache[require.resolve('../../src/config/flags')];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    delete require.cache[require.resolve('../../src/config/flags')];
  });

  describe('boolean flag parsing', () => {
    it('should parse "on" as true', () => {
      process.env.COORDINATION_WAL = 'on';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, true);
    });

    it('should parse "1" as true', () => {
      process.env.COORDINATION_RECORDINGS_S3 = '1';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_RECORDINGS_S3, true);
    });

    it('should parse "yes" as true', () => {
      process.env.WHEP_REQUIRE_AUTH = 'yes';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.WHEP_REQUIRE_AUTH, true);
    });

    it('should parse "TRUE" (uppercase) as true', () => {
      process.env.COORDINATION_WAL = 'TRUE';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, true);
    });

    it('should parse "false" as false', () => {
      process.env.COORDINATION_WAL = 'false';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, false);
    });

    it('should parse "off" as false', () => {
      process.env.COORDINATION_WAL = 'off';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, false);
    });

    it('should parse "0" as false', () => {
      process.env.COORDINATION_WAL = '0';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, false);
    });

    it('should parse "no" as false', () => {
      process.env.COORDINATION_WAL = 'no';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, false);
    });

    it('should parse unknown value as false', () => {
      process.env.COORDINATION_WAL = 'maybe';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, false);
    });

    it('should use default false when env var unset', () => {
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, false);
      assert.strictEqual(flags.COORDINATION_RECORDINGS_S3, false);
      assert.strictEqual(flags.HLS_INBAND_METADATA_ENABLED, false);
      assert.strictEqual(flags.RECORDING_GC_ENABLED, true);
      // Default flipped to true by 4a877ee (WHEP requires a credential).
      assert.strictEqual(flags.WHEP_REQUIRE_AUTH, true);
    });
  });

  describe('string flag parsing', () => {
    it('should parse COORDINATION_PLACEMENT with valid value "local"', () => {
      process.env.COORDINATION_PLACEMENT = 'local';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_PLACEMENT, 'local');
    });

    it('should parse COORDINATION_PLACEMENT with valid value "hash"', () => {
      process.env.COORDINATION_PLACEMENT = 'hash';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_PLACEMENT, 'hash');
    });

    it('should parse COORDINATION_PLACEMENT with valid value "least-loaded"', () => {
      process.env.COORDINATION_PLACEMENT = 'least-loaded';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_PLACEMENT, 'least-loaded');
    });

    it('should throw when COORDINATION_PLACEMENT has invalid value', () => {
      process.env.COORDINATION_PLACEMENT = 'random';
      assert.throws(
        () => require('../../src/config/flags'),
        /flags: COORDINATION_PLACEMENT=random not in \[local,hash,least-loaded\]/
      );
    });

    it('should use default "local" when COORDINATION_PLACEMENT unset', () => {
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_PLACEMENT, 'local');
    });
  });

  describe('all exported flags', () => {
    it('should export all current feature flags', () => {
      const flags = require('../../src/config/flags');
      assert.strictEqual(typeof flags.COORDINATION_PLACEMENT, 'string');
      assert.strictEqual(typeof flags.COORDINATION_WAL, 'boolean');
      assert.strictEqual(typeof flags.COORDINATION_RECORDINGS_S3, 'boolean');
      assert.strictEqual(typeof flags.HLS_INBAND_METADATA_ENABLED, 'boolean');
      assert.strictEqual(typeof flags.RECORDING_GC_ENABLED, 'boolean');
      assert.strictEqual(typeof flags.WHEP_REQUIRE_AUTH, 'boolean');
    });

    it('should NOT export removed migration flags', () => {
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, undefined);
      assert.strictEqual(flags.COORDINATION_MEMBERSHIP, undefined);
      assert.strictEqual(flags.COORDINATION_WORKERS, undefined);
      assert.strictEqual(flags.COORDINATION_OWNERSHIP, undefined);
      assert.strictEqual(flags.IS_COORDINATOR, undefined);
    });

    it('should parse multiple flags simultaneously', () => {
      process.env.COORDINATION_PLACEMENT = 'hash';
      process.env.HLS_INBAND_METADATA_ENABLED = '1';
      process.env.RECORDING_GC_ENABLED = 'yes';

      const flags = require('../../src/config/flags');

      assert.strictEqual(flags.COORDINATION_PLACEMENT, 'hash');
      assert.strictEqual(flags.HLS_INBAND_METADATA_ENABLED, true);
      assert.strictEqual(flags.RECORDING_GC_ENABLED, true);
    });
  });

  describe('edge cases', () => {
    it('should handle empty string env var as false for boolean flags', () => {
      process.env.COORDINATION_WAL = '';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, false);
    });

    it('should handle whitespace-only env var as false for boolean flags', () => {
      process.env.COORDINATION_WAL = '   ';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, false);
    });

    it('should handle mixed case values correctly', () => {
      process.env.COORDINATION_WAL = 'TrUe';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, true);
    });
  });
});
