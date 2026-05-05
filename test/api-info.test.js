const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');

describe('GET /api/info', () => {
  let handler;
  let mockReq;
  let mockRes;
  let responseData;

  beforeEach(() => {
    mockReq = {};
    responseData = null;
    mockRes = {
      json: (data) => {
        responseData = data;
        return mockRes;
      }
    };
  });

  it('returns complete node info with all dependencies', () => {
    const metricsManager = {
      nodeId: 'node-123',
      port: 8080,
      getMetrics: () => ({
        transportStats: {
          total: 10,
          producers: 5,
          consumers: 3
        }
      })
    };

    const roomManager = new Map([['room1', {}], ['room2', {}]]);
    const streamManager = new Map([['stream1', {}]]);

    handler = require('../src/api/info')({
      metricsManager,
      roomManager,
      streamManager
    });

    handler(mockReq, mockRes);

    assert.ok(responseData, 'Response data should be set');
    assert.strictEqual(responseData.nodeId, 'node-123');
    assert.strictEqual(responseData.port, 8080);
    assert.strictEqual(typeof responseData.uptime, 'number');
    assert.ok(responseData.memory, 'Memory should be present');
    assert.strictEqual(responseData.streams, 1);
    assert.strictEqual(responseData.rooms, 2);
    assert.strictEqual(responseData.transports, 10);
    assert.strictEqual(responseData.producers, 5);
    assert.strictEqual(responseData.consumers, 3);
    assert.ok(responseData.timestamp, 'Timestamp should be present');
  });

  it('falls back to roomManager when streamManager is undefined', () => {
    const metricsManager = {
      nodeId: 'node-456',
      port: 8081,
      getMetrics: () => ({ transportStats: {} })
    };

    const roomManager = new Map([['room1', {}], ['room2', {}], ['room3', {}]]);

    handler = require('../src/api/info')({
      metricsManager,
      roomManager
    });

    handler(mockReq, mockRes);

    assert.strictEqual(responseData.streams, 3, 'Should use roomManager size when streamManager is undefined');
    assert.strictEqual(responseData.rooms, 3);
  });

  it('returns 0 streams when both streamManager and roomManager are undefined', () => {
    const metricsManager = {
      nodeId: 'node-789',
      port: 8082,
      getMetrics: () => ({ transportStats: {} })
    };

    handler = require('../src/api/info')({
      metricsManager
    });

    handler(mockReq, mockRes);

    assert.strictEqual(responseData.streams, 0, 'Should default to 0 when no managers available');
    assert.strictEqual(responseData.rooms, 0);
  });

  it('returns 0 for missing transportStats fields', () => {
    const metricsManager = {
      nodeId: 'node-999',
      port: 9000,
      getMetrics: () => ({})
    };

    const roomManager = new Map();

    handler = require('../src/api/info')({
      metricsManager,
      roomManager
    });

    handler(mockReq, mockRes);

    assert.strictEqual(responseData.transports, 0);
    assert.strictEqual(responseData.producers, 0);
    assert.strictEqual(responseData.consumers, 0);
  });

  it('includes process memory metrics', () => {
    const metricsManager = {
      nodeId: 'node-mem',
      port: 8080,
      getMetrics: () => ({})
    };

    handler = require('../src/api/info')({
      metricsManager
    });

    handler(mockReq, mockRes);

    assert.ok(responseData.memory, 'Memory object should be present');
    assert.ok(typeof responseData.memory.rss === 'number', 'RSS should be a number');
    assert.ok(typeof responseData.memory.heapTotal === 'number', 'heapTotal should be a number');
    assert.ok(typeof responseData.memory.heapUsed === 'number', 'heapUsed should be a number');
  });

  it('timestamp is valid ISO 8601 format', () => {
    const metricsManager = {
      nodeId: 'node-ts',
      port: 8080,
      getMetrics: () => ({})
    };

    handler = require('../src/api/info')({
      metricsManager
    });

    handler(mockReq, mockRes);

    assert.ok(responseData.timestamp, 'Timestamp should be present');
    const date = new Date(responseData.timestamp);
    assert.ok(!isNaN(date.getTime()), 'Timestamp should be valid ISO 8601');
  });
});
