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
    delete process.env.LVS_JWT_HS256_ALLOWED;
    delete process.env.LVS_LEGACY_QUERY_TOKEN_ENABLED;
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
      process.env.LVS_JWT_HS256_ALLOWED = 'on';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, true);
    });

    it('should parse "1" as true', () => {
      process.env.LVS_LEGACY_QUERY_TOKEN_ENABLED = '1';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_LEGACY_QUERY_TOKEN_ENABLED, true);
    });

    it('should parse "yes" as true', () => {
      process.env.WHEP_REQUIRE_AUTH = 'yes';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.WHEP_REQUIRE_AUTH, true);
    });

    it('should parse "TRUE" (uppercase) as true', () => {
      process.env.LVS_JWT_HS256_ALLOWED = 'TRUE';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, true);
    });

    it('should parse "false" as false', () => {
      process.env.LVS_JWT_HS256_ALLOWED = 'false';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, false);
    });

    it('should parse "off" as false', () => {
      process.env.LVS_JWT_HS256_ALLOWED = 'off';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, false);
    });

    it('should parse "0" as false', () => {
      process.env.LVS_JWT_HS256_ALLOWED = '0';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, false);
    });

    it('should parse "no" as false', () => {
      process.env.LVS_JWT_HS256_ALLOWED = 'no';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, false);
    });

    it('should parse unknown value as false', () => {
      process.env.LVS_JWT_HS256_ALLOWED = 'maybe';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, false);
    });

    it('should use default false when env var unset', () => {
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, false);
      assert.strictEqual(flags.LVS_LEGACY_QUERY_TOKEN_ENABLED, false);
      assert.strictEqual(flags.HLS_INBAND_METADATA_ENABLED, false);
      assert.strictEqual(flags.RECORDING_GC_ENABLED, true);
      // Default flipped to true by 4a877ee (WHEP requires a credential).
      assert.strictEqual(flags.WHEP_REQUIRE_AUTH, true);
    });
  });

  describe('all exported flags', () => {
    it('should export all current feature flags', () => {
      const flags = require('../../src/config/flags');
      assert.strictEqual(typeof flags.LVS_JWT_HS256_ALLOWED, 'boolean');
      assert.strictEqual(typeof flags.LVS_LEGACY_QUERY_TOKEN_ENABLED, 'boolean');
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
      assert.strictEqual(flags.COORDINATION_PLACEMENT, undefined);
      assert.strictEqual(flags.COORDINATION_WAL, undefined);
      assert.strictEqual(flags.COORDINATION_RECORDINGS_S3, undefined);
    });

    it('should parse multiple flags simultaneously', () => {
      process.env.LVS_JWT_HS256_ALLOWED = 'on';
      process.env.HLS_INBAND_METADATA_ENABLED = '1';
      process.env.RECORDING_GC_ENABLED = 'yes';

      const flags = require('../../src/config/flags');

      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, true);
      assert.strictEqual(flags.HLS_INBAND_METADATA_ENABLED, true);
      assert.strictEqual(flags.RECORDING_GC_ENABLED, true);
    });
  });

  describe('edge cases', () => {
    it('should handle empty string env var as false for boolean flags', () => {
      process.env.LVS_JWT_HS256_ALLOWED = '';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, false);
    });

    it('should handle whitespace-only env var as false for boolean flags', () => {
      process.env.LVS_JWT_HS256_ALLOWED = '   ';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, false);
    });

    it('should handle mixed case values correctly', () => {
      process.env.LVS_JWT_HS256_ALLOWED = 'TrUe';
      const flags = require('../../src/config/flags');
      assert.strictEqual(flags.LVS_JWT_HS256_ALLOWED, true);
    });
  });
});
