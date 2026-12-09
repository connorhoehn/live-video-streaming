/**
 * Unit tests for src/api/admin/disconnect.js — Admin moderation endpoints
 *
 * Validates:
 *   1. disconnectParticipant() DELETE: successful transport closure, auth checks, transportManager not wired → 503
 *   2. disconnectChatUser() DELETE: successful disconnect, auth checks, chatHub not wired → 503
 *   3. isAuthorized() helper: validates bearer token against ADMIN_TOKEN env var
 *   4. Error handling: transport close failures logged but don't halt sweep, chatHub errors → 500
 *   5. Best-effort sweep: partial transport close failures still report success with counts
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const disconnect = require('../../../src/api/admin/disconnect');

// ── Test helpers ─────────────────────────────────────────────────────────────

function makeMockRequest(params = {}, body = {}, headers = {}) {
  return { params, body, headers };
}

function makeMockResponse() {
  let statusCode = 200;
  let body = null;
  let contentType = null;

  return {
    status(code) {
      statusCode = code;
      return this;
    },
    json(data) {
      body = data;
      return this;
    },
    type(mime) {
      contentType = mime;
      return this;
    },
    send(data) {
      body = data;
      return this;
    },
    getStatus: () => statusCode,
    getBody: () => body,
    getContentType: () => contentType
  };
}

function makeMockTransportManager(transports = {}) {
  const closed = [];

  return {
    transports,
    closed,
    getTransportsByParticipant() {
      return transports;
    },
    async closeTransport(id) {
      closed.push(id);
      // Check if this transport should fail
      const allTransports = Object.values(transports).flat();
      const t = allTransports.find(tr => tr.id === id);
      if (t && t.shouldFail) {
        throw new Error('Transport close failed');
      }
      return true;
    }
  };
}

function makeMockChatHub() {
  const disconnected = [];

  return {
    disconnected,
    async disconnectUser({ arn, userId, reason, actor }) {
      disconnected.push({ arn, userId, reason, actor });
      return 1; // Number of connections closed
    }
  };
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe('src/api/admin/disconnect.js', () => {
  let originalAdminToken;

  beforeEach(() => {
    originalAdminToken = process.env.ADMIN_TOKEN;
    process.env.ADMIN_TOKEN = 'test-secret-token';
  });

  afterEach(() => {
    if (originalAdminToken !== undefined) {
      process.env.ADMIN_TOKEN = originalAdminToken;
    } else {
      delete process.env.ADMIN_TOKEN;
    }
  });

  describe('disconnectParticipant()', () => {
    it('returns 401 when Authorization header missing', async () => {
      const deps = { transportManager: makeMockTransportManager() };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p123' },
        {},
        {}
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 401);
      assert.strictEqual(res.getBody(), 'unauthorized');
    });

    it('returns 401 when bearer token invalid', async () => {
      const deps = { transportManager: makeMockTransportManager() };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p123' },
        {},
        { authorization: 'Bearer wrong-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 401);
      assert.strictEqual(res.getBody(), 'unauthorized');
    });

    it('returns 503 when transportManager not wired', async () => {
      const deps = {};
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p123' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 503);
      assert.deepStrictEqual(res.getBody(), { error: 'transportManager not wired' });
    });

    it('closes all transports for participant and returns counts', async () => {
      const transports = {
        'p123': [
          { id: 't1', participantId: 'p123', roomId: 'arn:channel:test' },
          { id: 't2', participantId: 'p123', roomId: 'arn:channel:test' },
          { id: 't3', participantId: 'p123', roomId: 'arn:channel:test' }
        ]
      };
      const tm = makeMockTransportManager(transports);
      const deps = { transportManager: tm };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p123' },
        { reason: 'moderator action' },
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const body = res.getBody();
      assert.strictEqual(body.ok, true);
      assert.strictEqual(body.arn, 'arn:channel:test');
      assert.strictEqual(body.participantId, 'p123');
      assert.strictEqual(body.transportsClosed, 3);
      assert.strictEqual(body.transportsAttempted, 3);
      assert.strictEqual(body.reason, 'moderator action');
      assert.deepStrictEqual(tm.closed, ['t1', 't2', 't3']);
    });

    it('returns 200 with 0 closed when participant has no transports', async () => {
      const tm = makeMockTransportManager({});
      const deps = { transportManager: tm };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'nonexistent' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const body = res.getBody();
      assert.strictEqual(body.transportsClosed, 0);
      assert.strictEqual(body.transportsAttempted, 0);
    });

    it('uses default reason when not provided', async () => {
      const transports = { 'p456': [{ id: 't1', roomId: 'arn:channel:test' }] };
      const tm = makeMockTransportManager(transports);
      const deps = { transportManager: tm };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p456' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      assert.strictEqual(res.getBody().reason, 'admin disconnect');
    });

    it('continues closing transports even when some fail (best-effort)', async () => {
      const transports = {
        'p789': [
          { id: 't1', roomId: 'arn:channel:test' },
          { id: 't2', shouldFail: true, roomId: 'arn:channel:test' },
          { id: 't3', roomId: 'arn:channel:test' }
        ]
      };
      const tm = makeMockTransportManager(transports);
      const deps = { transportManager: tm };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p789' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const body = res.getBody();
      assert.strictEqual(body.transportsClosed, 2); // t1 and t3 succeeded
      assert.strictEqual(body.transportsAttempted, 3);
      // Verify all were attempted
      assert.deepStrictEqual(tm.closed, ['t1', 't2', 't3']);
    });

    it('returns 500 when transportManager throws unexpected error', async () => {
      const tm = {
        getTransportsByParticipant() {
          throw new Error('Redis connection lost');
        }
      };
      const deps = { transportManager: tm };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p123' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 500);
      assert.strictEqual(res.getBody().error, 'Redis connection lost');
    });

    it('closes only the transports in the requested channel when the id is reused elsewhere', async () => {
      const transports = {
        host: [
          { id: 'tA', roomId: 'arn:channel:a' },
          { id: 'tB', roomId: 'arn:channel:b' },
        ]
      };
      const tm = makeMockTransportManager(transports);
      const handler = disconnect.disconnectParticipant({ transportManager: tm });
      const req = makeMockRequest(
        { arn: 'arn:channel:b', participantId: 'host' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      assert.deepStrictEqual(tm.closed, ['tB']);
      assert.strictEqual(res.getBody().transportsAttempted, 1);
      assert.strictEqual(res.getBody().transportsClosed, 1);
    });

    it('decodes URL-encoded arn and participantId', async () => {
      const transports = { 'user@example.com': [{ id: 't1', roomId: 'arn:channel:test' }] };
      const tm = makeMockTransportManager(transports);
      const deps = { transportManager: tm };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn%3Achannel%3Atest', participantId: 'user%40example.com' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const body = res.getBody();
      assert.strictEqual(body.arn, 'arn:channel:test');
      assert.strictEqual(body.participantId, 'user@example.com');
      assert.strictEqual(body.transportsClosed, 1);
    });
  });

  describe('disconnectChatUser()', () => {
    it('returns 401 when Authorization header missing', async () => {
      const deps = { chatHub: makeMockChatHub() };
      const handler = disconnect.disconnectChatUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', userId: 'u123' },
        {},
        {}
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 401);
      assert.strictEqual(res.getBody(), 'unauthorized');
    });

    it('returns 401 when bearer token invalid', async () => {
      const deps = { chatHub: makeMockChatHub() };
      const handler = disconnect.disconnectChatUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', userId: 'u123' },
        {},
        { authorization: 'Bearer invalid-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 401);
      assert.strictEqual(res.getBody(), 'unauthorized');
    });

    it('returns 400 for a user id over 128 characters (the chat user id limit)', async () => {
      const hub = makeMockChatHub();
      const handler = disconnect.disconnectChatUser({ chatHub: hub });
      const req = makeMockRequest(
        { arn: 'arn:channel:test', userId: 'u'.repeat(129) },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();
      await handler(req, res);
      assert.strictEqual(res.getStatus(), 400);
      assert.match(res.getBody().error, /128/);
    });

    it('returns 503 when chatHub not wired', async () => {
      const deps = {};
      const handler = disconnect.disconnectChatUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', userId: 'u123' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 503);
      assert.deepStrictEqual(res.getBody(), { error: 'chatHub not wired' });
    });

    it('disconnects user and returns success', async () => {
      const hub = makeMockChatHub();
      const deps = { chatHub: hub };
      const handler = disconnect.disconnectChatUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', userId: 'u456' },
        { reason: 'violation' },
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const body = res.getBody();
      assert.strictEqual(body.ok, true);
      assert.strictEqual(body.arn, 'arn:channel:test');
      assert.strictEqual(body.userId, 'u456');
      assert.strictEqual(body.broadcast, 1);
      assert.strictEqual(body.reason, 'violation');

      // Verify chatHub was called
      assert.strictEqual(hub.disconnected.length, 1);
      assert.strictEqual(hub.disconnected[0].userId, 'u456');
      assert.strictEqual(hub.disconnected[0].reason, 'violation');
      // The moderation log attributes the kick to the operator credential.
      assert.deepStrictEqual(hub.disconnected[0].actor, { userId: 'server', credential: 'admin' });
    });

    it('uses default reason when not provided', async () => {
      const hub = makeMockChatHub();
      const deps = { chatHub: hub };
      const handler = disconnect.disconnectChatUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', userId: 'u789' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      assert.strictEqual(res.getBody().reason, 'admin disconnect');
    });

    it('returns 500 when chatHub throws error', async () => {
      const hub = {
        async disconnectUser() {
          throw new Error('WebSocket server unavailable');
        }
      };
      const deps = { chatHub: hub };
      const handler = disconnect.disconnectChatUser(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', userId: 'u123' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 500);
      assert.strictEqual(res.getBody().error, 'WebSocket server unavailable');
    });

    it('decodes URL-encoded arn and userId', async () => {
      const hub = makeMockChatHub();
      const deps = { chatHub: hub };
      const handler = disconnect.disconnectChatUser(deps);
      const req = makeMockRequest(
        { arn: 'arn%3Achannel%3Atest', userId: 'user%40example.com' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
      const body = res.getBody();
      assert.strictEqual(body.arn, 'arn:channel:test');
      assert.strictEqual(body.userId, 'user@example.com');
    });
  });

  describe('Authorization', () => {
    it('accepts valid bearer token', async () => {
      const deps = { transportManager: makeMockTransportManager({}) };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p123' },
        {},
        { authorization: 'Bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
    });

    it('accepts bearer token with lowercase "bearer"', async () => {
      const deps = { transportManager: makeMockTransportManager({}) };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p123' },
        {},
        { authorization: 'bearer test-secret-token' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 200);
    });

    it('rejects non-bearer auth schemes', async () => {
      const deps = { transportManager: makeMockTransportManager({}) };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p123' },
        {},
        { authorization: 'Basic dGVzdDp0ZXN0' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 401);
    });

    it('returns 500 (misconfigured) when ADMIN_TOKEN env var is unset', async () => {
      // No default token — endpoints must refuse ALL traffic when unconfigured.
      delete process.env.ADMIN_TOKEN;

      const deps = { transportManager: makeMockTransportManager({}) };
      const handler = disconnect.disconnectParticipant(deps);
      const req = makeMockRequest(
        { arn: 'arn:channel:test', participantId: 'p123' },
        {},
        { authorization: 'Bearer admin' }
      );
      const res = makeMockResponse();

      await handler(req, res);

      assert.strictEqual(res.getStatus(), 500);
    });
  });
});
