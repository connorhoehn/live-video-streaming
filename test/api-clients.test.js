const { describe, it } = require('node:test');
const assert = require('node:assert');
const clientsHandler = require('../src/api/clients.js');

describe('GET /api/clients', () => {
  it('returns client count when webSocketHandler present', () => {
    const dependencies = {
      webSocketHandler: {
        getClientCount: () => 42
      }
    };
    const handler = clientsHandler(dependencies);
    const req = {};
    const res = {
      json: (data) => {
        assert.deepStrictEqual(data, { count: 42 });
      }
    };
    handler(req, res);
  });

  it('returns 0 when webSocketHandler is undefined', () => {
    const dependencies = {};
    const handler = clientsHandler(dependencies);
    const req = {};
    const res = {
      json: (data) => {
        assert.deepStrictEqual(data, { count: 0 });
      }
    };
    handler(req, res);
  });

  it('returns 0 when webSocketHandler is null', () => {
    const dependencies = {
      webSocketHandler: null
    };
    const handler = clientsHandler(dependencies);
    const req = {};
    const res = {
      json: (data) => {
        assert.deepStrictEqual(data, { count: 0 });
      }
    };
    handler(req, res);
  });
});
