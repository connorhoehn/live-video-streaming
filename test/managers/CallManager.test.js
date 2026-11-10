/**
 * Unit tests for src/managers/CallManager.js (hub#1449).
 *
 * Closes the zero-coverage gap on the in-memory state machine beneath
 * the calls router (src/api/calls/index.js, covered separately by
 * hub#1443). CallManager owns the ring → answer → end lifecycle, the
 * DIRECT-call rejection cascade, the auto-end-on-empty cascade, the
 * mute/hold producer pause/resume side effects, and the 8 lifecycle
 * events the gateway UI subscribes to.
 *
 * Surfaces under test:
 *   - constructor — wires deps, initializes maps.
 *   - createCall — validation, room creation, participant seeding,
 *     DIRECT vs GROUP classification, ring timer setup.
 *   - ring-timeout — fires endCall(callId, 'timeout') after 30s.
 *   - acceptCall — state validation, ring-timer clearance, event emit.
 *   - rejectCall — DIRECT vs GROUP cascade behavior.
 *   - endCall — idempotency, duration computation.
 *   - addParticipant / removeParticipant — caps, auto-end cascade.
 *   - muteParticipant / unmuteParticipant — producer pause/resume +
 *     unmute-while-on-hold gate.
 *   - holdCall / unholdCall — symmetric, unhold-while-muted gate.
 *   - getCall / getActiveCalls / getCallsForParticipant — lookups.
 *   - getCallStats — duration aggregation across all calls.
 *   - _clearRingTimer — cleanup helper.
 *
 * Run: node --test test/managers/CallManager.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, beforeEach, afterEach } = require('node:test');
const CallManager = require('../../src/managers/CallManager');

// ── Stub fixtures ─────────────────────────────────────────────────────────────

function makeRoomManager() {
  const rooms = [];
  return {
    createRoom: (opts) => { rooms.push(opts); return { id: opts.roomId, participants: new Map() }; },
    _rooms: rooms,
  };
}

function makeProducer() {
  const calls = { pause: 0, resume: 0 };
  return {
    pause: () => { calls.pause++; },
    resume: () => { calls.resume++; },
    _calls: calls,
  };
}

function makeTransportManager(producersById = {}) {
  return {
    getProducer: (pid) => producersById[pid] || null,
    _producers: producersById,
  };
}

function makeWebhookDispatcher() {
  return { emit: () => {} };
}

function makeDeps(overrides = {}) {
  return {
    roomManager: makeRoomManager(),
    transportManager: makeTransportManager(),
    webhookDispatcher: makeWebhookDispatcher(),
    ...overrides,
  };
}

// ── Event-capture helper ──────────────────────────────────────────────────────
// Wraps a CallManager instance so every emit is recorded in a per-test array.

function captureEvents(mgr) {
  const events = [];
  const origEmit = mgr.emit.bind(mgr);
  mgr.emit = (name, payload) => {
    events.push({ name, payload });
    return origEmit(name, payload);
  };
  return events;
}

// ── Test hygiene helper ───────────────────────────────────────────────────────
// CallManager's ring timer is setTimeout(..., 30000) WITHOUT .unref() — leaks
// would hang the runner. clearAll() walks the manager's own ringTimers map.

function clearAllRingTimers(mgr) {
  for (const t of mgr.ringTimers.values()) clearTimeout(t);
  mgr.ringTimers.clear();
}

// ─────────────────────────────────────────────────────────────────────────────
// constructor
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — constructor', () => {
  it('wires the three deps without validation', () => {
    const deps = makeDeps();
    const mgr = new CallManager(deps);
    assert.strictEqual(mgr.roomManager, deps.roomManager);
    assert.strictEqual(mgr.transportManager, deps.transportManager);
    assert.strictEqual(mgr.webhookDispatcher, deps.webhookDispatcher);
  });

  it('initializes calls + ringTimers as empty Maps', () => {
    const mgr = new CallManager(makeDeps());
    assert.ok(mgr.calls instanceof Map);
    assert.ok(mgr.ringTimers instanceof Map);
    assert.strictEqual(mgr.calls.size, 0);
    assert.strictEqual(mgr.ringTimers.size, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// createCall
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — createCall', () => {
  let mgr;

  beforeEach(() => { mgr = new CallManager(makeDeps()); });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('throws when callerId is missing', () => {
    assert.throws(() => mgr.createCall({ calleeIds: ['bob'] }), /callerId/);
  });

  it('throws when calleeIds is empty', () => {
    assert.throws(() => mgr.createCall({ callerId: 'alice', calleeIds: [] }), /calleeId/);
  });

  it('throws when calleeIds is undefined', () => {
    assert.throws(() => mgr.createCall({ callerId: 'alice' }), /calleeId/);
  });

  it('throws when total participants exceeds 20 (20 callees + 1 caller = 21)', () => {
    const calleeIds = Array.from({ length: 20 }, (_, i) => `c${i}`);
    assert.throws(() => mgr.createCall({ callerId: 'alice', calleeIds }), /20/);
  });

  it('accepts the boundary case (19 callees + 1 caller = 20 total)', () => {
    const calleeIds = Array.from({ length: 19 }, (_, i) => `c${i}`);
    const call = mgr.createCall({ callerId: 'alice', calleeIds });
    assert.strictEqual(call.participants.size, 20);
  });

  it('classifies as DIRECT when calleeIds.length === 1', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    assert.strictEqual(call.type, 'direct');
  });

  it('classifies as GROUP when calleeIds.length >= 2', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob', 'carol'] });
    assert.strictEqual(call.type, 'group');
  });

  it('calls roomManager.createRoom with {roomId, settings:{allowProducers:true}}', () => {
    mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    assert.strictEqual(mgr.roomManager._rooms.length, 1);
    const roomCall = mgr.roomManager._rooms[0];
    assert.ok(roomCall.roomId.startsWith('room_'));
    assert.deepStrictEqual(roomCall.settings, { allowProducers: true });
  });

  it('seeds caller with status ACTIVE and callees with status RINGING', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob', 'carol'] });
    assert.strictEqual(call.participants.get('alice').status, 'active');
    assert.strictEqual(call.participants.get('bob').status, 'ringing');
    assert.strictEqual(call.participants.get('carol').status, 'ringing');
  });

  it('emits call:ringing with {callId, callerId, calleeIds}', () => {
    const events = captureEvents(mgr);
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const ringing = events.find(e => e.name === 'call:ringing');
    assert.ok(ringing, 'expected call:ringing event');
    assert.strictEqual(ringing.payload.callId, call.id);
    assert.strictEqual(ringing.payload.callerId, 'alice');
    assert.deepStrictEqual(ringing.payload.calleeIds, ['bob']);
  });

  it('records a ring timer in ringTimers keyed by callId', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    assert.ok(mgr.ringTimers.get(call.id), 'expected a ring timer to be set');
  });

  it('passes metadata through to the created call object', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'], metadata: { topic: 'standup' } });
    assert.deepStrictEqual(call.metadata, { topic: 'standup' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// ring-timeout
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — ring timeout', () => {
  let mgr;

  beforeEach(() => { mgr = new CallManager(makeDeps()); });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('triggers endCall(callId, "timeout") when the ring timer fires', () => {
    const events = captureEvents(mgr);
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });

    // Pull the stored timer and manually fire its callback — no 30s wait.
    const timer = mgr.ringTimers.get(call.id);
    assert.ok(timer && timer._onTimeout, 'expected the timer to expose _onTimeout');
    timer._onTimeout();

    const ended = events.find(e => e.name === 'call:ended');
    assert.ok(ended, 'expected call:ended after ring timeout');
    assert.strictEqual(ended.payload.callId, call.id);
    assert.strictEqual(ended.payload.reason, 'timeout');
    assert.strictEqual(call.status, 'ENDED');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// acceptCall
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — acceptCall', () => {
  let mgr;

  beforeEach(() => { mgr = new CallManager(makeDeps()); });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('throws when callId is unknown', () => {
    assert.throws(() => mgr.acceptCall('nope', 'bob'), /not found/);
  });

  it('throws when the call is not in RINGING state', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    mgr.acceptCall(call.id, 'bob');
    assert.throws(() => mgr.acceptCall(call.id, 'bob'), /not in RINGING state/);
  });

  it('throws when the participant is not in the call', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    assert.throws(() => mgr.acceptCall(call.id, 'stranger'), /not found/);
  });

  it('throws when the participant is not in RINGING state (caller is ACTIVE)', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    assert.throws(() => mgr.acceptCall(call.id, 'alice'), /not in RINGING state/);
  });

  it('flips participant to ACTIVE, call to ACTIVE, sets answeredAt, clears timer, emits call:active', () => {
    const events = captureEvents(mgr);
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const result = mgr.acceptCall(call.id, 'bob');

    assert.strictEqual(result.participants.get('bob').status, 'active');
    assert.strictEqual(result.status, 'ACTIVE');
    assert.ok(result.answeredAt instanceof Date);
    assert.strictEqual(mgr.ringTimers.get(call.id), undefined, 'ring timer must be cleared');

    const active = events.find(e => e.name === 'call:active');
    assert.ok(active, 'expected call:active event');
    assert.strictEqual(active.payload.callId, call.id);
    assert.deepStrictEqual(active.payload.participants.sort(), ['alice', 'bob']);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// rejectCall
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — rejectCall', () => {
  let mgr;

  beforeEach(() => { mgr = new CallManager(makeDeps()); });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('throws when callId is unknown', () => {
    assert.throws(() => mgr.rejectCall('nope', 'bob'), /not found/);
  });

  it('throws when the call has already ended', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    mgr.endCall(call.id);
    assert.throws(() => mgr.rejectCall(call.id, 'bob'), /already ended/);
  });

  it('throws when the participant is not in the call', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    assert.throws(() => mgr.rejectCall(call.id, 'stranger'), /not found/);
  });

  it('DIRECT call: when the sole callee rejects, the call auto-ends with reason=rejected', () => {
    const events = captureEvents(mgr);
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    mgr.rejectCall(call.id, 'bob');

    assert.strictEqual(call.status, 'ENDED');
    const ended = events.find(e => e.name === 'call:ended');
    assert.ok(ended, 'expected call:ended on DIRECT-call rejection cascade');
    assert.strictEqual(ended.payload.reason, 'rejected');
  });

  it('GROUP call: one of N callees rejecting does NOT cascade', () => {
    const events = captureEvents(mgr);
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob', 'carol'] });
    mgr.rejectCall(call.id, 'bob');

    assert.strictEqual(call.status, 'RINGING', 'call must stay RINGING when only one callee rejects');
    assert.strictEqual(call.participants.get('bob').status, 'rejected');
    assert.strictEqual(call.participants.get('carol').status, 'ringing');
    assert.strictEqual(events.find(e => e.name === 'call:ended'), undefined);
  });

  it('GROUP call: when ALL callees reject, the call still does NOT cascade (only DIRECT cascades)', () => {
    const events = captureEvents(mgr);
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob', 'carol'] });
    mgr.rejectCall(call.id, 'bob');
    mgr.rejectCall(call.id, 'carol');

    assert.strictEqual(call.status, 'RINGING', 'GROUP rejection is non-cascading by design');
    assert.strictEqual(events.find(e => e.name === 'call:ended'), undefined);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// endCall
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — endCall', () => {
  let mgr;

  beforeEach(() => { mgr = new CallManager(makeDeps()); });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('throws when callId is unknown', () => {
    assert.throws(() => mgr.endCall('nope'), /not found/);
  });

  it('is idempotent on an already-ENDED call (no re-emit of call:ended)', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    mgr.endCall(call.id);
    const events = captureEvents(mgr);
    const result = mgr.endCall(call.id);
    assert.strictEqual(result, call);
    assert.strictEqual(events.length, 0, 'second endCall must not re-emit call:ended');
  });

  it('computes duration = endedAt - answeredAt when the call was answered', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    mgr.acceptCall(call.id, 'bob');
    // Backdate answeredAt 5 seconds for a deterministic non-zero duration.
    call.answeredAt = new Date(Date.now() - 5000);

    const events = captureEvents(mgr);
    mgr.endCall(call.id);
    const ended = events.find(e => e.name === 'call:ended');
    assert.ok(ended.payload.duration >= 4000, 'duration should be at least ~5000ms');
  });

  it('returns duration = 0 when the call was never answered', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const events = captureEvents(mgr);
    mgr.endCall(call.id);
    const ended = events.find(e => e.name === 'call:ended');
    assert.strictEqual(ended.payload.duration, 0);
  });

  it('clears the ring timer on end', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    assert.ok(mgr.ringTimers.get(call.id), 'timer must exist before endCall');
    mgr.endCall(call.id);
    assert.strictEqual(mgr.ringTimers.get(call.id), undefined);
  });

  it('uses the provided reason in the emitted event', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const events = captureEvents(mgr);
    mgr.endCall(call.id, 'hung-up');
    assert.strictEqual(events.find(e => e.name === 'call:ended').payload.reason, 'hung-up');
  });

  it('defaults reason to "ended" when none is provided', () => {
    const call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const events = captureEvents(mgr);
    mgr.endCall(call.id);
    assert.strictEqual(events.find(e => e.name === 'call:ended').payload.reason, 'ended');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// addParticipant
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — addParticipant', () => {
  let mgr;
  let activeCall;

  beforeEach(() => {
    mgr = new CallManager(makeDeps());
    activeCall = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    mgr.acceptCall(activeCall.id, 'bob');
  });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('throws when callId is unknown', () => {
    assert.throws(() => mgr.addParticipant('nope', 'carol'), /not found/);
  });

  it('throws when the call is RINGING (not yet active)', () => {
    const ringingCall = mgr.createCall({ callerId: 'alice2', calleeIds: ['bob2'] });
    assert.throws(() => mgr.addParticipant(ringingCall.id, 'carol'), /Cannot add participant/);
  });

  it('throws when the call has ended', () => {
    mgr.endCall(activeCall.id);
    assert.throws(() => mgr.addParticipant(activeCall.id, 'carol'), /Cannot add participant/);
  });

  it('throws when the participant is already in the call', () => {
    assert.throws(() => mgr.addParticipant(activeCall.id, 'alice'), /already in call/);
  });

  it('throws when the call is at the 20-participant cap', () => {
    const big = mgr.createCall({ callerId: 'A', calleeIds: Array.from({ length: 19 }, (_, i) => `c${i}`) });
    mgr.acceptCall(big.id, 'c0');
    assert.strictEqual(big.participants.size, 20);
    assert.throws(() => mgr.addParticipant(big.id, 'extra'), /Maximum 20 participants reached/);
  });

  it('inserts an ACTIVE participant and emits call:participant-joined', () => {
    const events = captureEvents(mgr);
    mgr.addParticipant(activeCall.id, 'carol');
    assert.strictEqual(activeCall.participants.get('carol').status, 'active');
    const joined = events.find(e => e.name === 'call:participant-joined');
    assert.ok(joined);
    assert.strictEqual(joined.payload.participantId, 'carol');
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// removeParticipant
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — removeParticipant', () => {
  let mgr;
  let call;

  beforeEach(() => {
    mgr = new CallManager(makeDeps());
    call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob', 'carol'] });
    // acceptCall throws once the call leaves RINGING — by design only the first
    // callee can accept via the public API. Flip carol manually so the
    // removeParticipant tests have a multi-ACTIVE setup to drive against.
    mgr.acceptCall(call.id, 'bob');
    call.participants.get('carol').status = 'active';
  });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('throws when callId is unknown', () => {
    assert.throws(() => mgr.removeParticipant('nope', 'bob'), /not found/);
  });

  it('throws when the participant is not in the call', () => {
    assert.throws(() => mgr.removeParticipant(call.id, 'stranger'), /not found/);
  });

  it('flips participant to LEFT and emits call:participant-left', () => {
    const events = captureEvents(mgr);
    mgr.removeParticipant(call.id, 'bob');
    assert.strictEqual(call.participants.get('bob').status, 'left');
    const left = events.find(e => e.name === 'call:participant-left');
    assert.ok(left);
    assert.strictEqual(left.payload.participantId, 'bob');
  });

  it('auto-ends the call with reason=no-participants when the last ACTIVE participant leaves', () => {
    mgr.removeParticipant(call.id, 'bob');
    mgr.removeParticipant(call.id, 'carol');
    const events = captureEvents(mgr);
    mgr.removeParticipant(call.id, 'alice');
    const ended = events.find(e => e.name === 'call:ended');
    assert.ok(ended, 'expected auto-end on last-ACTIVE-leaving');
    assert.strictEqual(ended.payload.reason, 'no-participants');
    assert.strictEqual(call.status, 'ENDED');
  });

  it('does NOT cascade-end when the call is already ENDED', () => {
    mgr.endCall(call.id);
    const events = captureEvents(mgr);
    mgr.removeParticipant(call.id, 'bob');
    assert.strictEqual(events.find(e => e.name === 'call:ended'), undefined);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// muteParticipant / unmuteParticipant
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — mute / unmute', () => {
  let mgr;
  let call;
  let producer;

  beforeEach(() => {
    producer = makeProducer();
    mgr = new CallManager(makeDeps({ transportManager: makeTransportManager({ 'p-bob': producer }) }));
    call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    mgr.acceptCall(call.id, 'bob');
  });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('mute: throws when callId is unknown', () => {
    assert.throws(() => mgr.muteParticipant('nope', 'bob'), /not found/);
  });

  it('mute: throws when the participant is not in the call', () => {
    assert.throws(() => mgr.muteParticipant(call.id, 'stranger'), /not found/);
  });

  it('mute: with no producerId set, sets the flag but does NOT call transportManager', () => {
    const events = captureEvents(mgr);
    mgr.muteParticipant(call.id, 'bob');
    assert.strictEqual(call.participants.get('bob').muted, true);
    assert.strictEqual(producer._calls.pause, 0);
    assert.ok(events.find(e => e.name === 'call:muted'));
  });

  it('mute: with producerId set, calls transportManager.getProducer(pid).pause()', () => {
    call.participants.get('bob').producerId = 'p-bob';
    mgr.muteParticipant(call.id, 'bob');
    assert.strictEqual(producer._calls.pause, 1);
  });

  it('unmute: with producerId set and NOT on hold, calls producer.resume()', () => {
    call.participants.get('bob').producerId = 'p-bob';
    call.participants.get('bob').muted = true;
    mgr.unmuteParticipant(call.id, 'bob');
    assert.strictEqual(call.participants.get('bob').muted, false);
    assert.strictEqual(producer._calls.resume, 1);
  });

  it('unmute-while-on-hold gate: with onHold=true, producer.resume is NOT called', () => {
    call.participants.get('bob').producerId = 'p-bob';
    call.participants.get('bob').muted = true;
    call.participants.get('bob').onHold = true;
    mgr.unmuteParticipant(call.id, 'bob');
    assert.strictEqual(call.participants.get('bob').muted, false, 'flag still flips');
    assert.strictEqual(producer._calls.resume, 0, 'producer must stay paused while on hold');
  });

  it('emits call:unmuted with {callId, participantId}', () => {
    const events = captureEvents(mgr);
    mgr.unmuteParticipant(call.id, 'bob');
    const ev = events.find(e => e.name === 'call:unmuted');
    assert.ok(ev);
    assert.deepStrictEqual(ev.payload, { callId: call.id, participantId: 'bob' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// holdCall / unholdCall
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — hold / unhold', () => {
  let mgr;
  let call;
  let producer;

  beforeEach(() => {
    producer = makeProducer();
    mgr = new CallManager(makeDeps({ transportManager: makeTransportManager({ 'p-bob': producer }) }));
    call = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    mgr.acceptCall(call.id, 'bob');
  });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('hold: throws when callId is unknown', () => {
    assert.throws(() => mgr.holdCall('nope', 'bob'), /not found/);
  });

  it('hold: throws when the participant is not in the call', () => {
    assert.throws(() => mgr.holdCall(call.id, 'stranger'), /not found/);
  });

  it('hold: with producerId set, calls producer.pause() and emits call:hold', () => {
    call.participants.get('bob').producerId = 'p-bob';
    const events = captureEvents(mgr);
    mgr.holdCall(call.id, 'bob');
    assert.strictEqual(call.participants.get('bob').onHold, true);
    assert.strictEqual(producer._calls.pause, 1);
    assert.ok(events.find(e => e.name === 'call:hold'));
  });

  it('unhold: with producerId set and NOT muted, calls producer.resume()', () => {
    call.participants.get('bob').producerId = 'p-bob';
    call.participants.get('bob').onHold = true;
    mgr.unholdCall(call.id, 'bob');
    assert.strictEqual(call.participants.get('bob').onHold, false);
    assert.strictEqual(producer._calls.resume, 1);
  });

  it('unhold-while-muted gate: with muted=true, producer.resume is NOT called', () => {
    call.participants.get('bob').producerId = 'p-bob';
    call.participants.get('bob').onHold = true;
    call.participants.get('bob').muted = true;
    mgr.unholdCall(call.id, 'bob');
    assert.strictEqual(call.participants.get('bob').onHold, false, 'flag still flips');
    assert.strictEqual(producer._calls.resume, 0, 'producer must stay paused while muted');
  });

  it('emits call:unhold with {callId, participantId}', () => {
    const events = captureEvents(mgr);
    mgr.unholdCall(call.id, 'bob');
    const ev = events.find(e => e.name === 'call:unhold');
    assert.ok(ev);
    assert.deepStrictEqual(ev.payload, { callId: call.id, participantId: 'bob' });
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// Lookups — getCall / getActiveCalls / getCallsForParticipant
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — lookups', () => {
  let mgr;

  beforeEach(() => { mgr = new CallManager(makeDeps()); });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('getCall returns null (not undefined) on miss — load-bearing for the router 404 gate', () => {
    assert.strictEqual(mgr.getCall('nope'), null);
  });

  it('getActiveCalls filters by status === ACTIVE (excludes RINGING and ENDED)', () => {
    const ringing = mgr.createCall({ callerId: 'a', calleeIds: ['b'] });
    const active = mgr.createCall({ callerId: 'c', calleeIds: ['d'] });
    mgr.acceptCall(active.id, 'd');
    const ended = mgr.createCall({ callerId: 'e', calleeIds: ['f'] });
    mgr.endCall(ended.id);

    const list = mgr.getActiveCalls();
    assert.strictEqual(list.length, 1);
    assert.strictEqual(list[0].id, active.id);
    // Spot-check: ringing and ended are NOT in the list.
    assert.strictEqual(list.find(c => c.id === ringing.id), undefined);
    assert.strictEqual(list.find(c => c.id === ended.id), undefined);
  });

  it('getCallsForParticipant returns ALL calls (including ENDED) that ever had the participant', () => {
    const a = mgr.createCall({ callerId: 'alice', calleeIds: ['bob'] });
    const b = mgr.createCall({ callerId: 'alice', calleeIds: ['carol'] });
    mgr.endCall(b.id);
    const c = mgr.createCall({ callerId: 'dave', calleeIds: ['erin'] });

    const aliceCalls = mgr.getCallsForParticipant('alice');
    assert.strictEqual(aliceCalls.length, 2);
    assert.deepStrictEqual(aliceCalls.map(x => x.id).sort(), [a.id, b.id].sort());
    const daveCalls = mgr.getCallsForParticipant('dave');
    assert.strictEqual(daveCalls.length, 1);
    assert.strictEqual(daveCalls[0].id, c.id);
    assert.strictEqual(mgr.getCallsForParticipant('nobody').length, 0);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// getCallStats
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — getCallStats', () => {
  let mgr;

  beforeEach(() => { mgr = new CallManager(makeDeps()); });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('returns the {totalCalls, activeCalls, totalDuration} shape', () => {
    const stats = mgr.getCallStats();
    assert.deepStrictEqual(Object.keys(stats).sort(), ['activeCalls', 'totalCalls', 'totalDuration']);
    assert.strictEqual(stats.totalCalls, 0);
    assert.strictEqual(stats.activeCalls, 0);
    assert.strictEqual(stats.totalDuration, 0);
  });

  it('aggregates duration: live calls contribute (Date.now() - answeredAt); ended calls contribute (endedAt - answeredAt); unanswered contribute 0', () => {
    // Live call — answeredAt = 3s ago.
    const live = mgr.createCall({ callerId: 'a', calleeIds: ['b'] });
    mgr.acceptCall(live.id, 'b');
    live.answeredAt = new Date(Date.now() - 3000);

    // Ended call — exactly 4000ms.
    const ended = mgr.createCall({ callerId: 'c', calleeIds: ['d'] });
    mgr.acceptCall(ended.id, 'd');
    ended.answeredAt = new Date(Date.now() - 10000);
    mgr.endCall(ended.id);
    ended.endedAt = new Date(ended.answeredAt.getTime() + 4000);

    // Unanswered call (rejected before pickup) — contributes 0.
    const never = mgr.createCall({ callerId: 'e', calleeIds: ['f'] });
    mgr.endCall(never.id);

    const stats = mgr.getCallStats();
    assert.strictEqual(stats.totalCalls, 3);
    assert.strictEqual(stats.activeCalls, 1, 'only the still-live call counts as active');
    assert.ok(stats.totalDuration >= 6000 && stats.totalDuration < 20000,
      `expected ~7000ms total (3000 live + 4000 ended); got ${stats.totalDuration}`);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// _clearRingTimer
// ─────────────────────────────────────────────────────────────────────────────

describe('CallManager — _clearRingTimer', () => {
  let mgr;

  beforeEach(() => { mgr = new CallManager(makeDeps()); });
  afterEach(() => { clearAllRingTimers(mgr); });

  it('removes the entry from ringTimers when a timer exists', () => {
    const call = mgr.createCall({ callerId: 'a', calleeIds: ['b'] });
    assert.ok(mgr.ringTimers.get(call.id));
    mgr._clearRingTimer(call.id);
    assert.strictEqual(mgr.ringTimers.get(call.id), undefined);
  });

  it('is a no-op when no timer exists for the callId', () => {
    assert.doesNotThrow(() => mgr._clearRingTimer('nonexistent'));
  });
});
