/**
 * Unit tests for GET /api/diag (transport diagnostics endpoint).
 *
 * The diagnostics endpoint lists all active transports with their ICE/DTLS
 * states, producer/consumer inventory, and traffic stats. Used by operators
 * for troubleshooting connection issues and monitoring transport health.
 *
 * Validates:
 *   1. Empty transport list returns []
 *   2. Single transport with no producers/consumers
 *   3. Transport with producers and consumers (appData inventory)
 *   4. Multiple transports with different states
 *   5. getStats() failure handling (gracefully skips stats)
 *   6. Missing appData.producers/consumers (empty arrays)
 *   7. Traffic stats extraction (bytesRecv, bytesSent)
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const diagHandler = require('../../src/api/diag');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeReq() {
  return { method: 'GET', params: {}, query: {} };
}

function makeRes() {
  let body = null;
  const res = {
    json: (data) => { body = data; return res; },
    _getBody: () => body
  };
  return res;
}

function makeTransport({
  id = 'transport-1',
  iceState = 'connected',
  dtlsState = 'connected',
  producers = [],
  consumers = [],
  statsError = false,
  bytesReceived = 1024,
  bytesSent = 2048
} = {}) {
  const producerMap = new Map();
  producers.forEach(p => producerMap.set(p.id, p));
  const consumerMap = new Map();
  consumers.forEach(c => consumerMap.set(c.id, c));

  return {
    id,
    iceState,
    dtlsState,
    appData: { producers: producerMap, consumers: consumerMap },
    getStats: async () => {
      if (statsError) throw new Error('stats unavailable');
      return [{ bytesReceived, bytesSent }];
    }
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('/api/diag', () => {
  it('returns empty array when no transports exist', async () => {
    const dependencies = {
      transportManager: { transports: new Map() }
    };
    const handler = diagHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.deepStrictEqual(body, []);
  });

  it('returns single transport with no producers/consumers', async () => {
    const transport = makeTransport({
      id: 'transport-1',
      iceState: 'connected',
      dtlsState: 'connected',
      producers: [],
      consumers: [],
      bytesReceived: 512,
      bytesSent: 1024
    });
    const dependencies = {
      transportManager: {
        transports: new Map([
          ['transport-1', { transport, type: 'producer' }]
        ])
      }
    };
    const handler = diagHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].id, 'transport-1');
    assert.strictEqual(body[0].type, 'producer');
    assert.strictEqual(body[0].iceState, 'connected');
    assert.strictEqual(body[0].dtlsState, 'connected');
    assert.strictEqual(body[0].producerCount, 0);
    assert.strictEqual(body[0].consumerCount, 0);
    assert.deepStrictEqual(body[0].producers, []);
    assert.deepStrictEqual(body[0].consumers, []);
    assert.strictEqual(body[0].bytesRecv, 512);
    assert.strictEqual(body[0].bytesSent, 1024);
  });

  it('includes producer and consumer inventory from appData', async () => {
    const producers = [
      { id: 'producer-1', kind: 'audio', paused: false },
      { id: 'producer-2', kind: 'video', paused: true }
    ];
    const consumers = [
      { id: 'consumer-1', kind: 'audio', paused: false, producerPaused: false },
      { id: 'consumer-2', kind: 'video', paused: true, producerPaused: false }
    ];
    const transport = makeTransport({
      id: 'transport-2',
      producers,
      consumers,
      bytesReceived: 2048,
      bytesSent: 4096
    });
    const dependencies = {
      transportManager: {
        transports: new Map([
          ['transport-2', { transport, type: 'consumer' }]
        ])
      }
    };
    const handler = diagHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].producerCount, 2);
    assert.strictEqual(body[0].consumerCount, 2);
    assert.strictEqual(body[0].producers[0].id, 'producer-1');
    assert.strictEqual(body[0].producers[0].kind, 'audio');
    assert.strictEqual(body[0].producers[0].paused, false);
    assert.strictEqual(body[0].producers[1].id, 'producer-2');
    assert.strictEqual(body[0].producers[1].kind, 'video');
    assert.strictEqual(body[0].producers[1].paused, true);
    assert.strictEqual(body[0].consumers[0].id, 'consumer-1');
    assert.strictEqual(body[0].consumers[0].producerPaused, false);
  });

  it('handles multiple transports with different states', async () => {
    const t1 = makeTransport({
      id: 't1',
      iceState: 'connected',
      dtlsState: 'connected',
      bytesReceived: 100,
      bytesSent: 200
    });
    const t2 = makeTransport({
      id: 't2',
      iceState: 'disconnected',
      dtlsState: 'closed',
      bytesReceived: 300,
      bytesSent: 400
    });
    const dependencies = {
      transportManager: {
        transports: new Map([
          ['t1', { transport: t1, type: 'producer' }],
          ['t2', { transport: t2, type: 'consumer' }]
        ])
      }
    };
    const handler = diagHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 2);
    const t1Entry = body.find(e => e.id === 't1');
    const t2Entry = body.find(e => e.id === 't2');
    assert.strictEqual(t1Entry.iceState, 'connected');
    assert.strictEqual(t1Entry.dtlsState, 'connected');
    assert.strictEqual(t2Entry.iceState, 'disconnected');
    assert.strictEqual(t2Entry.dtlsState, 'closed');
  });

  it('handles getStats() failures gracefully (stats = null)', async () => {
    const transport = makeTransport({
      id: 'transport-fail',
      statsError: true
    });
    const dependencies = {
      transportManager: {
        transports: new Map([
          ['transport-fail', { transport, type: 'producer' }]
        ])
      }
    };
    const handler = diagHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].id, 'transport-fail');
    assert.strictEqual(body[0].bytesRecv, undefined);
    assert.strictEqual(body[0].bytesSent, undefined);
  });

  it('handles missing appData.producers/consumers (empty arrays)', async () => {
    const transport = {
      id: 'transport-no-appdata',
      iceState: 'new',
      dtlsState: 'connecting',
      appData: {}, // no producers or consumers maps
      getStats: async () => [{ bytesReceived: 0, bytesSent: 0 }]
    };
    const dependencies = {
      transportManager: {
        transports: new Map([
          ['transport-no-appdata', { transport, type: 'producer' }]
        ])
      }
    };
    const handler = diagHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].producerCount, 0);
    assert.strictEqual(body[0].consumerCount, 0);
    assert.deepStrictEqual(body[0].producers, []);
    assert.deepStrictEqual(body[0].consumers, []);
  });

  it('extracts traffic stats from first stats entry', async () => {
    const transport = makeTransport({
      id: 'transport-stats',
      bytesReceived: 999999,
      bytesSent: 888888
    });
    const dependencies = {
      transportManager: {
        transports: new Map([
          ['transport-stats', { transport, type: 'consumer' }]
        ])
      }
    };
    const handler = diagHandler(dependencies);
    const req = makeReq();
    const res = makeRes();

    await handler(req, res);

    const body = res._getBody();
    assert.strictEqual(body.length, 1);
    assert.strictEqual(body[0].bytesRecv, 999999);
    assert.strictEqual(body[0].bytesSent, 888888);
  });
});
