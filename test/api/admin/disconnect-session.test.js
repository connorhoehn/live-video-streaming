/**
 * Unit tests for src/api/admin/disconnect-session.js — per-transport revocation
 * (hub#1249 server-side companion to the lvs-client getAuthToken hook
 * shipped at aff0fc3).
 *
 * Validates:
 *   1. Auth: missing ADMIN_TOKEN env → 500; bad bearer → 401.
 *   2. Lookup: unknown transportId → 404 with X-SFU-Node hint.
 *   3. Happy path: closes transport, emits participant.disconnected, 200 ok body.
 *   4. closeTransport returns false → 500.
 *   5. Defensive: missing streamEventsHub doesn't halt the close.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('assert');
const { disconnectSession } = require('../../../src/api/admin/disconnect-session');

function makeReq(params, body, headers = {}) {
  return { params, body: body || {}, headers, get(name) { return headers[name.toLowerCase()] || headers[name]; } };
}

function makeRes() {
  let statusCode = 200, body = null, contentType = null;
  return {
    status(c) { statusCode = c; return this; },
    json(d) { body = d; return this; },
    type(m) { contentType = m; return this; },
    send(d) { body = d; return this; },
    get _status() { return statusCode; },
    get _body() { return body; },
    get _contentType() { return contentType; },
  };
}

function makeDeps({ closeTransportImpl, transports, hubEmits } = {}) {
  const emits = hubEmits || [];
  return {
    transportManager: {
      transports: new Map(Object.entries(transports || {})),
      closeTransport: closeTransportImpl || (async () => true),
    },
    streamEventsHub: emits ? {
      emit: (arn, eventType, payload) => { emits.push({ arn, eventType, payload }); },
      _emits: emits,
    } : null,
  };
}

const ARN = 'arn:test:1249:disco';

describe('admin disconnect-session', () => {
  let originalAdminToken;
  beforeEach(() => { originalAdminToken = process.env.ADMIN_TOKEN; });
  afterEach(() => {
    if (originalAdminToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = originalAdminToken;
  });

  it('500 when both OPS_TOKEN and ADMIN_TOKEN are unset (misconfigured)', async () => {
    delete process.env.ADMIN_TOKEN;
    delete process.env.OPS_TOKEN;
    const req = makeReq({ arn: ARN, transportId: 't1' }, {});
    const res = makeRes();
    await disconnectSession(makeDeps())(req, res);
    assert.strictEqual(res._status, 500);
    assert.match(res._body.error, /OPS_TOKEN|misconfigured/);
  });

  it('401 on bad bearer', async () => {
    process.env.ADMIN_TOKEN = 'secret';
    const req = makeReq({ arn: ARN, transportId: 't1' }, {}, { authorization: 'Bearer wrong' });
    const res = makeRes();
    await disconnectSession(makeDeps())(req, res);
    assert.strictEqual(res._status, 401);
    assert.strictEqual(res._contentType, 'text/plain');
  });

  it('404 with X-SFU-Node hint when transport not on this pod', async () => {
    process.env.ADMIN_TOKEN = 'secret';
    const req = makeReq({ arn: ARN, transportId: 'no-such' }, {}, { authorization: 'Bearer secret' });
    const res = makeRes();
    await disconnectSession(makeDeps({ transports: {} }))(req, res);
    assert.strictEqual(res._status, 404);
    assert.strictEqual(res._body.transportId, 'no-such');
    assert.match(res._body.hint, /X-SFU-Node/);
  });

  it('closes the transport + emits participant.disconnected (happy path)', async () => {
    process.env.ADMIN_TOKEN = 'secret';
    let closed = null;
    const emits = [];
    const deps = makeDeps({
      closeTransportImpl: async (tid) => { closed = tid; return true; },
      transports: { t1: { id: 't1', participantId: 'alice', type: 'producer' } },
      hubEmits: emits,
    });
    const req = makeReq({ arn: ARN, transportId: 't1' }, { reason: 'token revoked' },
      { authorization: 'Bearer secret' });
    const res = makeRes();
    await disconnectSession(deps)(req, res);

    assert.strictEqual(closed, 't1', 'closeTransport invoked with the right id');
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.ok, true);
    assert.strictEqual(res._body.participantId, 'alice');
    assert.strictEqual(res._body.reason, 'token revoked');
    assert.strictEqual(emits.length, 1);
    assert.strictEqual(emits[0].eventType, 'participant.disconnected');
    assert.strictEqual(emits[0].payload.participantId, 'alice');
    assert.strictEqual(emits[0].payload.transportId, 't1');
    assert.strictEqual(emits[0].payload.reason, 'token revoked');
  });

  it('closeTransport returning false → 200 with closedLocally:false (denylist still propagates)', async () => {
    // Behavior changed in the hub#1249 third-quarter ship: even when the
    // local close fails, the request is still useful — the participantId
    // gets written to the denylist, which other pods' DenyListWatchers
    // pick up to close THEIR own copies. Returning 200 with explicit
    // closedLocally:false reflects that the cluster-wide revocation
    // succeeded even if THIS pod's local close didn't.
    process.env.ADMIN_TOKEN = 'secret';
    const deps = makeDeps({
      closeTransportImpl: async () => false,
      transports: { t1: { id: 't1', participantId: 'alice' } },
    });
    const req = makeReq({ arn: ARN, transportId: 't1' }, {}, { authorization: 'Bearer secret' });
    const res = makeRes();
    await disconnectSession(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.closedLocally, false);
    assert.strictEqual(res._body.ok, true);
  });

  it('hub#1249 — denylist write happens when denyList dep is wired', async () => {
    process.env.ADMIN_TOKEN = 'secret';
    const denyAdds = [];
    const deps = {
      transportManager: makeDeps({
        transports: { t1: { id: 't1', participantId: 'alice' } },
      }).transportManager,
      streamEventsHub: { emit: () => {} },
      denyList: {
        connected: true,
        add: async (arn, pid, opts) => { denyAdds.push({ arn, pid, opts }); return true; },
      },
    };
    const req = makeReq({ arn: ARN, transportId: 't1' }, { reason: 'kicked' },
      { authorization: 'Bearer secret' });
    const res = makeRes();
    await disconnectSession(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.denylisted, true);
    assert.strictEqual(denyAdds.length, 1);
    assert.strictEqual(denyAdds[0].arn, ARN);
    assert.strictEqual(denyAdds[0].pid, 'alice');
    assert.strictEqual(denyAdds[0].opts.reason, 'kicked');
  });

  it('hub#1249 — body.participantId fallback when transport not on this pod', async () => {
    // The admin POSTs with participantId in the body so the denylist
    // still records the revocation even if this pod doesn't own the
    // transport. Other pods' DenyListWatchers handle the actual close.
    process.env.ADMIN_TOKEN = 'secret';
    const denyAdds = [];
    const deps = {
      transportManager: {
        transports: new Map(),
        closeTransport: async () => false,
      },
      streamEventsHub: { emit: () => {} },
      denyList: {
        connected: true,
        add: async (arn, pid) => { denyAdds.push({ arn, pid }); return true; },
      },
    };
    const req = makeReq(
      { arn: ARN, transportId: 'unknown-t' },
      { participantId: 'alice-on-other-pod' },
      { authorization: 'Bearer secret' },
    );
    const res = makeRes();
    await disconnectSession(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.closedLocally, false);
    assert.strictEqual(res._body.denylisted, true);
    assert.strictEqual(denyAdds[0].pid, 'alice-on-other-pod');
  });

  it('missing streamEventsHub: close still succeeds, no emit attempted', async () => {
    process.env.ADMIN_TOKEN = 'secret';
    const deps = {
      transportManager: makeDeps({
        transports: { t1: { id: 't1', participantId: 'alice' } },
      }).transportManager,
      // streamEventsHub omitted
    };
    const req = makeReq({ arn: ARN, transportId: 't1' }, {}, { authorization: 'Bearer secret' });
    const res = makeRes();
    await disconnectSession(deps)(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.ok, true);
  });
});
