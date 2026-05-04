/**
 * Unit tests for config/flags feature flag parsing (hub#576).
 *
 * Tests boolean and string flag parsing, validation, and defaults
 * for distributed-core migration phases and other feature toggles.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');

describe('config/flags', () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    // Clear all flag-related env vars
    delete process.env.COORDINATION_KERNEL;
    delete process.env.COORDINATION_MEMBERSHIP;
    delete process.env.COORDINATION_OWNERSHIP;
    delete process.env.COORDINATION_PLACEMENT;
    delete process.env.COORDINATION_WORKERS;
    delete process.env.COORDINATION_WAL;
    delete process.env.COORDINATION_RECORDINGS_S3;
    delete process.env.HLS_INBAND_METADATA_ENABLED;
    delete process.env.RECORDING_GC_ENABLED;
    delete process.env.WHEP_REQUIRE_AUTH;
    delete process.env.IS_COORDINATOR;
    // Clear module cache to force fresh require with new env
    delete require.cache[require.resolve('../../src/config/flags')];
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    delete require.cache[require.resolve('../../src/config/flags')];
  });

  describe('boolean flag parsing', () => {
    it('should parse "true" as true', () => {
      process.env.COORDINATION_KERNEL = 'true';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, true);
    });

    it('should parse "on" as true', () => {
      process.env.COORDINATION_MEMBERSHIP = 'on';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_MEMBERSHIP, true);
    });

    it('should parse "1" as true', () => {
      process.env.COORDINATION_OWNERSHIP = '1';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_OWNERSHIP, true);
    });

    it('should parse "yes" as true', () => {
      process.env.COORDINATION_WORKERS = 'yes';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WORKERS, true);
    });

    it('should parse "TRUE" (uppercase) as true', () => {
      process.env.COORDINATION_WAL = 'TRUE';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_WAL, true);
    });

    it('should parse "false" as false', () => {
      process.env.COORDINATION_KERNEL = 'false';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, false);
    });

    it('should parse "off" as false', () => {
      process.env.COORDINATION_KERNEL = 'off';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, false);
    });

    it('should parse "0" as false', () => {
      process.env.COORDINATION_KERNEL = '0';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, false);
    });

    it('should parse "no" as false', () => {
      process.env.COORDINATION_KERNEL = 'no';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, false);
    });

    it('should parse unknown value as false', () => {
      process.env.COORDINATION_KERNEL = 'maybe';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, false);
    });

    it('should use default false when env var unset', () => {
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, false);
      assert.strictEqual(flags.COORDINATION_MEMBERSHIP, false);
      assert.strictEqual(flags.COORDINATION_OWNERSHIP, false);
      assert.strictEqual(flags.COORDINATION_WORKERS, false);
      assert.strictEqual(flags.COORDINATION_WAL, false);
      assert.strictEqual(flags.COORDINATION_RECORDINGS_S3, false);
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
    it('should export all distributed-core coordination flags', () => {
      const flags = require('../../src/config/flags');
      assert.strictEqual(typeof flags.COORDINATION_KERNEL, 'boolean');
      assert.strictEqual(typeof flags.COORDINATION_MEMBERSHIP, 'boolean');
      assert.strictEqual(typeof flags.COORDINATION_OWNERSHIP, 'boolean');
      assert.strictEqual(typeof flags.COORDINATION_PLACEMENT, 'string');
      assert.strictEqual(typeof flags.COORDINATION_WORKERS, 'boolean');
      assert.strictEqual(typeof flags.COORDINATION_WAL, 'boolean');
      assert.strictEqual(typeof flags.COORDINATION_RECORDINGS_S3, 'boolean');
    });

    it('should export all other feature flags', () => {
      const flags = require('../../src/config/flags');
      assert.strictEqual(typeof flags.HLS_INBAND_METADATA_ENABLED, 'boolean');
      assert.strictEqual(typeof flags.RECORDING_GC_ENABLED, 'boolean');
      assert.strictEqual(typeof flags.WHEP_REQUIRE_AUTH, 'boolean');
      assert.strictEqual(typeof flags.IS_COORDINATOR, 'boolean');
    });

    it('should parse multiple flags simultaneously', () => {
      process.env.COORDINATION_KERNEL = 'true';
      process.env.COORDINATION_MEMBERSHIP = 'on';
      process.env.COORDINATION_PLACEMENT = 'hash';
      process.env.HLS_INBAND_METADATA_ENABLED = '1';
      process.env.RECORDING_GC_ENABLED = 'yes';
      process.env.IS_COORDINATOR = 'true';

      const flags = require('../../src/config/flags');

      assert.strictEqual(flags.COORDINATION_KERNEL, true);
      assert.strictEqual(flags.COORDINATION_MEMBERSHIP, true);
      assert.strictEqual(flags.COORDINATION_PLACEMENT, 'hash');
      assert.strictEqual(flags.HLS_INBAND_METADATA_ENABLED, true);
      assert.strictEqual(flags.RECORDING_GC_ENABLED, true);
      assert.strictEqual(flags.IS_COORDINATOR, true);
    });
  });

  describe('edge cases', () => {
    it('should handle empty string env var as false for boolean flags', () => {
      process.env.COORDINATION_KERNEL = '';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, false);
    });

    it('should handle whitespace-only env var as false for boolean flags', () => {
      process.env.COORDINATION_KERNEL = '   ';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, false);
    });

    it('should handle mixed case values correctly', () => {
      process.env.COORDINATION_KERNEL = 'TrUe';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.COORDINATION_KERNEL, true);
    });
  });
});
