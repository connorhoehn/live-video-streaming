'use strict';
/**
 * A WHIP or WHEP that does not answer 201 must not leave its transport
 * behind for the reaper (90-120 s): enough of them fill the per-pod
 * transport cap and block the publisher's own WHIP. WHEP must not create a
 * transport at all when the channel has no producer yet. Every request
 * records exactly one sfu_whip/whep_duration_seconds outcome.
 *
 * Run: node --test test/api/channels/whip-whep-transport-release.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { makeWhipRig, OFFER } = require('./whipRig');

process.env.ADMIN_TOKEN = 'transport-release-admin';
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;
process.env.RATE_LIMIT_PROFILE = 'internal-test';

const apiRouter = require('../../../src/handlers/api/index');
const metrics = require('../../../src/observability/metrics');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/transport-release';
const STREAM_KEY = 'sk_transport_release';
const enc = encodeURIComponent;

let calls = [];
const quotaEnforcer = {
  async checkConcurrentStreams() { return { allowed: true }; },
  async incrementStreams(account) { calls.push(['inc', account]); },
  async decrementStreams(account) { calls.push(['dec', account]); },
};

const rig = makeWhipRig(ARN);
const originalCreateProducer = rig.transportManager.createProducer;
const originalCreateTransport = rig.transportManager.createProducerTransport;
let consumerTransportsCreated = 0;
let consumerTransportsClosed = 0;
rig.transportManager.createConsumerTransport = async ({ roomId, participantId }) => {
  consumerTransportsCreated += 1;
  const id = `consumer-${consumerTransportsCreated}`;
  const transport = {
    id, closed: false, dtlsState: 'new',
    observer: new (require('node:events').EventEmitter)(),
    close() { if (!this.closed) { this.closed = true; consumerTransportsClosed += 1; this.observer.emit('close'); } },
  };
  rig.transportManager.transports.set(id, { transport, type: 'consumer', roomId, participantId });
  transport.observer.once('close', () => rig.transportManager.transports.delete(id));
  return {
    id, transport,
    iceParameters: { usernameFragment: 'f', password: 'p' },
    iceCandidates: [],
    dtlsParameters: { role: 'auto', fingerprints: [{ algorithm: 'sha-256', value: 'AA' }] },
  };
};
rig.transportManager.canConsume = () => true;

let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => (arn === ARN ? { arn: ARN, accountId: 'tenant-r' } : null),
      resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : null),
    },
    roomManager: rig.roomManager,
    transportManager: rig.transportManager,
    router: { rtpCapabilities: { codecs: [], headerExtensions: [] } },
    quotaEnforcer,
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));
beforeEach(() => {
  calls = [];
  rig.reset();
  rig.transportManager.createProducer = originalCreateProducer;
  rig.transportManager.createProducerTransport = originalCreateTransport;
  consumerTransportsCreated = 0;
  consumerTransportsClosed = 0;
});

async function counts(name) {
  const m = (await metrics.register.getMetricsAsJSON()).find((x) => x.name === name);
  const out = {};
  for (const v of (m && m.values) || []) {
    if (v.metricName !== `${name}_count`) continue;
    out[v.labels.outcome] = (out[v.labels.outcome] || 0) + v.value;
  }
  return out;
}

function delta(before, afterCounts) {
  const out = {};
  for (const k of new Set([...Object.keys(before), ...Object.keys(afterCounts)])) {
    const d = (afterCounts[k] || 0) - (before[k] || 0);
    if (d) out[k] = d;
  }
  return out;
}

function publish() {
  return fetch(`${base}/api/channels/${enc(ARN)}/whip?participantId=host`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', authorization: `Bearer ${STREAM_KEY}` },
    body: OFFER,
  });
}

function subscribe() {
  return fetch(`${base}/api/channels/${enc(ARN)}/whep`, {
    method: 'POST',
    headers: { 'content-type': 'application/sdp', authorization: `Bearer ${STREAM_KEY}` },
    body: OFFER.replace(/a=sendonly/g, 'a=recvonly'),
  });
}

function producerTransports() {
  return [...rig.transportManager.transports.values()].filter((e) => e.type === 'producer');
}

describe('WHIP error exits release the transport', () => {
  it('406 for an unsupported offer closes the transport, returns the quota once and leaves the room', async () => {
    const m0 = await counts('sfu_whip_duration_seconds');
    rig.transportManager.createProducer = async () => {
      const e = new Error('unsupported codec'); e.name = 'UnsupportedError'; throw e;
    };
    const res = await publish();
    assert.equal(res.status, 406);
    assert.equal(producerTransports().length, 0, 'transport closed');
    assert.deepEqual(calls, [['inc', 'tenant-r'], ['dec', 'tenant-r']]);
    const room = rig.roomManager.getRoom(ARN);
    assert.ok(!room || !room.participants.has('host'), 'participant left the room');
    assert.deepEqual(delta(m0, await counts('sfu_whip_duration_seconds')), { client_error: 1 });
  });

  it('500 after the transport exists closes it and returns the quota once', async () => {
    const m0 = await counts('sfu_whip_duration_seconds');
    let n = 0;
    rig.transportManager.createProducer = async function (...args) {
      n += 1;
      if (n === 2) throw new Error('worker died');
      return originalCreateProducer.apply(this, args);
    };
    rig.deferClose = true; // close observer fires after the handler returns
    const res = await publish();
    assert.equal(res.status, 500);
    rig.flushDeferredCloses();
    assert.equal(producerTransports().length, 0, 'transport closed');
    assert.deepEqual(calls, [['inc', 'tenant-r'], ['dec', 'tenant-r']]);
    assert.deepEqual(delta(m0, await counts('sfu_whip_duration_seconds')), { server_error: 1 });
  });

  it('a pod at its transport cap answers 503 + Retry-After, not 500', async () => {
    const m0 = await counts('sfu_whip_duration_seconds');
    rig.transportManager.createProducerTransport = async () => {
      const e = new Error('pod at capacity'); e.code = 'POD_AT_CAPACITY'; throw e;
    };
    const res = await publish();
    assert.equal(res.status, 503);
    assert.ok(Number(res.headers.get('retry-after')) > 0);
    assert.deepEqual(delta(m0, await counts('sfu_whip_duration_seconds')), { rejected_capacity: 1 });
  });

  it('a successful publish keeps its transport and records one success', async () => {
    const m0 = await counts('sfu_whip_duration_seconds');
    const res = await publish();
    assert.equal(res.status, 201);
    assert.equal(producerTransports().length, 1);
    assert.deepEqual(delta(m0, await counts('sfu_whip_duration_seconds')), { success: 1 });
  });

  it('an early client error records one client_error, not a second fail', async () => {
    const m0 = await counts('sfu_whip_duration_seconds');
    const res = await fetch(`${base}/api/channels/${enc(ARN)}/whip?participantId=host`, {
      method: 'POST',
      headers: { 'content-type': 'application/sdp', authorization: `Bearer ${STREAM_KEY}` },
      body: 'not an offer',
    });
    assert.equal(res.status, 415);
    assert.deepEqual(delta(m0, await counts('sfu_whip_duration_seconds')), { client_error: 1 });
  });
});

describe('WHEP error exits release the transport', () => {
  it('no producer yet: 409 without creating a transport', async () => {
    const m0 = await counts('sfu_whep_duration_seconds');
    const res = await subscribe();
    assert.equal(res.status, 409);
    assert.equal(consumerTransportsCreated, 0);
    assert.deepEqual(delta(m0, await counts('sfu_whep_duration_seconds')), { client_error: 1 });
  });

  it('producer present but not consumable: 409 and the transport is closed', async () => {
    assert.equal((await publish()).status, 201);
    rig.transportManager.canConsume = () => false;
    try {
      const res = await subscribe();
      assert.equal(res.status, 409);
      assert.equal(consumerTransportsCreated, 1);
      assert.equal(consumerTransportsClosed, 1);
    } finally {
      rig.transportManager.canConsume = () => true;
    }
  });

  it('500 after the transport exists closes it and records one server_error', async () => {
    assert.equal((await publish()).status, 201);
    const m0 = await counts('sfu_whep_duration_seconds');
    rig.transportManager.createConsumer = async () => { throw new Error('consume blew up'); };
    try {
      const res = await subscribe();
      assert.equal(res.status, 500);
      assert.equal(consumerTransportsClosed, 1);
      assert.deepEqual(delta(m0, await counts('sfu_whep_duration_seconds')), { server_error: 1 });
    } finally {
      delete rig.transportManager.createConsumer;
    }
  });
});
