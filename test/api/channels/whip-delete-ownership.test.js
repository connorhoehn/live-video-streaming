'use strict';
/**
 * DELETE /api/channels/:arn/whip/:transportId tears down one publisher
 * transport, and only its own publisher (or the channel owner) may do it.
 *
 * Before: any publisher credential for the channel could drop any other
 * publisher (a guest could end the host's broadcast), the transport type was
 * not checked, and the handler closed every producer of the transport's
 * participant and removed the participant from the room. A DELETE for a
 * stale transport that overlapped a republish therefore killed the new one.
 *
 * Run: node --test test/api/channels/whip-delete-ownership.test.js
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');

const ADMIN = 'whip-delete-admin';
process.env.ADMIN_TOKEN = ADMIN;
delete process.env.OPS_TOKEN;
delete process.env.JWT_SECRET;

const { sign } = require('../../../src/auth/participantTokens');
const { deriveMemberId } = require('../../../src/auth/memberId');
const apiRouter = require('../../../src/handlers/api/index');

const ARN = 'arn:aws:ivs:us-east-1:000000000000:channel/whip-del';
const STREAM_KEY = 'sk_whip_delete_owner';
const enc = encodeURIComponent;

const transports = new Map();
const rooms = new Map();
let left = [];

function producer(id) {
  return { id, closed: false, close() { this.closed = true; } };
}

function addTransport(id, participantId, producerIds, type = 'producer') {
  const prods = new Map(producerIds.map((pid) => [pid, producer(pid)]));
  const entry = {
    roomId: ARN,
    type,
    participantId,
    transport: { id, closed: false, close() { this.closed = true; }, appData: { producers: prods } },
  };
  transports.set(id, entry);
  return entry;
}

// Mirrors RoomManager: a participant holds the producer ids it publishes.
function addParticipant(participantId, producerIds) {
  if (!rooms.has(ARN)) rooms.set(ARN, { participants: new Map() });
  rooms.get(ARN).participants.set(participantId, { producers: new Map(producerIds.map((p) => [p, {}])) });
}

function getProducer(id) {
  for (const e of transports.values()) {
    const p = e.transport.appData.producers.get(id);
    if (p) return p;
  }
  return null;
}

let server;
let base;

before(async () => {
  const app = express();
  app.use('/api', apiRouter({
    channelStore: {
      get: async (arn) => ({ arn, type: 'STANDARD' }),
      resolveByKey: async (key) => (key === STREAM_KEY ? { arn: ARN } : null),
    },
    roomManager: {
      getRoom: (arn) => rooms.get(arn) || null,
      removeProducer: (arn, pid, prodId) => {
        const part = rooms.get(arn) && rooms.get(arn).participants.get(pid);
        if (part) part.producers.delete(prodId);
      },
      leaveRoom: async (pid) => {
        left.push(pid);
        for (const room of rooms.values()) room.participants.delete(pid);
        return { participantId: pid };
      },
    },
    transportManager: { transports, getProducer, getTransport: (id) => transports.get(id) },
    metricsManager: {},
  }));
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise((r) => server.close(r)));

beforeEach(() => {
  transports.clear();
  rooms.clear();
  left = [];
});

async function del(transportId, token) {
  const res = await fetch(`${base}/api/channels/${enc(ARN)}/whip/${transportId}`, {
    method: 'DELETE', headers: { authorization: `Bearer ${token}` },
  });
  return res.status;
}

const pubToken = (participantId) => sign({ arn: ARN, role: 'publisher', participantId });

describe('who may tear down a publisher transport', () => {
  it("a guest publisher cannot tear down the host's transport", async () => {
    const host = addTransport('t-host', 'host', ['h-v', 'h-a']);
    addParticipant('host', ['h-v', 'h-a']);
    assert.equal(await del('t-host', pubToken('guest')), 403);
    assert.equal(host.transport.closed, false);
    assert.equal(host.transport.appData.producers.get('h-v').closed, false);
    assert.deepEqual(left, []);
    assert.ok(transports.has('t-host'));
  });

  it('a publisher can tear down its own transport', async () => {
    const own = addTransport('t-guest', 'guest', ['g-v']);
    addParticipant('guest', ['g-v']);
    assert.equal(await del('t-guest', pubToken('guest')), 200);
    assert.equal(own.transport.closed, true);
    assert.equal(own.transport.appData.producers.get('g-v').closed, true);
    assert.deepEqual(left, ['guest']);
    assert.ok(!transports.has('t-guest'));
  });

  it('a publisher can tear down its own screen-share transport', async () => {
    const screen = addTransport('t-screen', 'host:screen', ['s-v']);
    addParticipant('host:screen', ['s-v']);
    assert.equal(await del('t-screen', pubToken('host')), 200);
    assert.equal(screen.transport.closed, true);
  });

  it('a token minted with a userId matches its memberId', async () => {
    const mid = deriveMemberId(ARN, 'user-1');
    const t = addTransport('t-mid', mid, ['m-v']);
    addParticipant(mid, ['m-v']);
    assert.equal(await del('t-mid', pubToken('someone-else')), 403);
    assert.equal(await del('t-mid', sign({ arn: ARN, role: 'publisher', userId: 'user-1' })), 200);
    assert.equal(t.transport.closed, true);
  });

  it("the stream key and the admin token can tear down anyone's transport", async () => {
    const a = addTransport('t-a', 'host', ['a-v']);
    addParticipant('host', ['a-v']);
    assert.equal(await del('t-a', STREAM_KEY), 200);
    assert.equal(a.transport.closed, true);

    const b = addTransport('t-b', 'guest', ['b-v']);
    addParticipant('guest', ['b-v']);
    assert.equal(await del('t-b', ADMIN), 200);
    assert.equal(b.transport.closed, true);
  });

  it('a viewer transport is not a WHIP resource', async () => {
    const viewer = addTransport('t-view', 'host', [], 'consumer');
    assert.equal(await del('t-view', STREAM_KEY), 404);
    assert.equal(viewer.transport.closed, false);
    assert.ok(transports.has('t-view'));
  });
});

describe('teardown is scoped to the transport in the URL', () => {
  it("a DELETE for a stale transport leaves the participant's republished session alone", async () => {
    // The publisher reconnected: t-old (producer o-v) is stale, t-new (n-v)
    // is the live session. The room still lists both producers.
    const oldT = addTransport('t-old', 'host', ['o-v']);
    const newT = addTransport('t-new', 'host', ['n-v']);
    addParticipant('host', ['o-v', 'n-v']);

    assert.equal(await del('t-old', pubToken('host')), 200);

    assert.equal(oldT.transport.closed, true);
    assert.equal(oldT.transport.appData.producers.get('o-v').closed, true);
    assert.equal(newT.transport.closed, false, 'new transport untouched');
    assert.equal(newT.transport.appData.producers.get('n-v').closed, false, 'new producer untouched');
    assert.deepEqual(left, [], 'participant stays in the room');
    const part = rooms.get(ARN).participants.get('host');
    assert.deepEqual([...part.producers.keys()], ['n-v']);
  });

  it('the participant leaves the room once its last transport is gone', async () => {
    addTransport('t-cam', 'host', ['c-v', 'c-a']);
    addParticipant('host', ['c-v', 'c-a']);
    assert.equal(await del('t-cam', pubToken('host')), 200);
    assert.deepEqual(left, ['host']);
  });
});
