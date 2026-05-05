const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');

describe('utils/constants', () => {
  let originalEnv;

  beforeEach(() => {
    // Save original env
    originalEnv = { ...process.env };
    // Clear require cache to pick up env changes
    delete require.cache[require.resolve('../src/utils/constants')];
  });

  afterEach(() => {
    // Restore original env
    process.env = originalEnv;
    delete require.cache[require.resolve('../src/utils/constants')];
  });

  describe('createMediasoupConfig()', () => {
    it('returns valid config structure', () => {
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.ok(config.worker);
      assert.ok(config.router);
      assert.ok(config.webRtcTransport);
      assert.ok(config.worker.rtcMinPort);
      assert.ok(config.worker.rtcMaxPort);
      assert.ok(config.router.mediaCodecs);
    });

    it('calculates port range with offset for PORT=3001', () => {
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      // portOffset = (3001 - 3000) * 1000 = 1000
      // rtcMinPort = max(10000 + 1000, 10000) = 11000
      // rtcMaxPort = min(11000 + 999, 65535) = 11999
      assert.strictEqual(config.worker.rtcMinPort, 11000);
      assert.strictEqual(config.worker.rtcMaxPort, 11999);
    });

    it('calculates port range with offset for PORT=3002', () => {
      process.env.PORT = '3002';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      // portOffset = (3002 - 3000) * 1000 = 2000
      // rtcMinPort = max(10000 + 2000, 10000) = 12000
      // rtcMaxPort = min(12000 + 999, 65535) = 12999
      assert.strictEqual(config.worker.rtcMinPort, 12000);
      assert.strictEqual(config.worker.rtcMaxPort, 12999);
    });

    it('uses 10000 as minimum port even for PORT=3000', () => {
      process.env.PORT = '3000';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      // portOffset = (3000 - 3000) * 1000 = 0
      // rtcMinPort = max(10000 + 0, 10000) = 10000
      assert.strictEqual(config.worker.rtcMinPort, 10000);
      assert.strictEqual(config.worker.rtcMaxPort, 10999);
    });

    it('clamps rtcMaxPort to 65535', () => {
      // Use PORT that would overflow 65535
      process.env.PORT = '60000';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.ok(config.worker.rtcMaxPort <= 65535, 'rtcMaxPort should not exceed 65535');
    });

    it('port ranges do not overlap between consecutive nodes', () => {
      process.env.PORT = '3001';
      const constants1 = require('../src/utils/constants');
      const config1 = constants1.createMediasoupConfig();

      delete require.cache[require.resolve('../src/utils/constants')];
      process.env.PORT = '3002';
      const constants2 = require('../src/utils/constants');
      const config2 = constants2.createMediasoupConfig();

      // Node 1: 11000-11999, Node 2: 12000-12999
      assert.ok(config1.worker.rtcMaxPort < config2.worker.rtcMinPort,
        'Port ranges should not overlap');
    });

    it('sets logLevel to debug when DEBUG is set', () => {
      process.env.DEBUG = '1';
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.strictEqual(config.worker.logLevel, 'debug');
    });

    it('sets logLevel to warn when DEBUG is not set', () => {
      delete process.env.DEBUG;
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.strictEqual(config.worker.logLevel, 'warn');
    });

    it('uses MEDIASOUP_ANNOUNCED_IP when set', () => {
      process.env.MEDIASOUP_ANNOUNCED_IP = '203.0.113.42';
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.strictEqual(config.webRtcTransport.listenIps[0].announcedIp, '203.0.113.42');
    });

    it('defaults to 127.0.0.1 when MEDIASOUP_ANNOUNCED_IP not set', () => {
      delete process.env.MEDIASOUP_ANNOUNCED_IP;
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.strictEqual(config.webRtcTransport.listenIps[0].announcedIp, '127.0.0.1');
    });

    it('includes required logTags', () => {
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.ok(Array.isArray(config.worker.logTags));
      assert.ok(config.worker.logTags.includes('info'));
      assert.ok(config.worker.logTags.includes('ice'));
      assert.ok(config.worker.logTags.includes('dtls'));
    });

    it('sets webRtcTransport listenIps to 0.0.0.0', () => {
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.strictEqual(config.webRtcTransport.listenIps[0].ip, '0.0.0.0');
    });

    it('enables both UDP and TCP', () => {
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.strictEqual(config.webRtcTransport.enableUdp, true);
      assert.strictEqual(config.webRtcTransport.enableTcp, true);
      assert.strictEqual(config.webRtcTransport.preferUdp, true);
    });

    it('sets appropriate bitrate limits', () => {
      process.env.PORT = '3001';
      const constants = require('../src/utils/constants');
      const config = constants.createMediasoupConfig();

      assert.strictEqual(config.webRtcTransport.maxIncomingBitrate, 1500000);
      assert.strictEqual(config.webRtcTransport.initialAvailableOutgoingBitrate, 1000000);
      assert.strictEqual(config.webRtcTransport.minimumAvailableOutgoingBitrate, 600000);
    });
  });

  describe('environment variable exports', () => {
    it('exports NODE_ID from env or default', () => {
      process.env.NODE_ID = 'test-node-123';
      const constants = require('../src/utils/constants');
      assert.strictEqual(constants.NODE_ID, 'test-node-123');
    });

    it('defaults NODE_ID to sfu1', () => {
      delete process.env.NODE_ID;
      const constants = require('../src/utils/constants');
      assert.strictEqual(constants.NODE_ID, 'sfu1');
    });

    it('exports PORT as integer', () => {
      process.env.PORT = '8080';
      const constants = require('../src/utils/constants');
      assert.strictEqual(constants.PORT, 8080);
      assert.strictEqual(typeof constants.PORT, 'number');
    });

    it('defaults PORT to 3001', () => {
      delete process.env.PORT;
      const constants = require('../src/utils/constants');
      assert.strictEqual(constants.PORT, 3001);
    });
  });
});
