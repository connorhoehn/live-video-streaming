/**
 * Unit-level tests for src/api/calls/index.js (hub#1443).
 *
 * Closes the zero-coverage gap on the 13-route Express router mounted at
 * /api/calls. This is the SFU side of the websocket-gateway hangout/call
 * integration loop — the Playwright e2e specs under
 * ../websocket-gateway/e2e/calls/ exercise this surface end-to-end, but
 * no `npm test` red gates a commit that breaks the 400/404/201/200
 * contract.
 *
 * Surfaces under test:
 *   1. serializeCall(call) — Map<participantId, participant> → plain object;
 *      participant entries shallow-cloned; null → null.
 *   2. POST   /              — create call (param-validation gauntlet, 20-cap, 201).
 *   3. GET    /              — list calls (active vs by-participant branch).
 *   4. GET    /:callId       — fetch one (404 on miss).
 *   5. POST   /:callId/accept — accept (404 on "not found" message, 400 otherwise).
 *   6. POST   /:callId/reject — reject (same shape as accept).
 *   7. DELETE /:callId       — end call (duration = endedAt - answeredAt, 0 when unanswered).
 *   8. POST   /:callId/participants — add participant.
 *   9. DELETE /:callId/participants/:participantId — remove participant.
 *  10. POST   /:callId/{mute,unmute,hold,unhold} — flag toggles (4 routes, parallel shape).
 *  11. GET    /:callId/stats — delegates to callManager.getCallStats().
 *
 * Run: node --test test/api/calls-unit.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

// The calls router defines `const router = express.Router()` at module scope,
// so calling the factory more than once accumulates routes on the same router.
// `freshLoad()` busts the require-cache between describe blocks so each test
// group gets a clean factory + clean router instance.
function freshLoad() {
  const factoryPath = require.resolve('../../src/api/calls/index');
  delete require.cache[factoryPath];
  return require('../../src/api/calls/index');
}

// ── Test helpers ──────────────────────────────────────────────────────────────

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

function makeReq({ params = {}, body = {}, query = {} } = {}) {
  return { params, body, query };
}

// Walk the express router stack to find the handler chain for a path+method.
function findRoute(router, method, path) {
  for (const layer of router.stack) {
    if (!layer.route) continue;
    if (layer.route.path !== path) continue;
    const m = method.toLowerCase();
    if (!layer.route.methods[m]) continue;
    return layer.route.stack.map(s => s.handle);
  }
  throw new Error(`route not found: ${method} ${path}`);
}

async function runRoute(router, method, path, req, res) {
  const handlers = findRoute(router, method, path);
  let idx = 0;
  const next = (err) => {
    if (err) throw err;
    const h = handlers[idx++];
    if (!h) return;
    return h(req, res, next);
  };
  await next();
}

// ── Stub fixtures ─────────────────────────────────────────────────────────────

function makeCall(overrides = {}) {
  const participants = overrides.participants || new Map([
    ['alice', { id: 'alice', state: 'connected', muted: false, onHold: false }],
    ['bob', { id: 'bob', state: 'ringing', muted: false, onHold: false }],
  ]);
  return {
    id: overrides.id || 'c-1',
    status: 'ringing',
    callerId: 'alice',
    calleeIds: ['bob'],
    answeredAt: null,
    endedAt: null,
    ...overrides,
    participants,
  };
}

function makeCallManager(overrides = {}) {
  const calls = new Map();
  let nextId = 1;
  const cm = {
    createCall: ({ callerId, calleeIds, metadata }) => {
      const call = makeCall({ id: `c-${nextId++}`, callerId, calleeIds });
      if (metadata !== undefined) call.metadata = metadata;
      calls.set(call.id, call);
      return call;
    },
    getCall: (id) => calls.get(id) || null,
    getActiveCalls: () => Array.from(calls.values()),
    getCallsForParticipant: (pid) => Array.from(calls.values()).filter(c => c.participants.has(pid)),
    acceptCall: (callId) => {
      const c = calls.get(callId);
      if (!c) throw new Error('call not found');
      c.answeredAt = new Date('2026-06-07T00:00:00Z');
      c.status = 'answered';
      return c;
    },
    rejectCall: (callId) => {
      const c = calls.get(callId);
      if (!c) throw new Error('call not found');
      c.status = 'rejected';
      return c;
    },
    endCall: (callId) => {
      const c = calls.get(callId);
      if (!c) throw new Error('call not found');
      c.endedAt = new Date('2026-06-07T00:01:00Z');
      c.status = 'ended';
      return c;
    },
    addParticipant: (callId, participantId) => {
      const c = calls.get(callId);
      if (!c) throw new Error('call not found');
      c.participants.set(participantId, { id: participantId, state: 'ringing' });
      return c;
    },
    removeParticipant: (callId, participantId) => {
      const c = calls.get(callId);
      if (!c) throw new Error('call not found');
      c.participants.delete(participantId);
      return c;
    },
    muteParticipant: (callId, participantId) => {
      const c = calls.get(callId);
      if (!c) throw new Error('call not found');
      const p = c.participants.get(participantId);
      if (p) p.muted = true;
    },
    unmuteParticipant: (callId, participantId) => {
      const c = calls.get(callId);
      if (!c) throw new Error('call not found');
      const p = c.participants.get(participantId);
      if (p) p.muted = false;
    },
    holdCall: (callId, participantId) => {
      const c = calls.get(callId);
      if (!c) throw new Error('call not found');
      const p = c.participants.get(participantId);
      if (p) p.onHold = true;
    },
    unholdCall: (callId, participantId) => {
      const c = calls.get(callId);
      if (!c) throw new Error('call not found');
      const p = c.participants.get(participantId);
      if (p) p.onHold = false;
    },
    getCallStats: () => ({ active: calls.size, total: calls.size, peak: calls.size }),
    _calls: calls,
    ...overrides,
  };
  return cm;
}

function makeFactory() {
  return freshLoad();
}

// ── serializeCall ─────────────────────────────────────────────────────────────

describe('serializeCall', () => {
  const { _internal } = freshLoad();
  const { serializeCall } = _internal;

  it('returns null when input is null', () => {
    assert.equal(serializeCall(null), null);
  });

  it('returns null when input is undefined', () => {
    assert.equal(serializeCall(undefined), null);
  });

  it('converts a Map of participants to a plain object keyed by id', () => {
    const call = makeCall();
    const out = serializeCall(call);
    assert.ok(out.participants && typeof out.participants === 'object');
    assert.ok(!(out.participants instanceof Map),
      'serialized participants must be a plain object, not a Map');
    assert.deepEqual(Object.keys(out.participants).sort(), ['alice', 'bob']);
    assert.equal(out.participants.alice.state, 'connected');
    assert.equal(out.participants.bob.state, 'ringing');
  });

  it('shallow-clones each participant entry (mutating output does not affect input)', () => {
    const call = makeCall();
    const out = serializeCall(call);
    out.participants.alice.muted = true;
    assert.equal(call.participants.get('alice').muted, false,
      'input participant must be unchanged after mutating the serialized copy');
  });

  it('spread-copies the top-level call fields (id, status, callerId, calleeIds preserved)', () => {
    const call = makeCall({ id: 'c-42', status: 'answered', callerId: 'carol', calleeIds: ['dave', 'erin'] });
    const out = serializeCall(call);
    assert.equal(out.id, 'c-42');
    assert.equal(out.status, 'answered');
    assert.equal(out.callerId, 'carol');
    assert.deepEqual(out.calleeIds, ['dave', 'erin']);
  });

  it('JSON.stringify round-trips cleanly (Map→object conversion is the load-bearing reason this helper exists)', () => {
    const call = makeCall();
    const json = JSON.stringify(serializeCall(call));
    const parsed = JSON.parse(json);
    assert.deepEqual(Object.keys(parsed.participants).sort(), ['alice', 'bob']);
    assert.equal(parsed.participants.alice.state, 'connected');
  });
});

// ── POST / (create call) ──────────────────────────────────────────────────────

describe('POST / (create call)', () => {
  function setup() {
    const factory = makeFactory();
    const callManager = makeCallManager();
    const router = factory({ callManager });
    return { router, callManager };
  }

  it('returns 400 when callerId is missing', async () => {
    const { router } = setup();
    const req = makeReq({ body: { calleeIds: ['bob'] } });
    const res = makeRes();
    await runRoute(router, 'POST', '/', req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /callerId/);
  });

  it('returns 400 when calleeIds is not an array', async () => {
    const { router } = setup();
    const req = makeReq({ body: { callerId: 'alice', calleeIds: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/', req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /calleeIds/);
  });

  it('returns 400 when calleeIds is empty', async () => {
    const { router } = setup();
    const req = makeReq({ body: { callerId: 'alice', calleeIds: [] } });
    const res = makeRes();
    await runRoute(router, 'POST', '/', req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /non-empty/);
  });

  it('returns 400 when total participants exceeds 20 (caller + callees)', async () => {
    const { router } = setup();
    // 20 callees + 1 caller = 21 → over cap
    const calleeIds = Array.from({ length: 20 }, (_, i) => `callee-${i}`);
    const req = makeReq({ body: { callerId: 'alice', calleeIds } });
    const res = makeRes();
    await runRoute(router, 'POST', '/', req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /20/);
  });

  it('accepts the boundary case (19 callees + 1 caller = 20 total)', async () => {
    const { router, callManager } = setup();
    const calleeIds = Array.from({ length: 19 }, (_, i) => `callee-${i}`);
    const created = [];
    callManager.createCall = (args) => {
      created.push(args);
      return makeCall({ callerId: args.callerId, calleeIds: args.calleeIds });
    };
    const req = makeReq({ body: { callerId: 'alice', calleeIds } });
    const res = makeRes();
    await runRoute(router, 'POST', '/', req, res);
    assert.equal(res.statusCode, 201);
    assert.equal(created.length, 1);
  });

  it('returns 201 with serialized call on success and passes metadata through', async () => {
    const { router, callManager } = setup();
    const seenArgs = [];
    callManager.createCall = (args) => {
      seenArgs.push(args);
      return makeCall({ id: 'c-new', callerId: args.callerId, calleeIds: args.calleeIds });
    };
    const req = makeReq({ body: { callerId: 'alice', calleeIds: ['bob'], metadata: { topic: 'standup' } } });
    const res = makeRes();
    await runRoute(router, 'POST', '/', req, res);
    assert.equal(res.statusCode, 201);
    assert.equal(seenArgs.length, 1);
    assert.equal(seenArgs[0].callerId, 'alice');
    assert.deepEqual(seenArgs[0].calleeIds, ['bob']);
    assert.deepEqual(seenArgs[0].metadata, { topic: 'standup' });
    assert.equal(res.body.id, 'c-new');
    assert.equal(typeof res.body.participants, 'object');
    assert.ok(!(res.body.participants instanceof Map));
  });

  it('returns 400 when callManager.createCall throws (e.g. duplicate id)', async () => {
    const { router, callManager } = setup();
    callManager.createCall = () => { throw new Error('duplicate'); };
    const req = makeReq({ body: { callerId: 'alice', calleeIds: ['bob'] } });
    const res = makeRes();
    await runRoute(router, 'POST', '/', req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'duplicate');
  });
});

// ── GET / (list calls) ────────────────────────────────────────────────────────

describe('GET / (list calls)', () => {
  function setup() {
    const factory = makeFactory();
    const callManager = makeCallManager();
    const router = factory({ callManager });
    return { router, callManager };
  }

  it('delegates to getActiveCalls when no participantId is provided', async () => {
    const { router, callManager } = setup();
    callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    callManager.createCall({ callerId: 'carol', calleeIds: ['dave'] });

    let called = 0;
    const orig = callManager.getActiveCalls;
    callManager.getActiveCalls = () => { called++; return orig(); };

    const req = makeReq();
    const res = makeRes();
    await runRoute(router, 'GET', '/', req, res);
    assert.equal(called, 1);
    assert.equal(Array.isArray(res.body), true);
    assert.equal(res.body.length, 2);
  });

  it('delegates to getCallsForParticipant when participantId query param is set', async () => {
    const { router, callManager } = setup();
    let seenPid = null;
    callManager.getCallsForParticipant = (pid) => { seenPid = pid; return []; };

    const req = makeReq({ query: { participantId: 'alice' } });
    const res = makeRes();
    await runRoute(router, 'GET', '/', req, res);
    assert.equal(seenPid, 'alice');
    assert.deepEqual(res.body, []);
  });

  it('returns 400 when the manager throws (e.g. invalid query)', async () => {
    const { router, callManager } = setup();
    callManager.getActiveCalls = () => { throw new Error('boom'); };
    const req = makeReq();
    const res = makeRes();
    await runRoute(router, 'GET', '/', req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'boom');
  });
});

// ── GET /:callId ──────────────────────────────────────────────────────────────

describe('GET /:callId', () => {
  function setup() {
    const factory = makeFactory();
    const callManager = makeCallManager();
    const router = factory({ callManager });
    return { router, callManager };
  }

  it('returns 404 when the call does not exist', async () => {
    const { router } = setup();
    const req = makeReq({ params: { callId: 'missing' } });
    const res = makeRes();
    await runRoute(router, 'GET', '/:callId', req, res);
    assert.equal(res.statusCode, 404);
    assert.match(res.body.error, /not found/i);
  });

  it('returns 200 + serialized call when found', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const req = makeReq({ params: { callId: c.id } });
    const res = makeRes();
    await runRoute(router, 'GET', '/:callId', req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, c.id);
    assert.ok(!(res.body.participants instanceof Map));
  });
});

// ── POST /:callId/accept ──────────────────────────────────────────────────────

describe('POST /:callId/accept', () => {
  function setup() {
    const factory = makeFactory();
    const callManager = makeCallManager();
    const router = factory({ callManager });
    return { router, callManager };
  }

  it('returns 400 when participantId is missing', async () => {
    const { router } = setup();
    const req = makeReq({ params: { callId: 'c-1' }, body: {} });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/accept', req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /participantId/);
  });

  it('returns 404 when manager error message includes "not found"', async () => {
    const { router, callManager } = setup();
    callManager.acceptCall = () => { throw new Error('call not found: c-missing'); };
    const req = makeReq({ params: { callId: 'c-missing' }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/accept', req, res);
    assert.equal(res.statusCode, 404);
    assert.match(res.body.error, /not found/);
  });

  it('returns 400 for generic manager errors (no "not found" substring)', async () => {
    const { router, callManager } = setup();
    callManager.acceptCall = () => { throw new Error('already answered'); };
    const req = makeReq({ params: { callId: 'c-1' }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/accept', req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'already answered');
  });

  it('returns 200 + serialized call on the happy path', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const req = makeReq({ params: { callId: c.id }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/accept', req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, c.id);
    assert.equal(res.body.status, 'answered');
    assert.ok(!(res.body.participants instanceof Map));
  });
});

// ── POST /:callId/reject ──────────────────────────────────────────────────────

describe('POST /:callId/reject', () => {
  function setup() {
    const factory = makeFactory();
    const callManager = makeCallManager();
    const router = factory({ callManager });
    return { router, callManager };
  }

  it('returns 200 + serialized call on the happy path (rejects status update)', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const req = makeReq({ params: { callId: c.id }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/reject', req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.id, c.id);
    assert.equal(res.body.status, 'rejected');
  });

  it('returns 400 when participantId is missing', async () => {
    const { router } = setup();
    const req = makeReq({ params: { callId: 'c-1' }, body: {} });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/reject', req, res);
    assert.equal(res.statusCode, 400);
  });

  it('returns 404 on "not found" manager error', async () => {
    const { router, callManager } = setup();
    callManager.rejectCall = () => { throw new Error('call not found'); };
    const req = makeReq({ params: { callId: 'c-x' }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/reject', req, res);
    assert.equal(res.statusCode, 404);
  });
});

// ── DELETE /:callId ───────────────────────────────────────────────────────────

describe('DELETE /:callId (end call)', () => {
  function setup() {
    const factory = makeFactory();
    const callManager = makeCallManager();
    const router = factory({ callManager });
    return { router, callManager };
  }

  it('returns 404 when manager throws "not found"', async () => {
    const { router, callManager } = setup();
    callManager.endCall = () => { throw new Error('call not found'); };
    const req = makeReq({ params: { callId: 'c-missing' } });
    const res = makeRes();
    await runRoute(router, 'DELETE', '/:callId', req, res);
    assert.equal(res.statusCode, 404);
  });

  it('returns {callId, status, duration} with non-zero duration when answeredAt is set', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    callManager.endCall = (callId) => {
      const call = callManager._calls.get(callId);
      call.answeredAt = new Date('2026-06-07T00:00:00Z');
      call.endedAt = new Date('2026-06-07T00:00:42Z');
      call.status = 'ended';
      return call;
    };
    const req = makeReq({ params: { callId: c.id } });
    const res = makeRes();
    await runRoute(router, 'DELETE', '/:callId', req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(Object.keys(res.body).sort(), ['callId', 'duration', 'status']);
    assert.equal(res.body.callId, c.id);
    assert.equal(res.body.status, 'ended');
    assert.equal(res.body.duration, 42000);
  });

  it('returns duration = 0 when the call was never answered (answeredAt = null)', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    callManager.endCall = (callId) => {
      const call = callManager._calls.get(callId);
      call.answeredAt = null;
      call.endedAt = new Date('2026-06-07T00:00:42Z');
      call.status = 'ended';
      return call;
    };
    const req = makeReq({ params: { callId: c.id } });
    const res = makeRes();
    await runRoute(router, 'DELETE', '/:callId', req, res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.duration, 0);
  });

  it('returns 400 for generic manager errors', async () => {
    const { router, callManager } = setup();
    callManager.endCall = () => { throw new Error('already ended'); };
    const req = makeReq({ params: { callId: 'c-1' } });
    const res = makeRes();
    await runRoute(router, 'DELETE', '/:callId', req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'already ended');
  });
});

// ── POST /:callId/participants (add) ──────────────────────────────────────────

describe('POST /:callId/participants (add participant)', () => {
  function setup() {
    const factory = makeFactory();
    const callManager = makeCallManager();
    const router = factory({ callManager });
    return { router, callManager };
  }

  it('returns 400 when participantId is missing', async () => {
    const { router } = setup();
    const req = makeReq({ params: { callId: 'c-1' }, body: {} });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/participants', req, res);
    assert.equal(res.statusCode, 400);
  });

  it('returns 200 + serialized call on the happy path and addParticipant is called with the right ids', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const seen = [];
    callManager.addParticipant = (callId, participantId) => {
      seen.push({ callId, participantId });
      c.participants.set(participantId, { id: participantId, state: 'ringing' });
      return c;
    };
    const req = makeReq({ params: { callId: c.id }, body: { participantId: 'carol' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/participants', req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen, [{ callId: c.id, participantId: 'carol' }]);
    assert.ok(res.body.participants.carol, 'serialized output must include the new participant');
  });

  it('returns 404 on "not found" manager error', async () => {
    const { router, callManager } = setup();
    callManager.addParticipant = () => { throw new Error('call not found'); };
    const req = makeReq({ params: { callId: 'c-x' }, body: { participantId: 'carol' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/participants', req, res);
    assert.equal(res.statusCode, 404);
  });
});

// ── DELETE /:callId/participants/:participantId (remove) ──────────────────────

describe('DELETE /:callId/participants/:participantId (remove participant)', () => {
  function setup() {
    const factory = makeFactory();
    const callManager = makeCallManager();
    const router = factory({ callManager });
    return { router, callManager };
  }

  it('returns 200 + serialized call after removing the participant', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const seen = [];
    callManager.removeParticipant = (callId, participantId) => {
      seen.push({ callId, participantId });
      c.participants.delete(participantId);
      return c;
    };
    const req = makeReq({ params: { callId: c.id, participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'DELETE', '/:callId/participants/:participantId', req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(seen, [{ callId: c.id, participantId: 'bob' }]);
    assert.equal(res.body.participants.bob, undefined);
  });

  it('returns 404 on "not found" manager error', async () => {
    const { router, callManager } = setup();
    callManager.removeParticipant = () => { throw new Error('call not found'); };
    const req = makeReq({ params: { callId: 'c-x', participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'DELETE', '/:callId/participants/:participantId', req, res);
    assert.equal(res.statusCode, 404);
  });
});

// ── Flag-toggle routes (mute, unmute, hold, unhold) ───────────────────────────

describe('mute / unmute / hold / unhold (flag-toggle routes)', () => {
  function setup() {
    const factory = makeFactory();
    const callManager = makeCallManager();
    const router = factory({ callManager });
    return { router, callManager };
  }

  it('POST /:callId/mute → 200 + {success:true} + calls muteParticipant', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const seen = [];
    callManager.muteParticipant = (callId, pid) => { seen.push({ callId, pid }); };
    const req = makeReq({ params: { callId: c.id }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/mute', req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true });
    assert.deepEqual(seen, [{ callId: c.id, pid: 'bob' }]);
  });

  it('POST /:callId/unmute → 200 + {success:true} + calls unmuteParticipant', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const seen = [];
    callManager.unmuteParticipant = (callId, pid) => { seen.push({ callId, pid }); };
    const req = makeReq({ params: { callId: c.id }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/unmute', req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true });
    assert.deepEqual(seen, [{ callId: c.id, pid: 'bob' }]);
  });

  it('POST /:callId/hold → 200 + {success:true} + calls holdCall', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const seen = [];
    callManager.holdCall = (callId, pid) => { seen.push({ callId, pid }); };
    const req = makeReq({ params: { callId: c.id }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/hold', req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true });
    assert.deepEqual(seen, [{ callId: c.id, pid: 'bob' }]);
  });

  it('POST /:callId/unhold → 200 + {success:true} + calls unholdCall', async () => {
    const { router, callManager } = setup();
    const c = callManager.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const seen = [];
    callManager.unholdCall = (callId, pid) => { seen.push({ callId, pid }); };
    const req = makeReq({ params: { callId: c.id }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/unhold', req, res);
    assert.equal(res.statusCode, 200);
    assert.deepEqual(res.body, { success: true });
    assert.deepEqual(seen, [{ callId: c.id, pid: 'bob' }]);
  });

  it('all four routes return 400 when participantId is missing (spot-check via mute)', async () => {
    const { router } = setup();
    const req = makeReq({ params: { callId: 'c-1' }, body: {} });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/mute', req, res);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error, /participantId/);
  });

  it('all four routes return 404 on "not found" manager error (spot-check via hold)', async () => {
    const { router, callManager } = setup();
    callManager.holdCall = () => { throw new Error('call not found'); };
    const req = makeReq({ params: { callId: 'c-x' }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/hold', req, res);
    assert.equal(res.statusCode, 404);
  });

  it('all four routes return 400 for generic manager errors (spot-check via unmute)', async () => {
    const { router, callManager } = setup();
    callManager.unmuteParticipant = () => { throw new Error('participant not in call'); };
    const req = makeReq({ params: { callId: 'c-1' }, body: { participantId: 'bob' } });
    const res = makeRes();
    await runRoute(router, 'POST', '/:callId/unmute', req, res);
    assert.equal(res.statusCode, 400);
    assert.equal(res.body.error, 'participant not in call');
  });
});

// ── GET /:callId/stats ────────────────────────────────────────────────────────

describe('GET /:callId/stats', () => {
  it('delegates to callManager.getCallStats() and returns its result verbatim', async () => {
    const factory = makeFactory();
    const callManager = makeCallManager();
    let called = 0;
    callManager.getCallStats = () => { called++; return { active: 3, total: 17, peak: 9 }; };
    const router = factory({ callManager });
    const req = makeReq({ params: { callId: 'c-1' } });
    const res = makeRes();
    await runRoute(router, 'GET', '/:callId/stats', req, res);
    assert.equal(called, 1);
    assert.deepEqual(res.body, { active: 3, total: 17, peak: 9 });
  });
});
