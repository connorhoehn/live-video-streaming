/**
 * Unit tests for ConfigManager env validation and mediasoup config generation (hub#563).
 *
 * Tests environment variable validation and mediasoup configuration generation
 * used for SFU node initialization.
 */

'use strict';

const assert = require('assert');
const { describe, it, beforeEach, afterEach } = require('node:test');

describe('ConfigManager', () => {
  let originalEnv;

  beforeEach(() => {
    // Save original environment
    originalEnv = { ...process.env };
    // Clear module cache to force fresh require with new env
    delete require.cache[require.resolve('../../src/managers/ConfigManager')];
  });

  afterEach(() => {
    // Restore original environment
    process.env = { ...originalEnv };
    delete require.cache[require.resolve('../../src/managers/ConfigManager')];
  });

  describe('validateEnvironment', () => {
    it('should pass with valid NODE_ID and PORT', () => {
      process.env.NODE_ID = 'sfu1';
      process.env.PORT = '3001';
      const { validateEnvironment } = require('../../src/managers/ConfigManager');
      assert.doesNotThrow(() => validateEnvironment());
    });

    it('should use default sfu1 if NODE_ID is empty string', () => {
      // Empty string in env causes || fallback to 'sfu1' at module load
      process.env.NODE_ID = '';
      process.env.PORT = '3001';
      const { NODE_ID, validateEnvironment } = require('../../src/managers/ConfigManager');
      assert.strictEqual(NODE_ID, 'sfu1');
      assert.doesNotThrow(() => validateEnvironment());
    });

    it('should use default sfu1 if NODE_ID is undefined', () => {
      delete process.env.NODE_ID;
      process.env.PORT = '3001';
      const { NODE_ID, validateEnvironment } = require('../../src/managers/ConfigManager');
      assert.strictEqual(NODE_ID, 'sfu1');
      assert.doesNotThrow(() => validateEnvironment());
    });

    it('should throw if NODE_ID is whitespace only', () => {
      process.env.NODE_ID = '   ';
      process.env.PORT = '3001';
      const { validateEnvironment } = require('../../src/managers/ConfigManager');
      assert.throws(() => validateEnvironment(), /NODE_ID is required/);
    });

    it('should throw if PORT is below 3000', () => {
      process.env.NODE_ID = 'sfu1';
      process.env.PORT = '2999';
      const { validateEnvironment } = require('../../src/managers/ConfigManager');
      assert.throws(() => validateEnvironment(), /Invalid PORT.*Must be between 3000-4000/);
    });

    it('should throw if PORT is above 4000', () => {
      process.env.NODE_ID = 'sfu1';
      process.env.PORT = '4001';
      const { validateEnvironment } = require('../../src/managers/ConfigManager');
      assert.throws(() => validateEnvironment(), /Invalid PORT.*Must be between 3000-4000/);
    });

    it('should throw if PORT is not a number', () => {
      process.env.NODE_ID = 'sfu1';
      process.env.PORT = 'abc';
      const { validateEnvironment } = require('../../src/managers/ConfigManager');
      assert.throws(() => validateEnvironment(), /Invalid PORT/);
    });

    it('should accept PORT at boundary 3000', () => {
      process.env.NODE_ID = 'sfu1';
      process.env.PORT = '3000';
      const { validateEnvironment } = require('../../src/managers/ConfigManager');
      assert.doesNotThrow(() => validateEnvironment());
    });

    it('should accept PORT at boundary 4000', () => {
      process.env.NODE_ID = 'sfu1';
      process.env.PORT = '4000';
      const { validateEnvironment } = require('../../src/managers/ConfigManager');
      assert.doesNotThrow(() => validateEnvironment());
    });
  });

  describe('createMediasoupConfig', () => {
    it('should generate config with correct RTC port range for PORT=3000', () => {
      process.env.PORT = '3000';
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      assert.strictEqual(config.worker.rtcMinPort, 10000);
      assert.strictEqual(config.worker.rtcMaxPort, 10999);
    });

    it('should generate config with correct RTC port range for PORT=3001', () => {
      process.env.PORT = '3001';
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      assert.strictEqual(config.worker.rtcMinPort, 11000);
      assert.strictEqual(config.worker.rtcMaxPort, 11999);
    });

    it('should generate config with correct RTC port range for PORT=3005', () => {
      process.env.PORT = '3005';
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      assert.strictEqual(config.worker.rtcMinPort, 15000);
      assert.strictEqual(config.worker.rtcMaxPort, 15999);
    });

    it('should not exceed port 65535 for rtcMaxPort', () => {
      process.env.PORT = '4000';
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      assert.ok(config.worker.rtcMaxPort <= 65535);
    });

    it('should include audio/opus codec', () => {
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      const audioCodec = config.router.mediaCodecs.find(c => c.kind === 'audio' && c.mimeType === 'audio/opus');
      assert.ok(audioCodec, 'audio/opus codec not found');
      assert.strictEqual(audioCodec.clockRate, 48000);
      assert.strictEqual(audioCodec.channels, 2);
    });

    it('should include video VP8 codec', () => {
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      const vp8Codec = config.router.mediaCodecs.find(c => c.kind === 'video' && c.mimeType === 'video/VP8');
      assert.ok(vp8Codec, 'video/VP8 codec not found');
      assert.strictEqual(vp8Codec.clockRate, 90000);
    });

    it('should include video VP9 codec', () => {
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      const vp9Codec = config.router.mediaCodecs.find(c => c.kind === 'video' && c.mimeType === 'video/VP9');
      assert.ok(vp9Codec, 'video/VP9 codec not found');
      assert.strictEqual(vp9Codec.clockRate, 90000);
      assert.strictEqual(vp9Codec.parameters['profile-id'], 2);
    });

    it('should include video h264 codec', () => {
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      const h264Codec = config.router.mediaCodecs.find(c => c.kind === 'video' && c.mimeType === 'video/h264');
      assert.ok(h264Codec, 'video/h264 codec not found');
      assert.strictEqual(h264Codec.clockRate, 90000);
      assert.strictEqual(h264Codec.parameters['packetization-mode'], 1);
      assert.strictEqual(h264Codec.parameters['profile-level-id'], '4d0032');
    });

    it('should use 127.0.0.1 as default announcedIp', () => {
      delete process.env.MEDIASOUP_ANNOUNCED_IP;
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      assert.strictEqual(config.webRtcTransport.listenIps[0].ip, '0.0.0.0');
      assert.strictEqual(config.webRtcTransport.listenIps[0].announcedIp, '127.0.0.1');
    });

    it('should use MEDIASOUP_ANNOUNCED_IP env var when set', () => {
      process.env.MEDIASOUP_ANNOUNCED_IP = '10.0.0.5';
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      assert.strictEqual(config.webRtcTransport.listenIps[0].announcedIp, '10.0.0.5');
    });

    it('should set debug log level when DEBUG env is set', () => {
      process.env.DEBUG = 'true';
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      assert.strictEqual(config.worker.logLevel, 'debug');
    });

    it('should set warn log level when DEBUG env is not set', () => {
      delete process.env.DEBUG;
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      assert.strictEqual(config.worker.logLevel, 'warn');
    });

    it('should enable both UDP and TCP for webRtcTransport', () => {
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      assert.strictEqual(config.webRtcTransport.enableUdp, true);
      assert.strictEqual(config.webRtcTransport.enableTcp, true);
      assert.strictEqual(config.webRtcTransport.preferUdp, true);
    });

    it('should set expected bitrate limits', () => {
      const { createMediasoupConfig } = require('../../src/managers/ConfigManager');
      const config = createMediasoupConfig();
      // 2026-06-03 — bumped to defend against loopback-TCP BWE collapse.
      // See src/managers/TransportManager.js header comments for details.
      assert.strictEqual(config.webRtcTransport.maxIncomingBitrate, 5000000);
      assert.strictEqual(config.webRtcTransport.initialAvailableOutgoingBitrate, 2500000);
      assert.strictEqual(config.webRtcTransport.minimumAvailableOutgoingBitrate, 600000);
      assert.strictEqual(config.webRtcTransport.minOutgoingBitrate, 2000000);
      assert.strictEqual(config.webRtcTransport.maxOutgoingBitrate, 5000000);
    });
  });

  describe('exported constants', () => {
    it('should export NODE_ID from env with default fallback', () => {
      process.env.NODE_ID = 'testnode';
      const { NODE_ID } = require('../../src/managers/ConfigManager');
      assert.strictEqual(NODE_ID, 'testnode');
    });

    it('should export PORT from env with default fallback', () => {
      process.env.PORT = '3005';
      const { PORT } = require('../../src/managers/ConfigManager');
      assert.strictEqual(PORT, '3005');
    });

    it('should export SIGNALING_SERVER from env with default fallback', () => {
      process.env.SIGNALING_SERVER = 'http://signal.example.com';
      const { SIGNALING_SERVER } = require('../../src/managers/ConfigManager');
      assert.strictEqual(SIGNALING_SERVER, 'http://signal.example.com');
    });

    it('should export COORDINATOR_URL from env with default fallback', () => {
      process.env.COORDINATOR_URL = 'http://coordinator.example.com';
      const { COORDINATOR_URL } = require('../../src/managers/ConfigManager');
      assert.strictEqual(COORDINATOR_URL, 'http://coordinator.example.com');
    });
  });
});
