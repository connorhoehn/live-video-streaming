/**
 * checkStreamQuota: which publisher identity a WHIP will take (predicted
 * before auth, by the handler's rules), and which live sessions it will
 * supersede and so must not count against it.
 *
 * Run: node --test test/middleware/quota-stream-reconnect.test.js
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { checkStreamQuota, whipPublisherId, sessionsSupersededBy } = require('../../src/middleware/quotaMiddleware');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/mw-reconnect';
const BROADCAST = { arn: ARN, recordingConfiguration: { recordingProfile: 'broadcast' } };
const HANGOUT = { arn: ARN, recordingConfiguration: { recordingProfile: 'hangout' } };

function jwt(payload) {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  return `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64(payload)}.c2ln`;
}

function req({ query = {}, bearer } = {}) {
  return {
    params: { arn: encodeURIComponent(ARN) },
    query,
    headers: bearer ? { authorization: `Bearer ${bearer}` } : {},
  };
}

function transports(entries) {
  const m = new Map();
  entries.forEach((e, i) => m.set(`t${i}`, {
    type: 'producer', roomId: ARN, transport: { closed: false }, releaseStreamQuota: () => null, ...e,
  }));
  return { transports: m };
}

describe('whipPublisherId', () => {
  it('stream key without an id: the fixed publisher id on a broadcast channel, none elsewhere', () => {
    assert.equal(whipPublisherId(req({ bearer: 'sk_x' }), BROADCAST), 'whip-publisher');
    assert.equal(whipPublisherId(req({ bearer: 'sk_x' }), HANGOUT), null);
    assert.equal(whipPublisherId(req({ bearer: 'sk_x' }), null), null);
  });

  it('a query id wins for stream-key callers (memberId first)', () => {
    assert.equal(whipPublisherId(req({ bearer: 'sk_x', query: { participantId: 'cam' } }), BROADCAST), 'cam');
    assert.equal(whipPublisherId(req({ bearer: 'sk_x', query: { memberId: 'm', participantId: 'p' } }), HANGOUT), 'm');
  });

  it('participant JWT: the query id, else the token participantId, else mid', () => {
    const t = jwt({ arn: ARN, participantId: 'seat-1', mid: 'mid-1' });
    assert.equal(whipPublisherId(req({ bearer: t }), HANGOUT), 'seat-1');
    assert.equal(whipPublisherId(req({ bearer: t, query: { participantId: 'seat-1:screen' } }), HANGOUT), 'seat-1:screen');
    assert.equal(whipPublisherId(req({ bearer: jwt({ arn: ARN, mid: 'mid-1' }) }), HANGOUT), 'mid-1');
    assert.equal(whipPublisherId(req({ bearer: jwt({ arn: ARN }) }), BROADCAST), null);
  });

  it('an admin JWT (arn *) publishes like a stream key', () => {
    assert.equal(whipPublisherId(req({ bearer: jwt({ arn: '*', participantId: 'x' }) }), BROADCAST), 'whip-publisher');
  });
});

describe('sessionsSupersededBy', () => {
  it('counts live, charged WHIP sessions of the same participant on the same channel', () => {
    const tm = transports([
      { participantId: 'whip-publisher' },
      { participantId: 'whip-publisher', releaseStreamQuota: undefined }, // not created by WHIP POST
      { participantId: 'whip-publisher', transport: { closed: true } },
      { participantId: 'whip-publisher', roomId: 'arn:other' },
      { participantId: 'whip-publisher', type: 'consumer' },
      { participantId: 'guest' },
    ]);
    assert.equal(sessionsSupersededBy(tm, ARN, 'whip-publisher'), 1);
    assert.equal(sessionsSupersededBy(tm, ARN, 'nobody'), 0);
    assert.equal(sessionsSupersededBy(tm, ARN, null), 0);
  });

  it('leaves out sessions charged as a publisher slot (the held-slot check admits those)', () => {
    const tm = transports([
      { participantId: 'whip-publisher', streamQuotaSlot: `${ARN}|whip-publisher` },
    ]);
    assert.equal(sessionsSupersededBy(tm, ARN, 'whip-publisher'), 0);
  });
});

describe('checkStreamQuota passes the reconnect context to the enforcer', () => {
  async function run({ channel, tm, request }) {
    const calls = [];
    const deps = {
      channelStore: { get: async () => channel },
      transportManager: tm,
      quotaEnforcer: {
        async checkConcurrentStreams(account, opts) {
          calls.push([account, opts]);
          const supersedes = (opts && opts.supersedes) || 0;
          return { allowed: 1 - supersedes < 1, current: 1, limit: 1 };
        },
      },
    };
    const res = { statusCode: null, status(c) { this.statusCode = c; return this; }, set() { return this; }, type() { return this; }, send(b) { this.body = b; } };
    let nexted = false;
    await checkStreamQuota(deps)(request, res, () => { nexted = true; });
    return { calls, nexted, status: res.statusCode };
  }

  it('a reconnecting broadcast encoder at the limit is admitted', async () => {
    const r = await run({ channel: BROADCAST, tm: transports([{ participantId: 'whip-publisher' }]), request: req({ bearer: 'sk_x' }) });
    assert.deepEqual(r.calls, [['default', { slot: `${ARN}|whip-publisher`, supersedes: 1 }]]);
    assert.equal(r.nexted, true);
  });

  it('a participant JWT reconnecting under its own seat is admitted', async () => {
    const r = await run({
      channel: HANGOUT,
      tm: transports([{ participantId: 'seat-1' }]),
      request: req({ bearer: jwt({ arn: ARN, participantId: 'seat-1' }) }),
    });
    assert.equal(r.calls[0][1].supersedes, 1);
    assert.equal(r.nexted, true);
  });

  it('a new publisher at the limit gets 429', async () => {
    const r = await run({ channel: HANGOUT, tm: transports([{ participantId: 'whip-1' }]), request: req({ bearer: 'sk_x' }) });
    assert.deepEqual(r.calls, [['default', { slot: null, supersedes: 0 }]]);
    assert.equal(r.status, 429);
    assert.equal(r.nexted, false);
  });

  it('fails open when the enforcer throws', async () => {
    const deps = {
      channelStore: { get: async () => BROADCAST },
      quotaEnforcer: { async checkConcurrentStreams() { throw new Error('boom'); } },
    };
    let nexted = false;
    await checkStreamQuota(deps)(req({ bearer: 'sk_x' }), {}, () => { nexted = true; });
    assert.equal(nexted, true);
  });
});
