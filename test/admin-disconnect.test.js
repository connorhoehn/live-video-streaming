/**
 * Unit tests for src/api/admin/disconnect.js (hub#142).
 *
 * Mocks transportManager + chatHub. Verifies:
 *   - DisconnectParticipant closes every transport owned by participantId
 *   - DisconnectUser invokes chatHub.disconnectUser with the right shape
 *   - both endpoints reject unauthorized callers
 *   - both endpoints surface dependency-not-wired as 503
 */

'use strict';

const assert = require('assert');
const { disconnectParticipant, disconnectChatUser } = require('../src/api/admin/disconnect');

function makeReq({ params = {}, headers = {}, body = {} } = {}) {
  return {
    params,
    headers,
    body,
  };
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    type() { return this; },
    send(b) { this.body = b; return this; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; return this; },
  };
}

const ADMIN = 'test-admin-token-h142';

function authHeader() {
  return { authorization: `Bearer ${ADMIN}` };
}

async function runTest(name, fn) {
  try {
    process.env.ADMIN_TOKEN = ADMIN;
    await fn();
    console.log(`PASS  ${name}`);
    return true;
  } catch (err) {
    console.error(`FAIL  ${name}: ${err && err.message}`);
    if (err && err.stack) console.error(err.stack);
    return false;
  }
}

// ── Disconnect participant ────────────────────────────────────────────

async function testParticipantClosesAllTransports() {
  const closed = [];
  const tm = {
    getTransportsByParticipant() {
      return {
        'p-alice': [
          { id: 't-1', type: 'producer', roomId: 'arn:test' },
          { id: 't-2', type: 'consumer', roomId: 'arn:test' },
        ],
        'p-bob': [{ id: 't-3', type: 'producer', roomId: 'arn:test' }],
      };
    },
    async closeTransport(id) { closed.push(id); return true; },
  };

  const res = makeRes();
  await disconnectParticipant({ transportManager: tm })(
    makeReq({
      params: { arn: 'arn:test', participantId: 'p-alice' },
      headers: authHeader(),
    }),
    res
  );

  assert.strictEqual(res.statusCode, 200);
  assert.deepStrictEqual(closed.sort(), ['t-1', 't-2']);
  assert.strictEqual(res.body.transportsClosed, 2);
  assert.strictEqual(res.body.participantId, 'p-alice');
}

async function testParticipantNoMatchIsBenign() {
  const tm = {
    getTransportsByParticipant() { return { 'someone-else': [{ id: 't-x' }] }; },
    async closeTransport() { throw new Error('should not be called'); },
  };
  const res = makeRes();
  await disconnectParticipant({ transportManager: tm })(
    makeReq({
      params: { arn: 'arn:test', participantId: 'p-ghost' },
      headers: authHeader(),
    }),
    res
  );
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.transportsClosed, 0);
  assert.strictEqual(res.body.transportsAttempted, 0);
}

async function testParticipantUnauthorized() {
  const res = makeRes();
  await disconnectParticipant({ transportManager: {} })(
    makeReq({ params: { arn: 'arn:test', participantId: 'p-1' }, headers: {} }),
    res
  );
  assert.strictEqual(res.statusCode, 401);
}

async function testParticipantNoTransportManager() {
  const res = makeRes();
  await disconnectParticipant({})(
    makeReq({ params: { arn: 'arn:test', participantId: 'p-1' }, headers: authHeader() }),
    res
  );
  assert.strictEqual(res.statusCode, 503);
}

// ── Disconnect chat user ──────────────────────────────────────────────

async function testChatUserKickInvokesHub() {
  const calls = [];
  const hub = {
    async disconnectUser(args) { calls.push(args); return 7; },
  };
  const res = makeRes();
  await disconnectChatUser({ chatHub: hub })(
    makeReq({
      params: { arn: 'arn:test', userId: 'spammer' },
      headers: authHeader(),
      body: { reason: 'tos violation' },
    }),
    res
  );
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].arn, 'arn:test');
  assert.strictEqual(calls[0].userId, 'spammer');
  assert.strictEqual(calls[0].reason, 'tos violation');
  assert.strictEqual(res.body.broadcast, 7);
}

async function testChatUserUnauthorized() {
  const res = makeRes();
  await disconnectChatUser({ chatHub: { async disconnectUser() {} } })(
    makeReq({ params: { arn: 'arn:test', userId: 'u' }, headers: {} }),
    res
  );
  assert.strictEqual(res.statusCode, 401);
}

async function testChatUserNoHub() {
  const res = makeRes();
  await disconnectChatUser({})(
    makeReq({ params: { arn: 'arn:test', userId: 'u' }, headers: authHeader() }),
    res
  );
  assert.strictEqual(res.statusCode, 503);
}

async function main() {
  console.log('\n=== admin disconnect (hub#142) ===');
  const results = [];
  results.push(await runTest('participant: closes every transport', testParticipantClosesAllTransports));
  results.push(await runTest('participant: no match is benign', testParticipantNoMatchIsBenign));
  results.push(await runTest('participant: unauthorized → 401', testParticipantUnauthorized));
  results.push(await runTest('participant: no transportManager → 503', testParticipantNoTransportManager));
  results.push(await runTest('chat user: invokes chatHub.disconnectUser', testChatUserKickInvokesHub));
  results.push(await runTest('chat user: unauthorized → 401', testChatUserUnauthorized));
  results.push(await runTest('chat user: no chatHub → 503', testChatUserNoHub));

  const passed = results.filter(Boolean).length;
  const total = results.length;
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
}

main().catch((err) => {
  console.error('test harness crashed:', err);
  process.exit(2);
});
