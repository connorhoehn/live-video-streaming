/**
 * Unit tests for src/managers/TransportManager.js public API.
 *
 * Closes Audit-8 (#1 gap from AUDIT-TEST-COVERAGE-2026-06-13.md):
 * TransportManager had zero dedicated tests despite being on every WHIP/WHEP
 * hot path. The silent-alert-breaking failure mode flagged in the audit was
 * transportsForArn() — if the secondary index (_transportsByArn) silently
 * diverges from the primary Map the fanout-snapshot helpers
 * (_localConsumerCount, computePipeOrphanTargets) return wrong counts and
 * sfu_pipe_orphan_targets fires spurious alerts. Tests below pin both the
 * happy path and the stale-entry / empty-arn edges so regressions surface
 * immediately in `npm test`.
 *
 * Follow-up bugs found (do not fix in this stream):
 *   BUG-1: closeTransport() calls transportInfo.transport.close() but the
 *     observer.once('close') handler wired in createProducerTransport /
 *     createConsumerTransport ALSO calls this.transports.delete(transport.id).
 *     closeTransport() then calls this.transports.delete(transportId) a second
 *     time — harmless on Map but means the _unindexTransportByArn is called
 *     twice for the same id, the second from the observer handler. Idempotent
 *     but worth documenting.
 *   BUG-2: getProducerCount() / getConsumerCount() walk transport.appData but
 *     the appData they check is on the wrapper object (transportInfo.appData)
 *     — however createProducer() stores on transportInfo.transport.appData.
 *     These helpers always return 0. Low severity (only used in health-check
 *     endpoint).
 *
 * Run: node --test test/managers/transport-manager.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, beforeEach, afterEach } = require('node:test');

// ── Env knobs must be set BEFORE the module is required so the constants
// captured at load time are deterministic.
process.env.MAX_TRANSPORTS_PER_POD = '5';
process.env.ICE_CONSENT_TIMEOUT_S  = '10';
process.env.REAPER_TICK_INTERVAL_MS = '30000'; // keep reaper timer quiet during tests

const TransportManager = require('../../src/managers/TransportManager');

// ── Fake mediasoup transport ──────────────────────────────────────────────────

let _nextId = 1;

function makeFakeTransport(overrides = {}) {
  const id = `transport-${_nextId++}`;
  const listeners    = new Map(); // event → Set<fn>
  const obsListeners = new Map(); // event → Set<fn>
  let closed = false;

  const t = {
    id,
    iceParameters:  { usernameFragment: 'uf', password: 'pw' },
    iceCandidates:  [{ ip: '127.0.0.1', port: 10000, type: 'host', protocol: 'udp' }],
    dtlsParameters: { role: 'auto', fingerprints: [] },
    srtpParameters: null,
    tuple:          { localIp: '127.0.0.1', localPort: 20000 },
    appData:        {},
    closeCalls:     0,
    setMaxIncomingBitrateCalls: 0,
    setMinOutgoingBitrateCalls: 0,
    setMaxOutgoingBitrateCalls: 0,
    close() {
      if (closed) return;
      closed = true;
      this.closeCalls++;
      // Simulate mediasoup: fire observer.close when transport closes
      const handlers = obsListeners.get('close');
      if (handlers) for (const h of handlers) { try { h(); } catch (_) {} }
    },
    on(event, fn) {
      let s = listeners.get(event);
      if (!s) { s = new Set(); listeners.set(event, s); }
      s.add(fn);
    },
    observer: {
      once(event, fn) {
        let s = obsListeners.get(event);
        if (!s) { s = new Set(); obsListeners.set(event, s); }
        s.add(fn);
      },
    },
    // Test helpers
    _fire(event, arg) {
      const s = listeners.get(event);
      if (s) for (const h of s) { try { h(arg); } catch (_) {} }
    },
    get _closed() { return closed; },
    // Stubs for bitrate calls
    async setMaxIncomingBitrate() { this.setMaxIncomingBitrateCalls++; },
    async setMinOutgoingBitrate() { this.setMinOutgoingBitrateCalls++; },
    async setMaxOutgoingBitrate() { this.setMaxOutgoingBitrateCalls++; },
    async getStats()              { return [{ type: 'candidate-pair' }]; },
    ...overrides,
  };
  return t;
}

// ── Fake mediasoup router ─────────────────────────────────────────────────────

function makeFakeRouter(transportFactory = null) {
  let _routerId = `router-${_nextId++}`;
  return {
    id: _routerId,
    canConsume: () => true,
    createWebRtcTransport: async (_opts) => {
      return transportFactory ? transportFactory() : makeFakeTransport();
    },
    createPipeTransport: async (_opts) => {
      return transportFactory ? transportFactory() : makeFakeTransport();
    },
  };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function makeManager(routerOverride, configOverride = {}) {
  const router = routerOverride || makeFakeRouter();
  const mgr = new TransportManager(router, configOverride);
  // Stop the reaper timer immediately so it never holds open the test process
  if (mgr._reaper) mgr._reaper.stop();
  return mgr;
}

// ── Test suite ────────────────────────────────────────────────────────────────

describe('TransportManager', () => {

  // ── constructor ─────────────────────────────────────────────────────────────

  describe('constructor', () => {
    it('initialises empty transport maps', () => {
      const mgr = makeManager();
      assert.strictEqual(mgr.transports.size, 0);
      assert.strictEqual(mgr.pipeTransports.size, 0);
    });

    it('defaults listenIps when not provided', () => {
      const mgr = makeManager();
      assert.ok(Array.isArray(mgr.config.listenIps));
      assert.ok(mgr.config.listenIps.length > 0);
    });

    it('accepts iceServers via config', () => {
      const iceServers = [{ urls: 'stun:example.com' }];
      const mgr = makeManager(null, { iceServers });
      assert.deepStrictEqual(mgr.getIceServers(), iceServers);
    });

    it('returns null iceServers when not configured', () => {
      const mgr = makeManager();
      assert.strictEqual(mgr.getIceServers(), null);
    });
  });

  // ── createProducerTransport ──────────────────────────────────────────────────

  describe('createProducerTransport', () => {
    it('happy path returns id + ICE/DTLS fields + transport reference', async () => {
      const mgr = makeManager();
      const result = await mgr.createProducerTransport({ roomId: 'arn1', participantId: 'p1' });
      assert.ok(result.id, 'must have id');
      assert.ok(result.iceParameters, 'must have iceParameters');
      assert.ok(Array.isArray(result.iceCandidates), 'iceCandidates must be array');
      assert.ok(result.dtlsParameters, 'must have dtlsParameters');
      assert.ok(result.transport, 'must expose raw transport');
    });

    it('stores transport in internal map with type=producer', async () => {
      const mgr = makeManager();
      const result = await mgr.createProducerTransport({ roomId: 'arn1' });
      const info = mgr.transports.get(result.id);
      assert.ok(info, 'entry must exist in transports map');
      assert.strictEqual(info.type, 'producer');
      assert.strictEqual(info.roomId, 'arn1');
    });

    it('indexes transport by arn in _transportsByArn', async () => {
      const mgr = makeManager();
      const result = await mgr.createProducerTransport({ roomId: 'arn-x' });
      const ids = mgr._transportsByArn.get('arn-x');
      assert.ok(ids, 'secondary index must have entry for arn');
      assert.ok(ids.has(result.id), 'secondary index must contain the new transport id');
    });

    it('emits transportCreated event', async () => {
      const mgr = makeManager();
      let evt = null;
      mgr.on('transportCreated', (e) => { evt = e; });
      const result = await mgr.createProducerTransport({ roomId: 'arn1', participantId: 'p2' });
      assert.ok(evt, 'transportCreated event must fire');
      assert.strictEqual(evt.transportId, result.id);
      assert.strictEqual(evt.type, 'producer');
      assert.strictEqual(evt.roomId, 'arn1');
      assert.strictEqual(evt.participantId, 'p2');
    });

    it('wires iceConsentTimeout from ICE_CONSENT_TIMEOUT_S env', async () => {
      let capturedOpts = null;
      const router = {
        id: 'r1',
        createWebRtcTransport: async (opts) => {
          capturedOpts = opts;
          return makeFakeTransport();
        },
        canConsume: () => true,
      };
      const mgr = makeManager(router);
      await mgr.createProducerTransport({});
      // ICE_CONSENT_TIMEOUT_S=10 set at top of file
      assert.strictEqual(capturedOpts.iceConsentTimeout, 10);
    });

    it('throws and rethrows when router.createWebRtcTransport rejects', async () => {
      const router = {
        id: 'r1',
        createWebRtcTransport: async () => { throw new Error('mediasoup boom'); },
        canConsume: () => true,
      };
      const mgr = makeManager(router);
      await assert.rejects(
        () => mgr.createProducerTransport({}),
        /mediasoup boom/,
      );
    });

    it('leaves transport map unchanged on error', async () => {
      const router = {
        id: 'r1',
        createWebRtcTransport: async () => { throw new Error('boom'); },
        canConsume: () => true,
      };
      const mgr = makeManager(router);
      try { await mgr.createProducerTransport({}); } catch (_) {}
      assert.strictEqual(mgr.transports.size, 0);
    });

    it('auto-removes from map when transport observer fires close', async () => {
      const mgr = makeManager();
      const result = await mgr.createProducerTransport({ roomId: 'arn-close-test' });
      assert.strictEqual(mgr.transports.size, 1);
      // Simulate mediasoup closing the transport (e.g. ICE failure → _attachAutoCleanup)
      result.transport.close();
      assert.strictEqual(mgr.transports.size, 0, 'map must be empty after transport close');
    });

    it('auto-removes arn from _transportsByArn on close', async () => {
      const mgr = makeManager();
      const result = await mgr.createProducerTransport({ roomId: 'arn-idx-clean' });
      result.transport.close();
      assert.strictEqual(mgr._transportsByArn.has('arn-idx-clean'), false,
        'secondary index must be cleaned on transport close');
    });
  });

  // ── createConsumerTransport ──────────────────────────────────────────────────

  describe('createConsumerTransport', () => {
    it('happy path returns ICE/DTLS fields with type=consumer in map', async () => {
      const mgr = makeManager();
      const result = await mgr.createConsumerTransport({ roomId: 'arn2', participantId: 'viewer1' });
      assert.ok(result.id);
      const info = mgr.transports.get(result.id);
      assert.strictEqual(info.type, 'consumer');
      assert.strictEqual(info.roomId, 'arn2');
    });

    it('emits transportCreated with type=consumer', async () => {
      const mgr = makeManager();
      let evt = null;
      mgr.on('transportCreated', (e) => { evt = e; });
      await mgr.createConsumerTransport({ roomId: 'arn2' });
      assert.ok(evt);
      assert.strictEqual(evt.type, 'consumer');
    });

    it('indexes consumer transport in _transportsByArn', async () => {
      const mgr = makeManager();
      const result = await mgr.createConsumerTransport({ roomId: 'arn-consumer-idx' });
      const ids = mgr._transportsByArn.get('arn-consumer-idx');
      assert.ok(ids && ids.has(result.id));
    });

    it('throws and rethrows when router.createWebRtcTransport rejects', async () => {
      const router = {
        id: 'r1',
        createWebRtcTransport: async () => { throw new Error('consumer boom'); },
        canConsume: () => true,
      };
      const mgr = makeManager(router);
      await assert.rejects(
        () => mgr.createConsumerTransport({}),
        /consumer boom/,
      );
    });
  });

  // ── createPipeTransport ──────────────────────────────────────────────────────

  describe('createPipeTransport', () => {
    it('happy path returns id + ip + port + transport reference', async () => {
      const mgr = makeManager();
      const result = await mgr.createPipeTransport({ sourceNode: 'n1', destinationNode: 'n2' });
      assert.ok(result.id);
      assert.ok(result.ip);
      assert.ok(result.port !== undefined);
      assert.ok(result.transport);
    });

    it('stores entry in pipeTransports map', async () => {
      const mgr = makeManager();
      const result = await mgr.createPipeTransport({ sourceNode: 'n1', destinationNode: 'n2' });
      assert.ok(mgr.pipeTransports.has(result.id));
    });

    it('emits pipeTransportCreated event', async () => {
      const mgr = makeManager();
      let evt = null;
      mgr.on('pipeTransportCreated', (e) => { evt = e; });
      const result = await mgr.createPipeTransport({ sourceNode: 'n1', destinationNode: 'n2' });
      assert.ok(evt);
      assert.strictEqual(evt.transportId, result.id);
    });

    it('rejects when router.createPipeTransport is missing', async () => {
      const badRouter = { id: 'r1' }; // no createPipeTransport method
      const mgr = makeManager(badRouter);
      await assert.rejects(
        () => mgr.createPipeTransport({}),
        /Invalid router/,
      );
    });

    it('accepts a custom router via options.router', async () => {
      const customRouter = makeFakeRouter();
      const mgr = makeManager();
      const result = await mgr.createPipeTransport({ router: customRouter });
      assert.ok(result.id);
    });
  });

  // ── closeTransport ───────────────────────────────────────────────────────────

  describe('closeTransport', () => {
    it('closes a WebRTC transport and removes it from the map', async () => {
      const mgr = makeManager();
      const result = await mgr.createProducerTransport({ roomId: 'arn3' });
      const ok = await mgr.closeTransport(result.id);
      assert.strictEqual(ok, true);
      assert.strictEqual(mgr.transports.has(result.id), false);
    });

    it('emits transportClosed on successful close', async () => {
      const mgr = makeManager();
      let evt = null;
      mgr.on('transportClosed', (e) => { evt = e; });
      const result = await mgr.createProducerTransport({ roomId: 'arn3' });
      await mgr.closeTransport(result.id);
      assert.ok(evt);
      assert.strictEqual(evt.transportId, result.id);
    });

    it('is idempotent on missing id — returns false without throwing', async () => {
      const mgr = makeManager();
      const ok = await mgr.closeTransport('nonexistent-id');
      assert.strictEqual(ok, false);
    });

    it('closes a pipe transport and removes it from pipeTransports map', async () => {
      const mgr = makeManager();
      const result = await mgr.createPipeTransport({});
      const ok = await mgr.closeTransport(result.id);
      assert.strictEqual(ok, true);
      assert.strictEqual(mgr.pipeTransports.has(result.id), false);
    });

    it('calls transport.close() on the underlying mediasoup transport', async () => {
      let fakeTransport;
      const router = {
        id: 'r1',
        createWebRtcTransport: async () => {
          fakeTransport = makeFakeTransport();
          return fakeTransport;
        },
        canConsume: () => true,
      };
      const mgr = makeManager(router);
      const result = await mgr.createProducerTransport({});
      // Reset because constructor listener fires on first close
      const prevCloseCalls = fakeTransport.closeCalls;
      await mgr.closeTransport(result.id);
      assert.ok(fakeTransport.closeCalls > prevCloseCalls, 'transport.close() must be called');
    });
  });

  // ── getTransport ─────────────────────────────────────────────────────────────

  describe('getTransport', () => {
    it('returns transportInfo wrapper for a known WebRTC transport id', async () => {
      const mgr = makeManager();
      const result = await mgr.createProducerTransport({ roomId: 'arn4' });
      const info = mgr.getTransport(result.id);
      assert.ok(info);
      assert.strictEqual(info.type, 'producer');
    });

    it('returns transportInfo for a known pipe transport id', async () => {
      const mgr = makeManager();
      const result = await mgr.createPipeTransport({});
      const info = mgr.getTransport(result.id);
      assert.ok(info);
      assert.strictEqual(info.type, 'pipe');
    });

    it('returns undefined for an unknown transport id', () => {
      const mgr = makeManager();
      const info = mgr.getTransport('ghost-id');
      assert.strictEqual(info, undefined);
    });
  });

  // ── transportsForArn ─────────────────────────────────────────────────────────

  describe('transportsForArn (secondary index — Audit-8 failure mode)', () => {
    it('yields all transport infos for a given arn', async () => {
      const mgr = makeManager();
      await mgr.createProducerTransport({ roomId: 'arn-multi' });
      await mgr.createConsumerTransport({ roomId: 'arn-multi' });
      const infos = [...mgr.transportsForArn('arn-multi')];
      assert.strictEqual(infos.length, 2, 'should yield both producer and consumer transport');
    });

    it('yields correct types for a mixed-arn scenario', async () => {
      const mgr = makeManager();
      await mgr.createProducerTransport({ roomId: 'arn-typed' });
      await mgr.createConsumerTransport({ roomId: 'arn-typed' });
      const types = new Set([...mgr.transportsForArn('arn-typed')].map(i => i.type));
      assert.ok(types.has('producer'));
      assert.ok(types.has('consumer'));
    });

    it('returns empty iterator for unknown arn', () => {
      const mgr = makeManager();
      const infos = [...mgr.transportsForArn('nonexistent-arn')];
      assert.strictEqual(infos.length, 0);
    });

    it('returns empty iterator for null / undefined arn', () => {
      const mgr = makeManager();
      assert.strictEqual([...mgr.transportsForArn(null)].length, 0);
      assert.strictEqual([...mgr.transportsForArn(undefined)].length, 0);
    });

    it('stops yielding an arn after its transport is closed (index stays consistent)', async () => {
      const mgr = makeManager();
      const result = await mgr.createProducerTransport({ roomId: 'arn-close-idx' });
      // Close via manager so _unindexTransportByArn runs
      await mgr.closeTransport(result.id);
      const infos = [...mgr.transportsForArn('arn-close-idx')];
      assert.strictEqual(infos.length, 0, 'secondary index must not reference closed transport');
    });

    it('hasTransportForArn returns true when transports exist, false after close', async () => {
      const mgr = makeManager();
      const result = await mgr.createProducerTransport({ roomId: 'arn-has' });
      assert.strictEqual(mgr.hasTransportForArn('arn-has'), true);
      await mgr.closeTransport(result.id);
      assert.strictEqual(mgr.hasTransportForArn('arn-has'), false);
    });

    it('isolates arns — transports for arn-A not returned for arn-B', async () => {
      const mgr = makeManager();
      await mgr.createProducerTransport({ roomId: 'arn-A' });
      await mgr.createProducerTransport({ roomId: 'arn-B' });
      const forA = [...mgr.transportsForArn('arn-A')];
      assert.strictEqual(forA.length, 1);
      assert.strictEqual(forA[0].roomId, 'arn-A');
    });
  });

  // ── MAX_TRANSPORTS_PER_POD admission cap ─────────────────────────────────────

  describe('MAX_TRANSPORTS_PER_POD admission cap', () => {
    // MAX_TRANSPORTS_PER_POD=5 set at top of file

    it('allows transports below the cap', async () => {
      const mgr = makeManager();
      for (let i = 0; i < 5; i++) {
        // Close each immediately to keep count low — we're testing the boundary
        const r = await mgr.createProducerTransport({ roomId: `arn-cap-${i}` });
        await mgr.closeTransport(r.id);
      }
      // Should not have thrown
    });

    it('throws POD_AT_CAPACITY when at 100% capacity', async () => {
      const mgr = makeManager();
      // Fill to cap (5)
      const handles = [];
      for (let i = 0; i < 5; i++) {
        handles.push(await mgr.createProducerTransport({ roomId: `arn-full-${i}` }));
      }
      // The 6th must be rejected
      await assert.rejects(
        () => mgr.createProducerTransport({}),
        (err) => {
          assert.strictEqual(err.code, 'POD_AT_CAPACITY');
          return true;
        },
      );
      // Cleanup
      for (const h of handles) await mgr.closeTransport(h.id);
    });

    it('POD_AT_CAPACITY is also raised on createConsumerTransport', async () => {
      const mgr = makeManager();
      const handles = [];
      for (let i = 0; i < 5; i++) {
        handles.push(await mgr.createProducerTransport({ roomId: `arn-full2-${i}` }));
      }
      await assert.rejects(
        () => mgr.createConsumerTransport({}),
        (err) => err.code === 'POD_AT_CAPACITY',
      );
      for (const h of handles) await mgr.closeTransport(h.id);
    });
  });

  // ── ICE_CONSENT_TIMEOUT_S wiring ─────────────────────────────────────────────

  describe('ICE_CONSENT_TIMEOUT_S wiring', () => {
    it('iceConsentTimeout on consumer transport matches ICE_CONSENT_TIMEOUT_S env', async () => {
      let capturedOpts = null;
      const router = {
        id: 'r1',
        createWebRtcTransport: async (opts) => {
          capturedOpts = opts;
          return makeFakeTransport();
        },
        canConsume: () => true,
      };
      const mgr = makeManager(router);
      await mgr.createConsumerTransport({});
      // ICE_CONSENT_TIMEOUT_S=10 set at top of file
      assert.strictEqual(capturedOpts.iceConsentTimeout, 10);
    });
  });

  // ── getGlobalStats / count helpers ────────────────────────────────────────────

  describe('getGlobalStats and count helpers', () => {
    it('getTransportCount returns current WebRTC transport count', async () => {
      const mgr = makeManager();
      assert.strictEqual(mgr.getTransportCount(), 0);
      await mgr.createProducerTransport({});
      assert.strictEqual(mgr.getTransportCount(), 1);
    });

    it('getPipeTransportCount returns current pipe transport count', async () => {
      const mgr = makeManager();
      assert.strictEqual(mgr.getPipeTransportCount(), 0);
      await mgr.createPipeTransport({});
      assert.strictEqual(mgr.getPipeTransportCount(), 1);
    });

    it('getGlobalStats shape contains expected fields', async () => {
      const mgr = makeManager();
      await mgr.createProducerTransport({ roomId: 'arn-stats' });
      await mgr.createConsumerTransport({ roomId: 'arn-stats' });
      const stats = mgr.getGlobalStats();
      assert.strictEqual(stats.totalWebRtcTransports, 2);
      assert.strictEqual(stats.totalPipeTransports, 0);
      assert.strictEqual(stats.producerTransports, 1);
      assert.strictEqual(stats.consumerTransports, 1);
      assert.ok(typeof stats.transportsByRoom === 'object');
      assert.ok(typeof stats.transportsByParticipant === 'object');
    });

    it('getGlobalStats.transportsByRoom groups by roomId', async () => {
      const mgr = makeManager();
      await mgr.createProducerTransport({ roomId: 'room-A' });
      await mgr.createConsumerTransport({ roomId: 'room-A' });
      await mgr.createProducerTransport({ roomId: 'room-B' });
      const stats = mgr.getGlobalStats();
      assert.strictEqual(stats.transportsByRoom['room-A'].length, 2);
      assert.strictEqual(stats.transportsByRoom['room-B'].length, 1);
    });
  });

  // ── closeAll ────────────────────────────────────────────────────────────────

  describe('closeAll', () => {
    it('closes all WebRTC and pipe transports and clears maps', async () => {
      const mgr = makeManager();
      await mgr.createProducerTransport({ roomId: 'arn-closeall' });
      await mgr.createConsumerTransport({ roomId: 'arn-closeall' });
      await mgr.createPipeTransport({});
      const total = mgr.closeAll();
      assert.strictEqual(total, 3);
      assert.strictEqual(mgr.transports.size, 0);
      assert.strictEqual(mgr.pipeTransports.size, 0);
    });

    it('is idempotent on an empty manager', () => {
      const mgr = makeManager();
      assert.doesNotThrow(() => mgr.closeAll());
      assert.strictEqual(mgr.closeAll(), 0);
    });
  });

  // ── cleanup ─────────────────────────────────────────────────────────────────

  describe('cleanup', () => {
    it('clears all transports and pipe transports', async () => {
      const mgr = makeManager();
      await mgr.createProducerTransport({});
      await mgr.createPipeTransport({});
      await mgr.cleanup();
      assert.strictEqual(mgr.transports.size, 0);
      assert.strictEqual(mgr.pipeTransports.size, 0);
    });
  });

  // ── getRoomTransports / getParticipantTransports ──────────────────────────────

  describe('getRoomTransports and getParticipantTransports', () => {
    it('getRoomTransports returns only transports for the given room', async () => {
      const mgr = makeManager();
      await mgr.createProducerTransport({ roomId: 'room1', participantId: 'pA' });
      await mgr.createConsumerTransport({ roomId: 'room1', participantId: 'pB' });
      await mgr.createProducerTransport({ roomId: 'room2', participantId: 'pC' });
      const room1 = mgr.getRoomTransports('room1');
      assert.strictEqual(room1.length, 2);
      assert.ok(room1.every(t => t.roomId === 'room1'));
    });

    it('getParticipantTransports returns only transports for the given participant', async () => {
      const mgr = makeManager();
      await mgr.createProducerTransport({ roomId: 'room1', participantId: 'p-alpha' });
      await mgr.createConsumerTransport({ roomId: 'room1', participantId: 'p-alpha' });
      await mgr.createProducerTransport({ roomId: 'room1', participantId: 'p-beta' });
      const alpha = mgr.getParticipantTransports('p-alpha');
      assert.strictEqual(alpha.length, 2);
      assert.ok(alpha.every(t => t.participantId === 'p-alpha'));
    });
  });

});
