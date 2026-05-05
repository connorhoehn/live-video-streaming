const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');

describe('GET /api/admin/flags', () => {
  let originalEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    // Clear require cache to pick up env changes
    delete require.cache[require.resolve('../src/config/flags')];
    delete require.cache[require.resolve('../src/api/admin/flags')];
  });

  afterEach(() => {
    process.env = originalEnv;
    delete require.cache[require.resolve('../src/config/flags')];
    delete require.cache[require.resolve('../src/api/admin/flags')];
  });

  it('returns flags as JSON object', () => {
    const flagsHandler = require('../src/api/admin/flags.js');
    const handler = flagsHandler();
    const req = {};
    const res = {
      json: (data) => {
        assert.strictEqual(typeof data, 'object');
        assert.ok('COORDINATION_KERNEL' in data);
        assert.ok('COORDINATION_PLACEMENT' in data);
        assert.ok('MAX_CONNECTIONS' in data);
      }
    };
    handler(req, res);
  });

  it('returns spread copy, not direct flags module reference', () => {
    const flagsHandler = require('../src/api/admin/flags.js');
    const handler = flagsHandler();
    const req = {};
    let capturedData;
    const res = {
      json: (data) => {
        capturedData = data;
      }
    };
    handler(req, res);

    const flags = require('../src/config/flags');
    assert.notStrictEqual(capturedData, flags);
  });

  it('reflects current env flag values', () => {
    process.env.COORDINATION_KERNEL = 'true';
    process.env.COORDINATION_PLACEMENT = 'hash';
    process.env.MAX_CONNECTIONS = '500';

    const flagsHandler = require('../src/api/admin/flags.js');
    const handler = flagsHandler();
    const req = {};
    const res = {
      json: (data) => {
        assert.strictEqual(data.COORDINATION_KERNEL, true);
        assert.strictEqual(data.COORDINATION_PLACEMENT, 'hash');
        assert.strictEqual(data.MAX_CONNECTIONS, 500);
      }
    };
    handler(req, res);
  });
});
