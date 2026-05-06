'use strict';

/**
 * Unit tests for channel rotateKey and peers API handlers (hub#1918)
 *
 * Covers:
 *   src/api/channels/rotateKey.js — POST /api/channels/:arn/rotate-key
 *     Auth: missing bearer 401, invalid credentials 403
 *     Logic: channel not found 404, success with audit+webhook 200,
 *            success without redis 200, unexpected error 500
 *   src/api/peers/index.js — GET /peers, /peers/stats, /peers/stream-mappings
 *     Returns all peers, connection stats, and stream mapping data
 *
 * All deps are mocked — no Redis, mediasoup, or cluster required.
 */

const { describe, it } = require('node:test');
const assert = require('assert');

const { rotateKey } = require('../src/api/channels/rotateKey');
const peersRouter   = require('../src/api/peers/index');

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeReq({ params = {}, body = {}, headers = {} } = {}) {
  return { params, body, headers };
}

function makeRes() {
  let statusCode = 200;
  let body = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(data)   { body = data;       return this; },
    _status: () => statusCode,
    _body:   () => body,
  };
  return res;
}

function makeChannelStore({ channel = null, rotatedChannel = null, rotateError = null } = {}) {
  return {
    get: async (arn) => channel,
    resolveByKey: async (key) => channel,
    rotateKey: async (arn) => {
      if (rotateError) throw rotateError;
      return rotatedChannel;
    },
  };
}

function makeRedisClient({ lPushCalls = [] } = {}) {
  return {
    lPush: async (key, value) => { lPushCalls.push({ key, value }); return 1; },
    lTrim: async () => {},
  };
}

// ── rotateKey ─────────────────────────────────────────────────────────────────

describe('POST /api/channels/:arn/rotate-key (rotateKey)', () => {
  it('returns 401 when authorization header is missing', async () => {
    const handler = rotateKey({ channelStore: makeChannelStore() });
    const res = makeRes();
    await handler(makeReq({ params: { arn: 'arn:live:ch1' }, headers: {} }), res);
    assert.strictEqual(res._status(), 401);
    assert.ok(res._body().error.includes('missing bearer token'));
  });

  it('returns 503 when channelStore is unavailable', async () => {
    const handler = rotateKey({});
    const res = makeRes();
    await handler(makeReq({ params: { arn: 'arn:live:ch1' }, headers: { authorization: 'Bearer tok' } }), res);
    assert.strictEqual(res._status(), 503);
  });

  it('returns 403 when credentials are invalid', async () => {
    const store = makeChannelStore({ channel: null }); // resolveByKey returns null → no match
    const handler = rotateKey({ channelStore: store });
    const res = makeRes();
    await handler(makeReq({ params: { arn: 'arn:live:ch1' }, headers: { authorization: 'Bearer bad-token' } }), res);
    assert.strictEqual(res._status(), 403);
    assert.ok(res._body().error.includes('invalid credentials'));
  });

  it('returns 404 when rotateKey finds no channel', async () => {
    const channel = { arn: 'arn:live:ch1', streamKey: 'old-key' };
    const store = makeChannelStore({ channel, rotatedChannel: null });
    const handler = rotateKey({ channelStore: store });
    const res = makeRes();
    await handler(makeReq({ params: { arn: 'arn:live:ch1' }, headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN || 'admin'}` } }), res);
    assert.strictEqual(res._status(), 404);
  });

  it('returns 200 with new streamKey and writes audit log when redis present', async () => {
    const channel = { arn: 'arn:live:ch1', streamKey: 'old-key' };
    const rotatedChannel = { arn: 'arn:live:ch1', streamKey: 'new-key-abc' };
    const lPushCalls = [];
    const redis = makeRedisClient({ lPushCalls });
    let webhookEmitted = null;
    const store = makeChannelStore({ channel, rotatedChannel });
    const handler = rotateKey({
      channelStore: store,
      redisMesh: { client: redis },
      webhookDispatcher: { emit: (arn, event, data) => { webhookEmitted = { arn, event }; return Promise.resolve(); } },
    });
    const res = makeRes();
    await handler(makeReq({ params: { arn: 'arn:live:ch1' }, headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN || 'admin'}` } }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().arn, 'arn:live:ch1');
    assert.strictEqual(res._body().streamKey, 'new-key-abc');
    assert.ok(lPushCalls.length > 0, 'audit log should be written to Redis');
    assert.strictEqual(webhookEmitted.event, 'streamkey_rotated');
  });

  it('returns 200 even when redis is absent (no audit log)', async () => {
    const channel = { arn: 'arn:live:ch1', streamKey: 'old-key' };
    const rotatedChannel = { arn: 'arn:live:ch1', streamKey: 'new-key-xyz' };
    const store = makeChannelStore({ channel, rotatedChannel });
    const handler = rotateKey({ channelStore: store });
    const res = makeRes();
    await handler(makeReq({ params: { arn: 'arn:live:ch1' }, headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN || 'admin'}` } }), res);
    assert.strictEqual(res._status(), 200);
    assert.strictEqual(res._body().streamKey, 'new-key-xyz');
  });

  it('returns 500 on unexpected channelStore error', async () => {
    const channel = { arn: 'arn:live:ch1', streamKey: 'old' };
    const store = makeChannelStore({ channel, rotateError: new Error('DB write failed') });
    const handler = rotateKey({ channelStore: store });
    const res = makeRes();
    await handler(makeReq({ params: { arn: 'arn:live:ch1' }, headers: { authorization: `Bearer ${process.env.ADMIN_TOKEN || 'admin'}` } }), res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'DB write failed');
  });
});

// ── peers ─────────────────────────────────────────────────────────────────────

describe('GET /api/peers/* (peers router)', () => {
  const peers = [{ id: 'peer-1', state: 'connected' }, { id: 'peer-2', state: 'idle' }];
  const stats  = { total: 2, connected: 1 };
  const mappings = { 'stream-1': 'peer-1' };

  const peerManager = {
    getAllPeers:         () => peers,
    getConnectionStats: () => stats,
    getAllStreamMappings:() => mappings,
  };

  function routerGet(path, deps) {
    const r = peersRouter(deps);
    let handler = null;
    // Walk the router's stack to find the matching route handler
    for (const layer of r.stack) {
      if (layer.route && layer.route.path === path && layer.route.methods.get) {
        const stack = layer.route.stack;
        handler = stack[stack.length - 1].handle;
        break;
      }
    }
    return handler;
  }

  it('GET / returns all peers', () => {
    const handler = routerGet('/', { peerManager });
    const res = makeRes();
    handler(makeReq(), res);
    assert.deepStrictEqual(res._body(), peers);
  });

  it('GET /stats returns connection stats', () => {
    const handler = routerGet('/stats', { peerManager });
    const res = makeRes();
    handler(makeReq(), res);
    assert.deepStrictEqual(res._body(), stats);
  });

  it('GET /stream-mappings returns stream mapping data', () => {
    const handler = routerGet('/stream-mappings', { peerManager });
    const res = makeRes();
    handler(makeReq(), res);
    assert.deepStrictEqual(res._body(), mappings);
  });
});
