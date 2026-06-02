/**
 * Unit tests for src/api/channels/producerState.js — the producer-state
 * primitive (extensible mute / future hand-raise / spotlight / qualityHint).
 *
 * Validates:
 *   1. Auth: missing token claim → 401; non-owner caller → 403; admin bypasses owner.
 *   2. Lookup: unknown producerId → 404 with X-SFU-Node hint.
 *   3. Validation: unknown patch field → 400; wrong type → 400.
 *   4. Idempotency: patching same value doesn't re-emit stage-WS frame.
 *   5. Side effects: muted=true calls producer.pause; muted=false → resume.
 *   6. Stage-WS emit shape on state change.
 */

const { describe, it } = require('node:test');
const assert = require('assert');
const {
  patchProducerState,
  defaultState,
  _internals,
} = require('../../../src/api/channels/producerState');

function makeReq({ arn = 'arn:test:1', producerId = 'p-1', body = {}, token = null, authMode = 'jwt' } = {}) {
  return {
    params: { arn: encodeURIComponent(arn), producerId },
    body,
    headers: {},
    token,
    authMode,
  };
}
function makeRes() {
  let statusCode = 200, body = null;
  const headers = {};
  return {
    setHeader(k, v) { headers[k] = v; },
    status(c) { statusCode = c; return this; },
    json(d) { body = d; return this; },
    get _status() { return statusCode; },
    get _body() { return body; },
    get _headers() { return headers; },
  };
}

function makeProducer({ paused = false } = {}) {
  const calls = [];
  return {
    id: 'p-1',
    paused,
    appData: { participantId: 'alice', kind: 'audio', state: defaultState() },
    async pause() { calls.push('pause'); this.paused = true; },
    async resume() { calls.push('resume'); this.paused = false; },
    _calls: calls,
  };
}

function makeDeps({ producer, owner = 'alice', emits = [], includeRoom = true } = {}) {
  return {
    nodeId: 'sfu-1',
    roomManager: {
      getRoom: () => includeRoom ? {
        participants: new Map([[owner, { producers: new Map([[producer.id, { kind: 'audio' }]]) }]]),
      } : null,
    },
    transportManager: {
      getProducer: (pid) => pid === producer.id ? producer : null,
    },
    streamEventsHub: {
      emit: (arn, type, payload) => emits.push({ arn, type, payload }),
    },
  };
}

describe('producerState — PATCH /:arn/producers/:pid/state', () => {
  it('401 when no token claim (and not admin)', async () => {
    const producer = makeProducer();
    const handler = patchProducerState(makeDeps({ producer }));
    const req = makeReq({ token: null });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 401);
  });

  it('404 with X-SFU-Node hint when producer not on this pod', async () => {
    const producer = makeProducer();
    const handler = patchProducerState(makeDeps({ producer, includeRoom: false }));
    const req = makeReq({ token: { mid: 'alice' } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 404);
    assert.strictEqual(res._headers['X-SFU-Node'], 'sfu-1');
  });

  it('403 when caller does not own the producer (and not admin)', async () => {
    const producer = makeProducer();
    const handler = patchProducerState(makeDeps({ producer, owner: 'alice' }));
    const req = makeReq({ body: { muted: true }, token: { mid: 'bob' } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 403);
  });

  it('admin token bypasses owner check', async () => {
    const producer = makeProducer();
    const emits = [];
    const handler = patchProducerState(makeDeps({ producer, owner: 'alice', emits }));
    const req = makeReq({ body: { muted: true }, token: { arn: '*' }, authMode: 'admin' });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.changed, true);
    assert.strictEqual(producer._calls[0], 'pause');
    assert.strictEqual(emits.length, 1);
  });

  it('400 on unknown patch field', async () => {
    const producer = makeProducer();
    const handler = patchProducerState(makeDeps({ producer }));
    const req = makeReq({ body: { hasGorillaArms: true }, token: { mid: 'alice' } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 400);
    assert.match(res._body.error, /unknown state field/);
  });

  it('400 on wrong-type value', async () => {
    const producer = makeProducer();
    const handler = patchProducerState(makeDeps({ producer }));
    const req = makeReq({ body: { muted: 'yes' }, token: { mid: 'alice' } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 400);
    assert.match(res._body.error, /boolean/);
  });

  it('muted=true calls producer.pause + emits state-changed', async () => {
    const producer = makeProducer();
    const emits = [];
    const handler = patchProducerState(makeDeps({ producer, emits }));
    const req = makeReq({ body: { muted: true }, token: { mid: 'alice' } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 200);
    assert.deepStrictEqual(producer._calls, ['pause']);
    assert.strictEqual(producer.appData.state.muted, true);
    assert.strictEqual(emits.length, 1);
    assert.strictEqual(emits[0].type, 'producer.state-changed');
    assert.strictEqual(emits[0].payload.producerId, 'p-1');
    assert.deepStrictEqual(emits[0].payload.state, { muted: true });
  });

  it('idempotent: re-patching same value does not re-emit', async () => {
    const producer = makeProducer({ paused: true });
    producer.appData.state.muted = true;
    const emits = [];
    const handler = patchProducerState(makeDeps({ producer, emits }));
    const req = makeReq({ body: { muted: true }, token: { mid: 'alice' } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(res._body.changed, false);
    assert.strictEqual(emits.length, 0);
    assert.strictEqual(producer._calls.length, 0, 'no redundant pause');
  });

  it('muted=false on a paused producer calls resume', async () => {
    const producer = makeProducer({ paused: true });
    producer.appData.state.muted = true;
    const emits = [];
    const handler = patchProducerState(makeDeps({ producer, emits }));
    const req = makeReq({ body: { muted: false }, token: { mid: 'alice' } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 200);
    assert.deepStrictEqual(producer._calls, ['resume']);
    assert.strictEqual(producer.appData.state.muted, false);
    assert.strictEqual(emits.length, 1);
  });

  it('legacy participantId token claim works as owner identity', async () => {
    const producer = makeProducer();
    const emits = [];
    const handler = patchProducerState(makeDeps({ producer, emits }));
    const req = makeReq({ body: { muted: true }, token: { participantId: 'alice' } });
    const res = makeRes();
    await handler(req, res);
    assert.strictEqual(res._status, 200);
    assert.strictEqual(emits.length, 1);
  });

  it('whitelist: PATCH_FIELDS.muted validator rejects non-boolean', () => {
    const v = _internals.PATCH_FIELDS.muted.validate(0);
    assert.strictEqual(v.ok, false);
  });

  it('diffKeys returns changed keys only', () => {
    const changed = _internals.diffKeys({ muted: true }, { muted: true });
    assert.deepStrictEqual(changed, []);
    const changed2 = _internals.diffKeys({ muted: false }, { muted: true });
    assert.deepStrictEqual(changed2, ['muted']);
  });
});
