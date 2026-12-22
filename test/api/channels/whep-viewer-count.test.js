'use strict';
/**
 * WHEP viewer-count lifecycle — src/api/channels/whep.js × src/services/ViewerTracker.js
 *
 * `addViewer` used to have exactly one caller: the HLS manifest poll. A WHEP
 * audience was therefore structurally uncounted, so a viewer surface running
 * mode="realtime" reported the HLS number — zero, for a pure-WHEP broadcast.
 * Same failure class as the confident zero the /viewers endpoint just stopped
 * returning: a number that looks measured and is not.
 *
 * The happy path is the easy half. What these cover is the client that
 * VANISHES — DTLS drops, ICE consent times out, the pod reaps the transport —
 * because a join that counts and a leave that does not is a count that can
 * only grow.
 *
 * Runs as a plain node script: `node test/api/channels/whep-viewer-count.test.js`
 */

const assert = require('assert');
const { EventEmitter } = require('events');

// ── require.cache stubs before loading whep.js (mirrors whep.test.js) ─────────

require.cache[require.resolve('../../../src/cluster/lifecycle')] = {
  id: require.resolve('../../../src/cluster/lifecycle'),
  filename: require.resolve('../../../src/cluster/lifecycle'),
  loaded: true,
  exports: { isDraining: () => false },
};

require.cache[require.resolve('../../../src/auth/bearerAuth')] = {
  id: require.resolve('../../../src/auth/bearerAuth'),
  filename: require.resolve('../../../src/auth/bearerAuth'),
  loaded: true,
  exports: () => () => (req, res, next) => next(),
};

require.cache[require.resolve('../../../src/config/flags')] = {
  id: require.resolve('../../../src/config/flags'),
  filename: require.resolve('../../../src/config/flags'),
  loaded: true,
  exports: { WHEP_REQUIRE_AUTH: false },
};

const fakeParsed = { media: [{ type: 'audio', mid: 0 }, { type: 'video', mid: 1 }] };
require.cache[require.resolve('../../../src/whip/sdpUtils')] = {
  id: require.resolve('../../../src/whip/sdpUtils'),
  filename: require.resolve('../../../src/whip/sdpUtils'),
  loaded: true,
  exports: {
    parseOffer: () => ({ parsed: fakeParsed, dtlsParameters: { fingerprints: [], role: 'auto' } }),
    buildAnswer: () => 'v=0\r\no=- 0 0 IN IP4 0.0.0.0\r\na=recvonly\r\n',
  },
};

const whepFactory = require('../../../src/api/channels/whep');
const ViewerTracker = require('../../../src/services/ViewerTracker');
const QuotaEnforcer = require('../../../src/services/quotaEnforcer');
const { fakeQuotaRedis } = require('../../helpers/fake-quota-redis');

const ARN = 'arn:test:channel';

// ── Mock Redis (node-redis v4 sorted-set shape, incl. multi) ──────────────────

function mockRedis() {
  const zsets = new Map();
  const materialize = (k) => { if (!zsets.has(k)) zsets.set(k, new Map()); return zsets.get(k); };
  const peek = (k) => zsets.get(k) || new Map();
  const self = {
    _zsets: zsets,
    async zAdd(key, { score, value }) { materialize(key).set(value, score); return 1; },
    async zRem(key, value) { return peek(key).delete(value) ? 1 : 0; },
    async zCard(key) { return peek(key).size; },
    async zRemRangeByScore(key, min, max) {
      const s = peek(key);
      let n = 0;
      for (const [m, score] of [...s]) if (score >= min && score <= max) { s.delete(m); n++; }
      return n;
    },
    async expire() { return 1; },
    async del(key) { zsets.delete(key); return 1; },
    async *scanIterator({ MATCH }) {
      const prefix = MATCH.replace(/\*$/, '');
      for (const k of [...zsets.keys()]) if (k.startsWith(prefix)) yield k;
    },
    multi() {
      const ops = [];
      const chain = {
        zAdd(k, v) { ops.push(() => self.zAdd(k, v)); return chain; },
        zRem(k, v) { ops.push(() => self.zRem(k, v)); return chain; },
        zCard(k) { ops.push(() => self.zCard(k)); return chain; },
        zRemRangeByScore(k, a, b) { ops.push(() => self.zRemRangeByScore(k, a, b)); return chain; },
        expire(k, t) { ops.push(() => self.expire(k, t)); return chain; },
        del(k) { ops.push(() => self.del(k)); return chain; },
        async exec() { const out = []; for (const op of ops) out.push(await op()); return out; },
      };
      return chain;
    },
  };
  return self;
}

// ── Test doubles ──────────────────────────────────────────────────────────────

function makeRes() {
  return {
    statusCode: 200, body: null, _headers: {}, _contentType: null,
    status(c) { this.statusCode = c; return this; },
    json(o)   { this.body = o; return this; },
    set(k, v) { this._headers[k] = v; return this; },
    type(t)   { this._contentType = t; return this; },
    send(s)   { this.body = s; return this; },
  };
}

const makeReq = () => ({ params: { arn: encodeURIComponent(ARN) }, body: 'v=0\r\n', headers: {} });

/**
 * A transport whose observer is a REAL emitter, so a test can reproduce every
 * way a WHEP session actually ends:
 *   - `close()`            — what DELETE /:arn/whep/:id and TransportManager's
 *                            ICE-consent auto-cleanup both ultimately call
 *   - observer 'close'     — router/worker shutdown, closeRoomTransports
 *   - 'dtlsstatechange'    — the peer's DTLS going away under us
 * The stub in whep.test.js swallows listeners (`on: () => {}`), which is why
 * no existing test could ever have caught a missing decrement.
 */
function makeTransport(id) {
  const observer = new EventEmitter();
  const transport = {
    id,
    observer,
    dtlsState: 'new',
    closed: false,
    close() {
      if (this.closed) return;
      this.closed = true;
      this.dtlsState = 'closed';
      observer.emit('close');
    },
  };
  return transport;
}

let transportSeq = 0;
function makeDeps(viewerTracker, { addThrows = false } = {}) {
  const room = {
    participants: new Map([
      ['p1', {
        producers: new Map([
          ['prod-audio', { kind: 'audio', id: 'prod-audio' }],
          ['prod-video', { kind: 'video', id: 'prod-video' }],
        ]),
      }],
    ]),
  };
  const transports = new Map();
  const created = [];
  const tracker = addThrows
    ? { addViewer: async () => { throw new Error('redis down'); }, removeViewer: async () => {} }
    : viewerTracker;

  return {
    created,
    channelStore: { get: async () => ({ arn: ARN }) },
    roomManager: { getRoom: () => room },
    router: { rtpCapabilities: {} },
    viewerTracker: tracker,
    transportManager: {
      transports,
      createConsumerTransport: async () => {
        const transport = makeTransport(`consumer-transport-${++transportSeq}`);
        const tInfo = { id: transport.id, ip: '10.0.0.1', port: 5000 + transportSeq, transport };
        // Mirror TransportManager: the map entry is a DIFFERENT object from
        // the returned tInfo, and the entry is auto-evicted on observer close.
        transports.set(transport.id, { transport, type: 'consumer', roomId: ARN });
        transport.observer.once('close', () => transports.delete(transport.id));
        created.push(tInfo);
        return tInfo;
      },
      connectTransport: async () => {},
      canConsume: () => true,
      createConsumer: async (transportId, { producerId }) => ({
        consumer: {
          id: `c-${producerId}`,
          kind: producerId.includes('video') ? 'video' : 'audio',
          rtpParameters: { codecs: [], headerExtensions: [], encodings: [], rtcp: {} },
          requestKeyFrame: () => {},
          getStats: async () => [],
        },
      }),
      getProducer: (producerId) => ({ id: producerId, closed: false }),
      getTransportForProducer: () => null,
    },
  };
}

/** POST a WHEP offer and wait for the (fire-and-forget) viewer announcement. */
async function join(deps) {
  const handler = whepFactory(deps)[1];
  const res = makeRes();
  await handler(makeReq(), res);
  const tInfo = deps.created[deps.created.length - 1];
  if (tInfo && tInfo._viewerAdd) await tInfo._viewerAdd;
  return { res, tInfo };
}

/** Let the removal chained onto cleanupSession settle. */
const settle = () => new Promise((r) => setImmediate(() => setImmediate(r)));

// ── Runner ────────────────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function test(name, fn) {
  try { await fn(); console.log(`  ok - ${name}`); passed++; }
  catch (err) { console.error(`  FAIL - ${name}: ${err.stack}`); failed++; }
}

async function main() {
  console.log('whep.js — WHEP viewer lifecycle');

  await test('a WHEP join counts as a realtime viewer', async () => {
    const tracker = new ViewerTracker({ redis: mockRedis() });
    const deps = makeDeps(tracker);
    const { res } = await join(deps);

    assert.strictEqual(res.statusCode, 201);
    assert.strictEqual(await tracker.getViewerCount(ARN), 1, 'the audience is one');
    const byKind = await tracker.getViewerCountsByKind(ARN);
    assert.deepStrictEqual(byKind, { total: 1, whep: 1, hls: 0 },
      'counted on the realtime transport, not the HLS one');
  });

  await test('the viewer is keyed by transport id, so the tracker can name them', async () => {
    const tracker = new ViewerTracker({ redis: mockRedis() });
    const deps = makeDeps(tracker);
    const { tInfo } = await join(deps);
    assert.strictEqual(tInfo._viewerId, tInfo.id);
    assert.ok(tracker.localViewers.get(ARN).has(tInfo.id),
      'connection-backed, so this node speaks for it on every refresh tick');
  });

  await test('DELETE /whep decrements — the teardown closes the transport', async () => {
    const tracker = new ViewerTracker({ redis: mockRedis() });
    const deps = makeDeps(tracker);
    const { tInfo } = await join(deps);
    assert.strictEqual(await tracker.getViewerCount(ARN), 1);

    // What index.js's DELETE handler actually reaches: the map ENTRY, which
    // does NOT carry _cleanupSession (that lives on the handler's tInfo), so
    // the else-branch runs and closes the transport. Cleanup arrives via the
    // observer. If the decrement had been wired to the DELETE route instead
    // of to cleanupSession, this is where it would silently miss.
    const entry = deps.transportManager.transports.get(tInfo.id);
    assert.ok(entry, 'transport is registered');
    assert.strictEqual(typeof entry._cleanupSession, 'undefined',
      'the map entry is a different object from tInfo — do not wire cleanup to it');
    entry.transport.close();
    await settle();

    assert.strictEqual(await tracker.getViewerCount(ARN), 0, 'the room emptied');
    assert.strictEqual(tracker.localViewers.size, 0, 'and nothing is left to re-assert');
  });

  await test('a client that vanishes is reaped: DTLS failure decrements', async () => {
    // No DELETE ever arrives — the laptop lid closed. The transport's DTLS
    // state flips and whep.js drives cleanup off the observer.
    const tracker = new ViewerTracker({ redis: mockRedis() });
    const deps = makeDeps(tracker);
    const { tInfo } = await join(deps);
    assert.strictEqual(await tracker.getViewerCount(ARN), 1);

    tInfo.transport.observer.emit('dtlsstatechange', 'failed');
    await settle();

    assert.strictEqual(await tracker.getViewerCount(ARN), 0, 'a dead peer is not an audience');
  });

  await test('a client that vanishes is reaped: ICE-consent auto-close decrements', async () => {
    // TransportManager._attachAutoCleanup calls transport.close() after the
    // consent grace timer. That path never touches dtlsstatechange, so the
    // observer-close listener is the only thing standing between it and a
    // count that only grows.
    const tracker = new ViewerTracker({ redis: mockRedis() });
    const deps = makeDeps(tracker);
    const { tInfo } = await join(deps);

    tInfo.transport.close();
    await settle();

    assert.strictEqual(await tracker.getViewerCount(ARN), 0);
  });

  await test('cleanup is idempotent across stacked teardown routes', async () => {
    // Real teardowns fire more than one of these: dtls flips, the auto-close
    // fires, the DELETE lands late. A second decrement must not push a
    // co-viewer's count off the bottom.
    const tracker = new ViewerTracker({ redis: mockRedis() });
    const depsA = makeDeps(tracker);
    const { tInfo: a } = await join(depsA);
    const depsB = makeDeps(tracker);
    const { tInfo: b } = await join(depsB);
    assert.strictEqual(await tracker.getViewerCount(ARN), 2);

    a.transport.observer.emit('dtlsstatechange', 'failed');
    a.transport.close();
    a.transport.observer.emit('close');
    await settle();

    assert.strictEqual(await tracker.getViewerCount(ARN), 1, 'only the one who left, left');
    assert.strictEqual((await tracker.getViewerCountsByKind(ARN)).whep, 1);
    assert.ok(tracker.localViewers.get(ARN).has(b.id));
  });

  await test('two WHEP sessions are two viewers; re-announcing one is not a third', async () => {
    const tracker = new ViewerTracker({ redis: mockRedis() });
    const depsA = makeDeps(tracker);
    const depsB = makeDeps(tracker);
    const { tInfo: a } = await join(depsA);
    const { tInfo: b } = await join(depsB);
    assert.notStrictEqual(a.id, b.id);
    assert.strictEqual(await tracker.getViewerCount(ARN), 2,
      'two open transports are two streams, even from one person');

    // The refresh loop re-asserts both every tick. Presence is a score, not a
    // body — a heartbeat must never add a viewer.
    await tracker.refreshTTLs();
    await tracker.refreshTTLs();
    assert.strictEqual(await tracker.getViewerCount(ARN), 2, 'heartbeats are idempotent');
    assert.strictEqual((await tracker.getViewerCountsByKind(ARN)).whep, 2,
      'and idempotent in the per-transport breakdown too');
  });

  await test('a WHEP and an HLS viewer are both counted, and told apart', async () => {
    const tracker = new ViewerTracker({ redis: mockRedis() });
    const deps = makeDeps(tracker);
    await join(deps);
    await tracker.addViewer(ARN, 'hls-session-1', 'hls');

    assert.strictEqual(await tracker.getViewerCount(ARN), 2);
    const byKind = await tracker.getViewerCountsByKind(ARN);
    assert.deepStrictEqual(byKind, { total: 2, whep: 1, hls: 1 });
  });

  // ── per-channel quota entry ───────────────────────────────────────────────

  await test('DELETE releases exactly this viewer from the quota', async () => {
    const quotaEnforcer = new QuotaEnforcer({ redisMesh: fakeQuotaRedis() });
    const deps = { ...makeDeps(new ViewerTracker({ redis: mockRedis() })), quotaEnforcer };
    const { tInfo } = await join(deps);
    await join(deps);
    assert.strictEqual(await quotaEnforcer._countViewers(ARN), 2);
    tInfo.transport.close();
    await quotaEnforcer.decrementViewers(ARN, { viewer: tInfo.id }); // the DELETE route's own release
    await settle();
    assert.strictEqual(await quotaEnforcer._countViewers(ARN), 1);
    quotaEnforcer.stop();
  });

  await test('a transport that closes while the admission is in flight is not counted', async () => {
    const quotaEnforcer = new QuotaEnforcer({ redisMesh: fakeQuotaRedis() });
    const tracker = new ViewerTracker({ redis: mockRedis() });
    const deps = { ...makeDeps(tracker), quotaEnforcer };
    const admit = quotaEnforcer.incrementViewers.bind(quotaEnforcer);
    quotaEnforcer.incrementViewers = async (...args) => {
      const n = await admit(...args);
      deps.created[0].transport.close();
      return n;
    };
    const { res } = await join(deps);
    await settle();
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(await quotaEnforcer._countViewers(ARN), 0);
    assert.strictEqual(quotaEnforcer._heldViewers.size, 0, 'and not renewed');
    assert.strictEqual(await tracker.getViewerCount(ARN), 0);
  });

  await test('a counting failure does not cost the viewer their stream', async () => {
    // Counting is telemetry. Redis being down must not turn a playable stream
    // into a 500.
    const deps = makeDeps(null, { addThrows: true });
    const { res, tInfo } = await join(deps);
    assert.strictEqual(res.statusCode, 201, 'still served');
    assert.ok(typeof res.body === 'string' && res.body.includes('sendonly'));
    tInfo.transport.close();
    await settle();
  });

  await test('no viewerTracker wired at all is not an error', async () => {
    const deps = makeDeps(undefined);
    delete deps.viewerTracker;
    const { res, tInfo } = await join(deps);
    assert.strictEqual(res.statusCode, 201);
    tInfo.transport.close();
    await settle();
  });

  if (failed > 0) {
    console.error(`\n${passed} passed, ${failed} FAILED`);
    process.exit(1);
  }
  console.log(`\n${passed} passed`);
  // whep.js's 30s sustained-PLI loops and the tracker's TTL refresh timer
  // keep the event loop alive for another ~60s after the last assertion.
  process.exit(0);
}

main().catch((err) => { console.error(err); process.exit(1); });
