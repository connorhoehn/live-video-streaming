'use strict';
/**
 * The socket.io server now carries only the operator dashboard's cluster
 * event stream, and only for a caller holding ADMIN_TOKEN.
 *
 * Before: any origin, no auth — `dashboard:subscribe` replayed every room's
 * producer ids, and the room/webrtc/call signalling events let a stranger
 * consume any producer. These tests open real socket.io connections.
 *
 * Run: node --test test/websocket/dashboard-auth.test.js
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { io: ioClient } = require('socket.io-client');

const WebSocketHandler = require('../../src/websocket/index');

const ADMIN = 'test-admin-token-dashboard';
const REPLAY = [{ type: 'producer.added', nodeId: 'n1', timestamp: 1, data: { roomId: 'arn:x', producerId: 'p-secret' } }];

let server;
let handler;
let url;

function connect(opts) {
  return ioClient(url, { transports: ['websocket'], reconnection: false, forceNew: true, timeout: 2000, ...opts });
}

// Resolves with 'connected' or the connect_error message.
function outcome(socket) {
  return new Promise((resolve) => {
    socket.on('connect', () => resolve('connected'));
    socket.on('connect_error', (err) => resolve(`error:${err.message}`));
  });
}

describe('dashboard socket requires the admin token', () => {
  before(async () => {
    process.env.ADMIN_TOKEN = ADMIN;
    server = http.createServer();
    handler = new WebSocketHandler(server, {
      clusterEventStream: { getRecentEvents: () => REPLAY.slice() },
    });
    handler.initialize();
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    handler.io.close();
    await new Promise((r) => server.close(r));
  });

  it('refuses a connection with no token, so dashboard:subscribe never runs', async () => {
    const s = connect();
    let replayed = false;
    s.on('cluster:replay', () => { replayed = true; });
    const result = await outcome(s);
    s.emit('dashboard:subscribe', {});
    await new Promise((r) => setTimeout(r, 100));
    s.close();
    assert.match(result, /^error:/);
    assert.equal(replayed, false);
  });

  it('refuses a wrong token', async () => {
    const s = connect({ auth: { token: 'admin' } });
    const result = await outcome(s);
    s.close();
    assert.match(result, /^error:/);
  });

  it('refuses everything when ADMIN_TOKEN is unset', async () => {
    delete process.env.ADMIN_TOKEN;
    try {
      const s = connect({ auth: { token: '' } });
      const result = await outcome(s);
      s.close();
      assert.match(result, /^error:/);
    } finally {
      process.env.ADMIN_TOKEN = ADMIN;
    }
  });

  it('accepts the admin token and replays the event buffer on subscribe', async () => {
    const s = connect({ auth: { token: ADMIN } });
    assert.equal(await outcome(s), 'connected');
    const replay = await new Promise((resolve) => {
      s.on('cluster:replay', resolve);
      s.emit('dashboard:subscribe', {});
    });
    s.close();
    assert.deepEqual(replay, REPLAY);
  });

  it('accepts the admin token as an Authorization header too', async () => {
    const s = connect({ extraHeaders: { Authorization: `Bearer ${ADMIN}` } });
    assert.equal(await outcome(s), 'connected');
    s.close();
  });

  it('no longer answers the legacy signalling events', async () => {
    const s = connect({ auth: { token: ADMIN } });
    assert.equal(await outcome(s), 'connected');
    let answered = false;
    s.emit('consume', { transportId: 't', producerId: 'p-secret', rtpCapabilities: {} }, () => { answered = true; });
    s.emit('join-room', { roomId: 'arn:x' }, () => { answered = true; });
    await new Promise((r) => setTimeout(r, 150));
    s.close();
    assert.equal(answered, false);
  });
});
