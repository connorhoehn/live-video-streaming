'use strict';

/**
 * Unit tests for src/api/admin/disconnect.js (hub#1950 follow-up)
 *
 * Covers:
 *   DELETE /channels/:arn/participants/:participantId
 *     — 401 no auth, 401 bad token, participant not found 404,
 *       success 200 with transportsClosed count, best-effort on close failure
 *   DELETE /channels/:arn/users/:userId
 *     — 401 no auth, success 200 (transportsClosed + chatDisconnected),
 *       no-chatHub still returns 200, URL-decoding
 *   isAuthorized helper via both routes
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeRes() {
  const r = { _status: 200, _body: null };
  r.status = (code) => { r._status = code; return r; };
  r.json = (body) => { r._body = body; return r; };
  return r;
}

function makeReq({ params = {}, body = {}, headers = {} } = {}) {
  return { params, body, headers };
}

function adminHeader() {
  return { authorization: `Bearer ${process.env.ADMIN_TOKEN || 'admin'}` };
}

function makeTransportManager(byParticipant = {}, { failIds = [] } = {}) {
  const closed = [];
  return {
    closed,
    getTransportsByParticipant: () => byParticipant,
    closeTransport: async (id) => {
      closed.push(id);
      if (failIds.includes(id)) throw new Error('close failed');
      return true;
    },
  };
}

function makeChatHub() {
  const disconnected = [];
  return {
    disconnected,
    disconnectUser: async (args) => { disconnected.push(args); return 1; },
  };
}

function getRoute(router, method, pattern) {
  for (const layer of router.stack) {
    if (layer.route && layer.route.path === pattern && layer.route.methods[method]) {
      const stack = layer.route.stack;
      return stack[stack.length - 1].handle;
    }
  }
  throw new Error(`route not found: ${method.toUpperCase()} ${pattern}`);
}

// ── Test setup ────────────────────────────────────────────────────────────────

describe('src/api/admin/disconnect.js', () => {
  let saved;
  beforeEach(() => { saved = process.env.ADMIN_TOKEN; process.env.ADMIN_TOKEN = 'tok'; });
  afterEach(() => {
    if (saved === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = saved;
  });

  // ── DELETE /channels/:arn/participants/:participantId ──────────────────────

  describe('DELETE /channels/:arn/participants/:participantId', () => {
    function makeRouter(deps) {
      return require('../../../src/api/admin/disconnect')(deps);
    }

    it('returns 401 when Authorization header is absent', async () => {
      const router = makeRouter({ transportManager: makeTransportManager() });
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', participantId: 'p1' }, headers: {} }), res);
      assert.strictEqual(res._status, 401);
    });

    it('returns 401 for invalid bearer token', async () => {
      const router = makeRouter({ transportManager: makeTransportManager() });
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', participantId: 'p1' }, headers: { authorization: 'Bearer wrong' } }), res);
      assert.strictEqual(res._status, 401);
    });

    it('returns 401 for non-Bearer auth scheme', async () => {
      const router = makeRouter({ transportManager: makeTransportManager() });
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', participantId: 'p1' }, headers: { authorization: 'Basic dXNlcg==' } }), res);
      assert.strictEqual(res._status, 401);
    });

    it('returns 404 when transportManager is not wired', async () => {
      const router = makeRouter({});
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', participantId: 'p1' }, headers: adminHeader() }), res);
      assert.strictEqual(res._status, 404);
      assert.ok(res._body.error);
    });

    it('returns 404 when participant has no transports', async () => {
      const router = makeRouter({ transportManager: makeTransportManager({}) });
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', participantId: 'ghost' }, headers: adminHeader() }), res);
      assert.strictEqual(res._status, 404);
      assert.strictEqual(res._body.ok, false);
    });

    it('closes all transports and returns counts', async () => {
      const tm = makeTransportManager({ p1: [{ id: 't1' }, { id: 't2' }] });
      const router = makeRouter({ transportManager: tm });
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', participantId: 'p1' }, body: { reason: 'test' }, headers: adminHeader() }), res);
      assert.strictEqual(res._status, 200);
      assert.strictEqual(res._body.ok, true);
      assert.strictEqual(res._body.transportsClosed, 2);
      assert.strictEqual(res._body.transportsAttempted, 2);
      assert.strictEqual(res._body.reason, 'test');
      assert.deepStrictEqual(tm.closed, ['t1', 't2']);
    });

    it('best-effort: counts only successfully closed transports', async () => {
      const tm = makeTransportManager({ p1: [{ id: 't1' }, { id: 't2' }, { id: 't3' }] }, { failIds: ['t2'] });
      const router = makeRouter({ transportManager: tm });
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', participantId: 'p1' }, headers: adminHeader() }), res);
      assert.strictEqual(res._status, 200);
      assert.strictEqual(res._body.transportsClosed, 2);
      assert.strictEqual(res._body.transportsAttempted, 3);
    });

    it('uses "admin disconnect" as default reason', async () => {
      const tm = makeTransportManager({ p1: [{ id: 't1' }] });
      const router = makeRouter({ transportManager: tm });
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', participantId: 'p1' }, headers: adminHeader() }), res);
      assert.strictEqual(res._body.reason, 'admin disconnect');
    });

    it('decodes URL-encoded arn and participantId', async () => {
      const tm = makeTransportManager({ 'user@host': [{ id: 't1' }] });
      const router = makeRouter({ transportManager: tm });
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch%3A1', participantId: 'user%40host' }, headers: adminHeader() }), res);
      assert.strictEqual(res._status, 200);
      assert.strictEqual(res._body.arn, 'ch:1');
      assert.strictEqual(res._body.participantId, 'user@host');
    });

    it('uses lowercase bearer as well', async () => {
      const tm = makeTransportManager({ p1: [{ id: 't1' }] });
      const router = makeRouter({ transportManager: tm });
      const handler = getRoute(router, 'delete', '/channels/:arn/participants/:participantId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', participantId: 'p1' }, headers: { authorization: 'bearer tok' } }), res);
      assert.strictEqual(res._status, 200);
    });
  });

  // ── DELETE /channels/:arn/users/:userId ───────────────────────────────────

  describe('DELETE /channels/:arn/users/:userId', () => {
    function makeRouter(deps) {
      return require('../../../src/api/admin/disconnect')(deps);
    }

    it('returns 401 when Authorization header is absent', async () => {
      const router = makeRouter({ chatHub: makeChatHub() });
      const handler = getRoute(router, 'delete', '/channels/:arn/users/:userId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', userId: 'u1' }, headers: {} }), res);
      assert.strictEqual(res._status, 401);
    });

    it('returns 200 with chatDisconnected=false when chatHub absent', async () => {
      const router = makeRouter({});
      const handler = getRoute(router, 'delete', '/channels/:arn/users/:userId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', userId: 'u1' }, headers: adminHeader() }), res);
      assert.strictEqual(res._status, 200);
      assert.strictEqual(res._body.ok, true);
      assert.strictEqual(res._body.chatDisconnected, false);
    });

    it('disconnects from chat and returns chatDisconnected=true', async () => {
      const hub = makeChatHub();
      const router = makeRouter({ chatHub: hub });
      const handler = getRoute(router, 'delete', '/channels/:arn/users/:userId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', userId: 'u99' }, body: { reason: 'spam' }, headers: adminHeader() }), res);
      assert.strictEqual(res._status, 200);
      assert.strictEqual(res._body.chatDisconnected, true);
      assert.strictEqual(res._body.userId, 'u99');
      assert.strictEqual(res._body.reason, 'spam');
      assert.strictEqual(hub.disconnected.length, 1);
    });

    it('closes transports for userId-matching participants', async () => {
      const tm = makeTransportManager({ 'whip-u1-abc': [{ id: 't1' }] });
      const router = makeRouter({ transportManager: tm });
      const handler = getRoute(router, 'delete', '/channels/:arn/users/:userId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', userId: 'u1' }, headers: adminHeader() }), res);
      assert.strictEqual(res._status, 200);
      assert.strictEqual(res._body.transportsClosed, 1);
    });

    it('decodes URL-encoded arn and userId', async () => {
      const hub = makeChatHub();
      const router = makeRouter({ chatHub: hub });
      const handler = getRoute(router, 'delete', '/channels/:arn/users/:userId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch%3A1', userId: 'u%40h' }, headers: adminHeader() }), res);
      assert.strictEqual(res._body.arn, 'ch:1');
      assert.strictEqual(res._body.userId, 'u@h');
    });

    it('uses "admin disconnect" as default reason', async () => {
      const router = makeRouter({});
      const handler = getRoute(router, 'delete', '/channels/:arn/users/:userId');
      const res = makeRes();
      await handler(makeReq({ params: { arn: 'ch1', userId: 'u1' }, headers: adminHeader() }), res);
      assert.strictEqual(res._body.reason, 'admin disconnect');
    });
  });
});
