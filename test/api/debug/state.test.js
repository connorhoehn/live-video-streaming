/**
 * Unit tests for src/api/debug/state.js — per-pod `/api/debug/state`
 * snapshot endpoint ("one curl to see everything").
 *
 * The handler stitches together a flat JSON view of the local pipeline
 * from up to four dependencies (transportManager, roomManager,
 * meshPipeManager, hlsMuxer) and is the data source the cross-pod
 * aggregator (#1481) fans out to. Each section guards on its dep being
 * present so a partially-bootstrapped pod still serves a coherent
 * response. These tests pin:
 *
 *   - nodeId fallback chain (deps.nodeId → process.env.NODE_ID → 'unknown')
 *   - uptime is a rounded integer from process.uptime()
 *   - rooms / participants / producers nesting + kind & closed resolution
 *     across meta + live mediasoup producer
 *   - webrtc transport inventory (dtlsState / iceState / byState counter)
 *   - pipe transport inventory (tuple null-guard, sourceNode/destinationNode)
 *   - producers list aggregation from transport.appData.producers
 *     (alive vs closed counts, transportId attribution)
 *   - consumers count buckets: closed > paused (paused OR producerPaused)
 *     > alive
 *   - mesh.pipes + mesh.pipedProducers passthrough
 *   - HLS sessions enumeration
 *   - 500-on-throw error envelope
 *   - all-deps-null minimal-snapshot path
 */

'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const handler = require('../../../src/api/debug/state');

// ---------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------

function makeReq() {
  return {};
}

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

async function invoke(deps) {
  const res = makeRes();
  await handler(deps)(makeReq(), res);
  return res;
}

// Builds a Map quickly from an entries-style array of [key, value] tuples.
function mapOf(entries) {
  return new Map(entries);
}

// ---------------------------------------------------------------
// Tests
// ---------------------------------------------------------------

describe('api/debug/state', () => {
  let savedNodeId;

  beforeEach(() => {
    savedNodeId = process.env.NODE_ID;
    delete process.env.NODE_ID;
  });

  afterEach(() => {
    if (savedNodeId === undefined) delete process.env.NODE_ID;
    else process.env.NODE_ID = savedNodeId;
  });

  // -------------------------------------------------------------
  // nodeId fallback chain
  // -------------------------------------------------------------

  describe('nodeId resolution', () => {
    it('prefers deps.nodeId when present', async () => {
      const res = await invoke({ nodeId: 'sfu-explicit' });
      assert.equal(res._body.nodeId, 'sfu-explicit');
    });

    it('falls back to process.env.NODE_ID when deps.nodeId is absent', async () => {
      process.env.NODE_ID = 'sfu-env';
      const res = await invoke({});
      assert.equal(res._body.nodeId, 'sfu-env');
    });

    it('defaults to "unknown" when both deps.nodeId and NODE_ID are absent', async () => {
      const res = await invoke({});
      assert.equal(res._body.nodeId, 'unknown');
    });

    it('treats falsy deps.nodeId (empty string) the same as absent — falls through to env', async () => {
      process.env.NODE_ID = 'sfu-env-fallthrough';
      const res = await invoke({ nodeId: '' });
      assert.equal(res._body.nodeId, 'sfu-env-fallthrough');
    });
  });

  // -------------------------------------------------------------
  // Top-level shape & uptime
  // -------------------------------------------------------------

  describe('top-level snapshot shape', () => {
    it('emits all top-level sections even with no dependencies wired', async () => {
      const res = await invoke({});
      const body = res._body;
      assert.deepEqual(Object.keys(body).sort(), [
        'consumers', 'hls', 'mesh', 'nodeId', 'producers',
        'rooms', 'transports', 'uptime',
      ]);
      assert.deepEqual(body.rooms, {});
      assert.deepEqual(body.transports, { total: 0, byState: {}, webrtc: [], pipe: [] });
      assert.deepEqual(body.producers, { total: 0, alive: 0, closed: 0, list: [] });
      assert.deepEqual(body.consumers, { total: 0, alive: 0, paused: 0, closed: 0 });
      assert.deepEqual(body.mesh, { pipes: {}, pipedProducers: [] });
      assert.deepEqual(body.hls, { activeSessions: [] });
    });

    it('uptime is a non-negative integer (Math.round of process.uptime)', async () => {
      const res = await invoke({});
      assert.equal(typeof res._body.uptime, 'number');
      assert.ok(Number.isInteger(res._body.uptime));
      assert.ok(res._body.uptime >= 0);
    });
  });

  // -------------------------------------------------------------
  // Rooms section
  // -------------------------------------------------------------

  describe('rooms section', () => {
    it('enumerates roomManager.rooms with nested participants and producers', async () => {
      const roomManager = {
        rooms: mapOf([
          ['room-A', {
            participants: mapOf([
              ['p-1', { producers: mapOf([
                ['prod-1', { kind: 'video' }],
                ['prod-2', { kind: 'audio' }],
              ]) }],
              ['p-2', { producers: mapOf([]) }],
            ]),
          }],
        ]),
      };
      const transportManager = {
        transports: mapOf([]),
        pipeTransports: mapOf([]),
        getProducer: () => undefined,
      };
      const res = await invoke({ roomManager, transportManager });
      const room = res._body.rooms['room-A'];
      assert.ok(room);
      assert.equal(room.participants.length, 2);
      const p1 = room.participants.find((p) => p.id === 'p-1');
      assert.equal(p1.producers.length, 2);
      assert.deepEqual(p1.producers.map((p) => p.id).sort(), ['prod-1', 'prod-2']);
      const p2 = room.participants.find((p) => p.id === 'p-2');
      assert.deepEqual(p2.producers, []);
    });

    it('resolves producer.kind from meta first, then live mediasoup producer, then "unknown"', async () => {
      const live = { 'live-kind-fallback': { kind: 'video', closed: false } };
      const roomManager = {
        rooms: mapOf([
          ['r', {
            participants: mapOf([
              ['p', { producers: mapOf([
                ['meta-wins',           { kind: 'audio' }], // meta.kind preferred
                ['live-kind-fallback',  { /* no kind */ }], // falls through to live
                ['unknown-fallback',    { /* no kind */ }], // no live → 'unknown'
              ]) }],
            ]),
          }],
        ]),
      };
      const transportManager = {
        transports: mapOf([]),
        pipeTransports: mapOf([]),
        getProducer: (id) => live[id],
      };
      const res = await invoke({ roomManager, transportManager });
      const producers = res._body.rooms.r.participants[0].producers;
      const byId = Object.fromEntries(producers.map((p) => [p.id, p]));
      assert.equal(byId['meta-wins'].kind, 'audio');
      assert.equal(byId['live-kind-fallback'].kind, 'video');
      assert.equal(byId['unknown-fallback'].kind, 'unknown');
    });

    it('marks closed=true when no live producer exists, and mirrors live.closed otherwise', async () => {
      const live = {
        'alive':         { kind: 'video', closed: false },
        'closed-live':   { kind: 'video', closed: true },
      };
      const roomManager = {
        rooms: mapOf([
          ['r', {
            participants: mapOf([
              ['p', { producers: mapOf([
                ['alive',        { kind: 'video' }],
                ['closed-live',  { kind: 'video' }],
                ['no-live',      { kind: 'video' }],
              ]) }],
            ]),
          }],
        ]),
      };
      const transportManager = {
        transports: mapOf([]),
        pipeTransports: mapOf([]),
        getProducer: (id) => live[id],
      };
      const res = await invoke({ roomManager, transportManager });
      const byId = Object.fromEntries(
        res._body.rooms.r.participants[0].producers.map((p) => [p.id, p])
      );
      assert.equal(byId['alive'].closed, false);
      assert.equal(byId['closed-live'].closed, true);
      assert.equal(byId['no-live'].closed, true, 'no live producer → closed: true');
    });

    it('skips participants whose producers map is missing or empty', async () => {
      const roomManager = {
        rooms: mapOf([
          ['r', {
            participants: mapOf([
              ['p-empty', { producers: mapOf([]) }],
              ['p-undef', { /* no producers field at all */ }],
            ]),
          }],
        ]),
      };
      const res = await invoke({ roomManager });
      const room = res._body.rooms.r;
      const empty = room.participants.find((p) => p.id === 'p-empty');
      const undef = room.participants.find((p) => p.id === 'p-undef');
      assert.deepEqual(empty.producers, []);
      assert.deepEqual(undef.producers, []);
    });

    it('returns an empty rooms object when roomManager is absent', async () => {
      const res = await invoke({ transportManager: { transports: mapOf([]), pipeTransports: mapOf([]) } });
      assert.deepEqual(res._body.rooms, {});
    });
  });

  // -------------------------------------------------------------
  // Transports — webrtc
  // -------------------------------------------------------------

  describe('transports section (webrtc)', () => {
    it('enumerates webrtc transports with direction / dtlsState / iceState / room linkage', async () => {
      const transportManager = {
        transports: mapOf([
          ['t-1', {
            transport: { dtlsState: 'connected', iceState: 'completed' },
            type: 'producer',
            roomId: 'r1',
            participantId: 'p1',
          }],
          ['t-2', {
            transport: { dtlsState: 'connecting', iceState: 'checking' },
            type: 'consumer',
            roomId: 'r2',
            participantId: 'p2',
          }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      const t1 = res._body.transports.webrtc.find((t) => t.id === 't-1');
      assert.equal(t1.type, 'webrtc');
      assert.equal(t1.direction, 'producer');
      assert.equal(t1.dtlsState, 'connected');
      assert.equal(t1.iceState, 'completed');
      assert.equal(t1.roomId, 'r1');
      assert.equal(t1.participantId, 'p1');
      const t2 = res._body.transports.webrtc.find((t) => t.id === 't-2');
      assert.equal(t2.direction, 'consumer');
      assert.equal(t2.dtlsState, 'connecting');
    });

    it('defaults dtlsState to "unknown" when the underlying transport omits it', async () => {
      const transportManager = {
        transports: mapOf([
          ['t-bare', { transport: { /* no dtlsState */ }, type: 'producer' }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      const t = res._body.transports.webrtc[0];
      assert.equal(t.dtlsState, 'unknown');
    });

    it('keeps iceState undefined (not "unknown") when the underlying transport omits it', async () => {
      const transportManager = {
        transports: mapOf([
          ['t', { transport: { dtlsState: 'connected' /* no iceState */ }, type: 'producer' }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      const t = res._body.transports.webrtc[0];
      assert.equal(t.iceState, undefined);
    });

    it('aggregates byState counters across multiple transports', async () => {
      const transportManager = {
        transports: mapOf([
          ['a', { transport: { dtlsState: 'connected' }, type: 'producer' }],
          ['b', { transport: { dtlsState: 'connected' }, type: 'consumer' }],
          ['c', { transport: { dtlsState: 'connecting' }, type: 'producer' }],
          ['d', { transport: { /* no dtlsState */ }, type: 'plain-hls' }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      assert.deepEqual(res._body.transports.byState, {
        connected: 2,
        connecting: 1,
        unknown: 1,
      });
    });

    it('null roomId / participantId default to null in the snapshot', async () => {
      const transportManager = {
        transports: mapOf([
          ['t', { transport: { dtlsState: 'connected' }, type: 'producer' /* no roomId/participantId */ }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      const t = res._body.transports.webrtc[0];
      assert.equal(t.roomId, null);
      assert.equal(t.participantId, null);
    });
  });

  // -------------------------------------------------------------
  // Transports — pipe
  // -------------------------------------------------------------

  describe('transports section (pipe)', () => {
    it('enumerates pipe transports with tuple address + sourceNode/destinationNode', async () => {
      const transportManager = {
        transports: mapOf([]),
        pipeTransports: mapOf([
          ['pipe-1', {
            transport: { tuple: { localIp: '10.0.0.5', localPort: 40001 } },
            sourceNode: 'sfu-a',
            destinationNode: 'sfu-b',
          }],
        ]),
      };
      const res = await invoke({ transportManager });
      const p = res._body.transports.pipe[0];
      assert.equal(p.id, 'pipe-1');
      assert.equal(p.type, 'pipe');
      assert.equal(p.direction, null);
      assert.equal(p.localIp, '10.0.0.5');
      assert.equal(p.localPort, 40001);
      assert.equal(p.sourceNode, 'sfu-a');
      assert.equal(p.destinationNode, 'sfu-b');
    });

    it('null-guards a missing tuple (localIp / localPort → null)', async () => {
      const transportManager = {
        transports: mapOf([]),
        pipeTransports: mapOf([
          ['pipe-no-tuple', { transport: { /* tuple undefined */ }, sourceNode: 'a' }],
        ]),
      };
      const res = await invoke({ transportManager });
      const p = res._body.transports.pipe[0];
      assert.equal(p.localIp, null);
      assert.equal(p.localPort, null);
      assert.equal(p.sourceNode, 'a');
      assert.equal(p.destinationNode, null);
    });

    it('counts pipe transports into totalTransports alongside webrtc', async () => {
      const transportManager = {
        transports: mapOf([
          ['w', { transport: { dtlsState: 'connected' }, type: 'producer' }],
        ]),
        pipeTransports: mapOf([
          ['p1', { transport: {} }],
          ['p2', { transport: {} }],
        ]),
      };
      const res = await invoke({ transportManager });
      assert.equal(res._body.transports.total, 3, 'totalTransports = 1 webrtc + 2 pipe');
    });
  });

  // -------------------------------------------------------------
  // Producers list (aggregated from transport.appData.producers)
  // -------------------------------------------------------------

  describe('producers section', () => {
    it('aggregates producers from each transport.appData.producers map', async () => {
      const transportManager = {
        transports: mapOf([
          ['t-X', {
            type: 'producer',
            roomId: 'r-X',
            transport: { dtlsState: 'connected', appData: { producers: mapOf([
              ['prod-X1', { kind: 'video', closed: false, paused: false }],
              ['prod-X2', { kind: 'audio', closed: false, paused: true }],
            ]) } },
          }],
          ['t-Y', {
            type: 'producer',
            roomId: 'r-Y',
            transport: { dtlsState: 'connected', appData: { producers: mapOf([
              ['prod-Y1', { kind: 'video', closed: true, paused: false }],
            ]) } },
          }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      assert.equal(res._body.producers.total, 3);
      assert.equal(res._body.producers.alive, 2);
      assert.equal(res._body.producers.closed, 1);
      const byId = Object.fromEntries(res._body.producers.list.map((p) => [p.id, p]));
      assert.equal(byId['prod-X1'].transportId, 't-X');
      assert.equal(byId['prod-X1'].roomId, 'r-X');
      assert.equal(byId['prod-X2'].paused, true);
      assert.equal(byId['prod-Y1'].closed, true);
      assert.equal(byId['prod-Y1'].roomId, 'r-Y');
    });

    it('silently skips transports that lack appData or appData.producers', async () => {
      const transportManager = {
        transports: mapOf([
          ['t-no-appData',   { type: 'producer', transport: { dtlsState: 'connected' } }],
          ['t-no-producers', { type: 'producer', transport: { dtlsState: 'connected', appData: {} } }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      assert.deepEqual(res._body.producers, { total: 0, alive: 0, closed: 0, list: [] });
    });

    it('defaults roomId to null when info.roomId is missing', async () => {
      const transportManager = {
        transports: mapOf([
          ['t', {
            type: 'producer',
            transport: { appData: { producers: mapOf([
              ['p', { kind: 'video', closed: false, paused: false }],
            ]) } },
          }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      assert.equal(res._body.producers.list[0].roomId, null);
    });
  });

  // -------------------------------------------------------------
  // Consumers buckets
  // -------------------------------------------------------------

  describe('consumers section', () => {
    it('counts alive / paused / closed buckets with closed taking precedence over paused', async () => {
      const transportManager = {
        transports: mapOf([
          ['t', {
            type: 'consumer',
            transport: { appData: { consumers: mapOf([
              // alive: not closed, not paused, producer not paused
              ['c-alive',           { closed: false, paused: false, producerPaused: false }],
              // self-paused → paused bucket
              ['c-paused',          { closed: false, paused: true,  producerPaused: false }],
              // producer-side pause → paused bucket
              ['c-prodPaused',      { closed: false, paused: false, producerPaused: true  }],
              // closed → closed bucket (closed wins over paused union)
              ['c-closed-prio',     { closed: true,  paused: true,  producerPaused: true  }],
              ['c-closed-plain',    { closed: true,  paused: false, producerPaused: false }],
            ]) } },
          }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      assert.equal(res._body.consumers.total, 5);
      assert.equal(res._body.consumers.alive, 1);
      assert.equal(res._body.consumers.paused, 2);
      assert.equal(res._body.consumers.closed, 2);
    });

    it('names the producer each consumer forwards', async () => {
      const transportManager = {
        transports: mapOf([
          ['t', { type: 'consumer', roomId: 'r', participantId: 'p1',
                  transport: { appData: { consumers: mapOf([
                    ['c1', { producerId: 'prod-v', kind: 'video', paused: false, producerPaused: false }],
                  ]) } } }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      const t = res._body.transports.webrtc.find((x) => x.id === 't');
      assert.equal(t.consumers[0].producerId, 'prod-v');
    });

    it('silently skips transports without appData.consumers', async () => {
      const transportManager = {
        transports: mapOf([
          ['t', { type: 'consumer', transport: { appData: {} } }],
        ]),
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      assert.deepEqual(res._body.consumers, { total: 0, alive: 0, paused: 0, closed: 0 });
    });
  });

  // -------------------------------------------------------------
  // Mesh
  // -------------------------------------------------------------

  describe('mesh section', () => {
    it('enumerates meshPipeManager.pipes by remoteId and pipedProducers list', async () => {
      const meshPipeManager = {
        pipes: mapOf([
          ['remote-A', { localTransportId: 'lt-A', failures: 0 }],
          ['remote-B', { localTransportId: 'lt-B', failures: 3 }],
        ]),
        pipedProducers: mapOf([
          ['prod-piped-1', { kind: 'video', roomId: 'r-1', sourceNodeId: 'sfu-X', originalProducerId: 'orig-1' }],
          ['prod-piped-2', { kind: 'audio', roomId: 'r-1', sourceNodeId: 'sfu-Y', originalProducerId: 'orig-2' }],
        ]),
      };
      const res = await invoke({ meshPipeManager });
      assert.deepEqual(res._body.mesh.pipes, {
        'remote-A': { transportId: 'lt-A', failures: 0 },
        'remote-B': { transportId: 'lt-B', failures: 3 },
      });
      const byId = Object.fromEntries(res._body.mesh.pipedProducers.map((p) => [p.id, p]));
      assert.deepEqual(byId['prod-piped-1'], {
        id: 'prod-piped-1', kind: 'video', roomId: 'r-1',
        sourceNode: 'sfu-X', originalProducerId: 'orig-1',
      });
      assert.equal(byId['prod-piped-2'].sourceNode, 'sfu-Y');
    });

    it('defaults pipe.failures to 0 when unset', async () => {
      const meshPipeManager = {
        pipes: mapOf([
          ['remote-no-fail', { localTransportId: 'lt' /* no failures */ }],
        ]),
        pipedProducers: mapOf([]),
      };
      const res = await invoke({ meshPipeManager });
      assert.equal(res._body.mesh.pipes['remote-no-fail'].failures, 0);
    });

    it('returns empty mesh containers when meshPipeManager is absent', async () => {
      const res = await invoke({});
      assert.deepEqual(res._body.mesh, { pipes: {}, pipedProducers: [] });
    });
  });

  // -------------------------------------------------------------
  // HLS
  // -------------------------------------------------------------

  describe('hls section', () => {
    it('emits the list of active HLS session ARNs from hlsMuxer.sessions keys', async () => {
      const hlsMuxer = {
        sessions: mapOf([
          ['arn:aws:ivs:us-east-1:1:channel/abc', { /* session state */ }],
          ['arn:aws:ivs:us-east-1:1:channel/def', { /* session state */ }],
        ]),
      };
      const res = await invoke({ hlsMuxer });
      assert.deepEqual(res._body.hls.activeSessions.sort(), [
        'arn:aws:ivs:us-east-1:1:channel/abc',
        'arn:aws:ivs:us-east-1:1:channel/def',
      ]);
    });

    it('returns empty activeSessions when hlsMuxer is absent or has no sessions', async () => {
      const res1 = await invoke({});
      assert.deepEqual(res1._body.hls, { activeSessions: [] });
      const res2 = await invoke({ hlsMuxer: { sessions: mapOf([]) } });
      assert.deepEqual(res2._body.hls, { activeSessions: [] });
    });
  });

  // -------------------------------------------------------------
  // Error envelope
  // -------------------------------------------------------------

  describe('error handling', () => {
    it('returns 500 with { error: <message> } when any section throws', async () => {
      // Make roomManager.rooms iteration throw synchronously.
      const roomManager = {
        rooms: {
          // eslint-disable-next-line require-yield -- a generator that throws on first next() is the fixture
          [Symbol.iterator]: function* () {
            throw new Error('synthetic rooms-iteration failure');
          },
        },
      };
      const res = await invoke({ roomManager });
      assert.equal(res._status, 500);
      assert.deepEqual(res._body, { error: 'synthetic rooms-iteration failure' });
    });

    it('returns 500 when transportManager.transports access throws', async () => {
      const transportManager = {
        get transports() { throw new Error('transports-getter blew up'); },
        pipeTransports: mapOf([]),
      };
      const res = await invoke({ transportManager });
      assert.equal(res._status, 500);
      assert.equal(res._body.error, 'transports-getter blew up');
    });
  });
});
