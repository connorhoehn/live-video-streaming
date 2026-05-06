'use strict';

/**
 * Unit tests for stats API handlers (hub#1939)
 *
 * Covers:
 *   src/api/stats/getStats.js
 *     - null deps return zero fallbacks
 *     - room/participant/producer/consumer counts from roomManager
 *     - transport counts from transportManager
 *     - router stats from routerManager
 *     - load calculation formula
 *     - 500 on error
 *
 *   src/api/stats/index.js
 *     - GET /node, /transport, /router delegate to metricsManager.getMetrics()
 */

const { describe, it } = require('node:test');
const assert = require('assert');

const getStatsHandler = require('../../src/api/stats/getStats');
const statsRouter = require('../../src/api/stats/index');

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeRes() {
  let statusCode = 200;
  let body = null;
  const res = {
    status: (code) => { statusCode = code; return res; },
    json: (data) => { body = data; return res; },
    _status: () => statusCode,
    _body: () => body,
  };
  return res;
}

function getRouteHandler(router, method, path) {
  for (const layer of router.stack) {
    if (layer.route && layer.route.path === path && layer.route.methods[method]) {
      const stack = layer.route.stack;
      return stack[stack.length - 1].handle;
    }
  }
  return null;
}

function makeRoomManager({ roomCount = 0, participantsPerRoom = 0, producersPerRoom = 0, consumersPerRoom = 0 } = {}) {
  const rooms = new Map();
  for (let i = 0; i < roomCount; i++) {
    const participants = new Map();
    for (let p = 0; p < participantsPerRoom; p++) participants.set(`p-${p}`, {});
    const producers = new Map([['participant', new Set(Array.from({ length: producersPerRoom }, (_, j) => `prod-${j}`))]]);
    const consumers = new Map([['participant', new Set(Array.from({ length: consumersPerRoom }, (_, j) => `cons-${j}`))]]);
    rooms.set(`room-${i}`, { participants, producers, consumers });
  }
  return { rooms };
}

function makeTransportManager({ webRtcCount = 0, pipeCount = 0, producers = 0, consumers = 0 } = {}) {
  return {
    transports: new Map(Array.from({ length: webRtcCount }, (_, i) => [`t-${i}`, {}])),
    pipeTransports: new Map(Array.from({ length: pipeCount }, (_, i) => [`pt-${i}`, {}])),
    getProducerCount: () => producers,
    getConsumerCount: () => consumers,
  };
}

function makeRouterManager({ routerCount = 0, workerLoad = [] } = {}) {
  return {
    routers: new Map(Array.from({ length: routerCount }, (_, i) => [`r-${i}`, {}])),
    workerLoadMap: new Map(workerLoad.map((l, i) => [`w-${i}`, l])),
  };
}

// ── getStats handler ──────────────────────────────────────────────────────────

describe('GET /api/stats (getStats handler)', () => {
  it('returns zero fallbacks when all deps are null', async () => {
    const handler = getStatsHandler({ roomManager: null, transportManager: null, routerManager: null });
    const res = makeRes();
    await handler({ body: {}, params: {} }, res);
    const body = res._body();
    assert.strictEqual(body.rooms.rooms, 0);
    assert.strictEqual(body.rooms.participants, 0);
    assert.strictEqual(body.transports.webRtcTransports, 0);
    assert.strictEqual(body.routers.routers, 1);
    assert.ok(typeof body.load === 'number');
    assert.ok(typeof body.nodeId === 'string');
  });

  it('counts rooms and participants from roomManager', async () => {
    const rm = makeRoomManager({ roomCount: 3, participantsPerRoom: 4 });
    const handler = getStatsHandler({ roomManager: rm, transportManager: null, routerManager: null });
    const res = makeRes();
    await handler({}, res);
    assert.strictEqual(res._body().rooms.rooms, 3);
    assert.strictEqual(res._body().rooms.participants, 12);
  });

  it('counts producers and consumers from roomManager', async () => {
    const rm = makeRoomManager({ roomCount: 2, producersPerRoom: 2, consumersPerRoom: 3 });
    const handler = getStatsHandler({ roomManager: rm, transportManager: null, routerManager: null });
    const res = makeRes();
    await handler({}, res);
    assert.strictEqual(res._body().rooms.producers, 4);
    assert.strictEqual(res._body().rooms.consumers, 6);
  });

  it('returns transport counts from transportManager', async () => {
    const tm = makeTransportManager({ webRtcCount: 5, pipeCount: 2, producers: 8, consumers: 12 });
    const handler = getStatsHandler({ roomManager: null, transportManager: tm, routerManager: null });
    const res = makeRes();
    await handler({}, res);
    assert.strictEqual(res._body().transports.webRtcTransports, 5);
    assert.strictEqual(res._body().transports.pipeTransports, 2);
    assert.strictEqual(res._body().transports.producers, 8);
    assert.strictEqual(res._body().transports.consumers, 12);
  });

  it('returns router stats from routerManager', async () => {
    const router = makeRouterManager({ routerCount: 3, workerLoad: [10, 20, 30] });
    const handler = getStatsHandler({ roomManager: null, transportManager: null, routerManager: router });
    const res = makeRes();
    await handler({}, res);
    assert.strictEqual(res._body().routers.routers, 3);
    assert.deepStrictEqual(res._body().routers.workerLoad.sort(), [10, 20, 30]);
  });

  it('calculates load from transports, producers, consumers, and participants', async () => {
    const tm = makeTransportManager({ webRtcCount: 10, producers: 4, consumers: 6 });
    const rm = makeRoomManager({ roomCount: 1, participantsPerRoom: 5 });
    const handler = getStatsHandler({ roomManager: rm, transportManager: tm, routerManager: null });
    const res = makeRes();
    await handler({}, res);
    // load = min(100, 10×2 + 4×5 + 6×1 + 5×2) = min(100, 20+20+6+10) = 56
    assert.strictEqual(res._body().load, 56);
  });

  it('caps load at 100', async () => {
    const tm = makeTransportManager({ webRtcCount: 100, producers: 100, consumers: 100 });
    const rm = makeRoomManager({ roomCount: 1, participantsPerRoom: 100 });
    const handler = getStatsHandler({ roomManager: rm, transportManager: tm, routerManager: null });
    const res = makeRes();
    await handler({}, res);
    assert.strictEqual(res._body().load, 100);
  });

  it('returns 500 on error', async () => {
    const badRm = { rooms: { get size() { throw new Error('db gone'); }, values: () => [] } };
    const handler = getStatsHandler({ roomManager: badRm, transportManager: null, routerManager: null });
    const res = makeRes();
    await handler({}, res);
    assert.strictEqual(res._status(), 500);
    assert.strictEqual(res._body().error, 'db gone');
  });
});

// ── stats router index routes ─────────────────────────────────────────────────

describe('GET /api/stats sub-routes (stats router)', () => {
  it('GET /node returns metrics.nodeStats from metricsManager', () => {
    const nodeStats = { cpu: 0.42, mem: 512 };
    const deps = { metricsManager: { getMetrics: () => ({ nodeStats, transportStats: {}, routerStats: {} }) } };
    const router = statsRouter(deps);
    const handler = getRouteHandler(router, 'get', '/node');
    const res = makeRes();
    handler({ body: {} }, res);
    assert.deepStrictEqual(res._body(), nodeStats);
  });

  it('GET /transport returns metrics.transportStats from metricsManager', () => {
    const transportStats = { webRtcTransports: 3, pipeTransports: 1 };
    const deps = { metricsManager: { getMetrics: () => ({ nodeStats: {}, transportStats, routerStats: {} }) } };
    const router = statsRouter(deps);
    const handler = getRouteHandler(router, 'get', '/transport');
    const res = makeRes();
    handler({ body: {} }, res);
    assert.deepStrictEqual(res._body(), transportStats);
  });

  it('GET /router returns metrics.routerStats from metricsManager', () => {
    const routerStats = { routers: 2, workerLoad: [15, 30] };
    const deps = { metricsManager: { getMetrics: () => ({ nodeStats: {}, transportStats: {}, routerStats }) } };
    const router = statsRouter(deps);
    const handler = getRouteHandler(router, 'get', '/router');
    const res = makeRes();
    handler({ body: {} }, res);
    assert.deepStrictEqual(res._body(), routerStats);
  });
});
