/**
 * Unit tests for src/api/debug/ice-config.js — the ICE / mediasoup
 * listenInfo diagnostic. Validates:
 *   1. Env block + workers[] shape.
 *   2. Warnings heuristics — UDP loopback announcement, UDP private-subnet
 *      announcement without ANNOUNCED_IP_TCP, ENABLE_UDP without UDP info,
 *      production-with-loopback-TCP.
 *   3. Defensive: empty deps yields ok=true with empty workers + no warnings.
 *   4. Defensive: unintrospectable webRtcServer doesn't crash.
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const handler = require('../../../src/api/debug/ice-config');

function makeReq() { return {}; }
function makeRes() {
  let statusCode = 200;
  let body = null;
  return {
    status(c) { statusCode = c; return this; },
    json(d) { body = d; return this; },
    get _status() { return statusCode; },
    get _body() { return body; },
  };
}

function makeServer({ tcp, udp } = {}) {
  const listenInfos = [];
  if (udp) listenInfos.push({ protocol: 'udp', ip: '0.0.0.0', announcedAddress: udp.announcedAddress, port: udp.port });
  if (tcp) listenInfos.push({ protocol: 'tcp', ip: '0.0.0.0', announcedAddress: tcp.announcedAddress, port: tcp.port });
  return { listenInfos };
}

function makePool({ workers }) {
  return {
    workers: workers.map((w) => ({ pid: w.pid, closed: !!w.closed })),
    webRtcServers: workers.map((w) => makeServer(w)),
    _producerCounts: workers.map((w) => w.producers || 0),
    _consumerCounts: workers.map((w) => w.consumers || 0),
  };
}

describe('GET /api/debug/ice-config', () => {
  let savedEnv;
  beforeEach(() => {
    savedEnv = { ...process.env };
    delete process.env.MEDIASOUP_ANNOUNCED_IP;
    delete process.env.MEDIASOUP_ANNOUNCED_IP_TCP;
    delete process.env.ENABLE_UDP;
    delete process.env.NODE_ENV;
  });
  afterEach(() => {
    process.env = savedEnv;
  });

  it('returns env + workers + warnings shape on happy path', async () => {
    process.env.MEDIASOUP_ANNOUNCED_IP = '10.0.0.5';
    process.env.MEDIASOUP_ANNOUNCED_IP_TCP = '127.0.0.1';
    process.env.ENABLE_UDP = 'true';

    const pool = makePool({
      workers: [
        { pid: 1001, tcp: { announcedAddress: '127.0.0.1', port: 40001 }, udp: { announcedAddress: '10.0.0.5', port: 40000 }, producers: 3, consumers: 7 },
      ],
    });
    const res = makeRes();
    await handler({ workerPool: pool })(makeReq(), res);

    assert.equal(res._status, 200);
    assert.equal(res._body.ok, true);
    assert.equal(res._body.env.MEDIASOUP_ANNOUNCED_IP, '10.0.0.5');
    assert.equal(res._body.env.ENABLE_UDP, 'true');
    assert.equal(res._body.workers.length, 1);
    assert.equal(res._body.workers[0].producers, 3);
    assert.equal(res._body.workers[0].consumers, 7);
    assert.equal(res._body.workers[0].listenInfos.length, 2);
    // No production warnings on default NODE_ENV.
    assert.equal(res._body.warnings.length, 0);
  });

  it('warns when UDP announcedAddress is 127.0.0.1 (port-forward UDP gap)', async () => {
    const pool = makePool({
      workers: [{
        pid: 1, tcp: { announcedAddress: '127.0.0.1', port: 40001 },
        udp: { announcedAddress: '127.0.0.1', port: 40000 },
      }],
    });
    const res = makeRes();
    await handler({ workerPool: pool })(makeReq(), res);
    assert.match(res._body.warnings.join(' | '), /UDP announcedAddress=127\.0\.0\.1.*port-forward.*UDP/i);
  });

  it('warns when UDP announces a private subnet IP without ANNOUNCED_IP_TCP override', async () => {
    const pool = makePool({
      workers: [{
        pid: 1, tcp: { announcedAddress: '10.0.0.5', port: 40001 },
        udp: { announcedAddress: '10.0.0.5', port: 40000 },
      }],
    });
    const res = makeRes();
    await handler({ workerPool: pool })(makeReq(), res);
    assert.match(res._body.warnings.join(' | '), /private subnet.*no MEDIASOUP_ANNOUNCED_IP_TCP/);
  });

  it('does NOT warn about private subnet when MEDIASOUP_ANNOUNCED_IP_TCP is set', async () => {
    process.env.MEDIASOUP_ANNOUNCED_IP_TCP = '127.0.0.1';
    const pool = makePool({
      workers: [{
        pid: 1, tcp: { announcedAddress: '127.0.0.1', port: 40001 },
        udp: { announcedAddress: '10.0.0.5', port: 40000 },
      }],
    });
    const res = makeRes();
    await handler({ workerPool: pool })(makeReq(), res);
    const joined = res._body.warnings.join(' | ');
    assert.doesNotMatch(joined, /private subnet/);
  });

  it('warns when ENABLE_UDP=true but no UDP listenInfo present', async () => {
    process.env.ENABLE_UDP = 'true';
    const pool = makePool({
      workers: [{ pid: 1, tcp: { announcedAddress: '10.0.0.5', port: 40001 } }],
    });
    const res = makeRes();
    await handler({ workerPool: pool })(makeReq(), res);
    assert.match(res._body.warnings.join(' | '), /ENABLE_UDP=true but no UDP/);
  });

  it('warns when TCP announces 127.0.0.1 in production', async () => {
    process.env.NODE_ENV = 'production';
    const pool = makePool({
      workers: [{ pid: 1, tcp: { announcedAddress: '127.0.0.1', port: 40001 } }],
    });
    const res = makeRes();
    await handler({ workerPool: pool })(makeReq(), res);
    assert.match(res._body.warnings.join(' | '), /127\.0\.0\.1 in production/);
  });

  it('warns when worker has no listenInfos at all', async () => {
    const pool = {
      workers: [{ pid: 1, closed: false }],
      webRtcServers: [{ /* no listenInfos */ }],
      _producerCounts: [0],
      _consumerCounts: [0],
    };
    const res = makeRes();
    await handler({ workerPool: pool })(makeReq(), res);
    assert.match(res._body.warnings.join(' | '), /NO listenInfos/);
  });

  it('empty deps → ok:true, empty workers, no warnings', async () => {
    const res = makeRes();
    await handler({})(makeReq(), res);
    assert.equal(res._body.ok, true);
    assert.deepEqual(res._body.workers, []);
    assert.deepEqual(res._body.warnings, []);
  });

  it('legacy single-worker (deps.webRtcServer) fallback path', async () => {
    const res = makeRes();
    await handler({
      worker: { pid: 999 },
      webRtcServer: makeServer({ tcp: { announcedAddress: '10.0.0.1', port: 40001 } }),
    })(makeReq(), res);
    assert.equal(res._body.workers.length, 1);
    assert.equal(res._body.workers[0].pid, 999);
    assert.equal(res._body.workers[0].listenInfos[0].protocol, 'tcp');
  });
});
