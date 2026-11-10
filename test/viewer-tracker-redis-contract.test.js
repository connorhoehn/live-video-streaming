'use strict';
/**
 * Unit tests for src/services/ViewerTracker.js.
 *
 * The class had a full API and, until now, no callers at all: nothing ever
 * announced a viewer, so "N watching" was structurally 0 on every channel.
 * These cover the two things that made it unusable once wired up —
 *   - it was handed a RedisMeshState wrapper and called raw client methods
 *     on it, so every operation threw "this.redis.get is not a function"
 *   - presence was an INCR counter beside per-viewer keys with independent
 *     TTLs, so a repeated announcement double-counted and an expiry never
 *     decremented
 * plus the ordinary add / heartbeat / leave / expiry behaviour.
 */

const assert = require('assert');
const ViewerTracker = require('../src/services/ViewerTracker');

// ── Mock Redis (node-redis v4 sorted-set shape) ───────────────────────────────

function mockClient() {
  const zsets = new Map(); // key -> Map<member, score>
  // Writes create the key; reads do not — real Redis does not materialise a
  // key on ZCARD or ZREMRANGEBYSCORE, and a mock that does would hide the
  // "last viewer out leaves nothing behind" behaviour under test.
  const get = (k) => { if (!zsets.has(k)) zsets.set(k, new Map()); return zsets.get(k); };
  const peek = (k) => zsets.get(k) || new Map();
  return {
    _zsets: zsets,
    async zAdd(key, { score, value }) { get(key).set(value, score); },
    async zRem(key, value) { peek(key).delete(value); },
    async zCard(key) { return peek(key).size; },
    async zRemRangeByScore(key, min, max) {
      const s = peek(key);
      for (const [m, score] of [...s]) if (score >= min && score <= max) s.delete(m);
    },
    async expire() { return 1; },
    async del(key) { zsets.delete(key); },
    async *scanIterator({ MATCH }) {
      const prefix = MATCH.replace(/\*$/, '');
      for (const k of zsets.keys()) if (k.startsWith(prefix)) yield k;
    },
    multi() {
      const ops = [];
      const self = this;
      const chain = {
        zAdd(k, v) { ops.push(() => self.zAdd(k, v)); return chain; },
        zRem(k, v) { ops.push(() => self.zRem(k, v)); return chain; },
        del(k) { ops.push(() => self.del(k)); return chain; },
        expire(k, t) { ops.push(() => self.expire(k, t)); return chain; },
        zRemRangeByScore(k, a, b) { ops.push(() => self.zRemRangeByScore(k, a, b)); return chain; },
        zCard(k) { ops.push(() => self.zCard(k)); return chain; },
        async exec() { const out = []; for (const op of ops) out.push(await op()); return out; },
      };
      return chain;
    },
  };
}

const ARN = 'arn:local:ivs:channel/abc';

async function run() {
  // ── The wrapper app.js actually passes ─────────────────────────────────────
  {
    // RedisMeshState is a domain object — registerStream/getActiveStreams and
    // no `get` or `zAdd` on it — that holds the real client on `.client`.
    const client = mockClient();
    const wrapper = { registerStream() {}, getActiveStreams() {}, client };
    const t = new ViewerTracker({ redis: wrapper });
    await t.addViewer(ARN, 'v1', 'hls');
    assert.strictEqual(await t.getViewerCount(ARN), 1, 'unwraps RedisMeshState');
  }

  // ── No Redis at all is UNKNOWN, not zero — and still not a throw ──────────
  //
  // A quiet zero was the old contract and it was a lie: it reports a measured
  // empty house for a channel nobody counted. That exact shape already shipped
  // here — the tracker was handed a wrapper instead of a client, every call
  // threw, and "N watching" read 0 everywhere while people were watching.
  // `null` is the answer that cannot be mistaken for a measurement.
  {
    const t = new ViewerTracker({ redis: null });
    await t.addViewer(ARN, 'v1');
    assert.strictEqual(await t.getViewerCount(ARN), null);
    assert.deepStrictEqual([...(await t.getAllViewerCounts())], []);
  }

  // ── A read that throws is also unknown, not zero ──────────────────────────
  {
    const t = new ViewerTracker({ redis: { zCard: async () => { throw new Error('redis down'); },
                                           zAdd: async () => {}, zRem: async () => {},
                                           zRemRangeByScore: async () => {} } });
    assert.strictEqual(await t.getViewerCount(ARN), null, 'a failed read is not an empty room');
  }

  // ── Announcing twice is one viewer ────────────────────────────────────────
  {
    // An HLS player re-fetches its manifest every few seconds; that poll IS
    // the heartbeat, and it must not add a body each time.
    const t = new ViewerTracker({ redis: mockClient() });
    await t.addViewer(ARN, 'v1', 'hls');
    await t.addViewer(ARN, 'v1', 'hls');
    await t.addViewer(ARN, 'v1', 'hls');
    assert.strictEqual(await t.getViewerCount(ARN), 1, 'repeat announcements are one viewer');

    await t.addViewer(ARN, 'v2', 'hls');
    assert.strictEqual(await t.getViewerCount(ARN), 2);
  }

  // ── Leaving decrements; the last one out removes the key ──────────────────
  {
    const client = mockClient();
    const t = new ViewerTracker({ redis: client });
    await t.addViewer(ARN, 'v1');
    await t.addViewer(ARN, 'v2');
    await t.removeViewer(ARN, 'v1');
    assert.strictEqual(await t.getViewerCount(ARN), 1);
    await t.removeViewer(ARN, 'v2');
    assert.strictEqual(await t.getViewerCount(ARN), 0);
    assert.ok(!client._zsets.has('viewers:z:' + ARN), 'empty channel leaves no key');
  }

  // ── A viewer who stops watching ages out on their own ─────────────────────
  {
    const client = mockClient();
    const t = new ViewerTracker({ redis: client, ttlSeconds: 60 });
    await t.addViewer(ARN, 'gone');
    await t.addViewer(ARN, 'here');
    // Backdate one heartbeat past the window.
    client._zsets.get('viewers:z:' + ARN).set('gone', Date.now() - 61_000);
    assert.strictEqual(await t.getViewerCount(ARN), 1, 'stale viewer pruned on read');
  }

  // ── The heartbeat keeps a watching viewer alive ───────────────────────────
  {
    const client = mockClient();
    const t = new ViewerTracker({ redis: client, ttlSeconds: 60 });
    await t.addViewer(ARN, 'v1');
    client._zsets.get('viewers:z:' + ARN).set('v1', Date.now() - 59_000);
    await t.refreshTTLs();
    assert.strictEqual(await t.getViewerCount(ARN), 1, 'refresh re-asserts presence');
  }

  // ── Counts across channels, pruned the same way ───────────────────────────
  {
    const client = mockClient();
    const t = new ViewerTracker({ redis: client, ttlSeconds: 60 });
    await t.addViewer(ARN, 'v1');
    await t.addViewer(ARN + '2', 'v2');
    await t.addViewer(ARN + '2', 'v3');
    const all = await t.getAllViewerCounts();
    assert.strictEqual(all.get(ARN), 1);
    assert.strictEqual(all.get(ARN + '2'), 2);
  }

  // ── Removing someone who was never there changes nothing ──────────────────
  {
    const t = new ViewerTracker({ redis: mockClient() });
    for (const id of ['v1', 'v2', 'v3']) await t.addViewer(ARN, id);
    await t.removeViewer(ARN, 'never-here');
    assert.strictEqual(await t.getViewerCount(ARN), 3, 'no-op for an unknown viewer');
  }

  // ── HLS viewers stay OUT of the refresh loop ──────────────────────────────
  {
    // There is no close event for an HLS viewer, so removeViewer is never
    // called for one — and if the refresh loop re-asserted them, everyone who
    // ever watched would be resurrected on every tick and the count could
    // only go up.
    const client = mockClient();
    const t = new ViewerTracker({ redis: client, ttlSeconds: 60 });
    await t.addViewer(ARN, 'hls-1', 'hls');
    assert.ok(!t.localViewers.has(ARN), 'hls viewer is not cached locally');

    client._zsets.get('viewers:z:' + ARN).set('hls-1', Date.now() - 61_000);
    await t.refreshTTLs();
    assert.strictEqual(await t.getViewerCount(ARN), 0, 'a departed hls viewer stays gone');
  }

  // ── whep viewers ARE re-asserted: this node holds their transport ─────────
  {
    const client = mockClient();
    const t = new ViewerTracker({ redis: client, ttlSeconds: 60 });
    await t.addViewer(ARN, 'peer-1', 'whep');
    assert.ok(t.localViewers.get(ARN).has('peer-1'), 'whep viewer is cached locally');
    client._zsets.get('viewers:z:' + ARN).set('peer-1', Date.now() - 61_000);
    await t.refreshTTLs();
    assert.strictEqual(await t.getViewerCount(ARN), 1, 'still connected, so still counted');
  }

  // ── The refresh loop starts once and stops cleanly ───────────────────────
  {
    const t = new ViewerTracker({ redis: mockClient() });
    t.startTTLRefresh(10_000);
    const handle = t._ttlInterval;
    assert.ok(handle, 'interval armed');
    t.startTTLRefresh(10_000);
    assert.strictEqual(t._ttlInterval, handle, 'starting twice does not arm a second loop');
    t.stopTTLRefresh();
    assert.strictEqual(t._ttlInterval, null, 'stopped');
  }

  // ── Shutdown withdraws this node's viewers ───────────────────────────────
  {
    const client = mockClient();
    const t = new ViewerTracker({ redis: client });
    await t.addViewer(ARN, 'peer-1', 'whep');
    await t.addViewer(ARN, 'peer-2', 'whep');
    await t.shutdown();
    assert.strictEqual(await t.getViewerCount(ARN), 0, 'viewers withdrawn on shutdown');
    assert.strictEqual(t.localViewers.size, 0, 'local cache cleared');
    assert.ok(!t._ttlInterval, 'refresh loop not running');
  }

  // ── The heartbeat arms itself for a connection-backed viewer ─────────────
  {
    // Nothing in app.js ever called startTTLRefresh. That was survivable while
    // the only caller was the HLS manifest poll — the poll IS the heartbeat —
    // but a WHEP viewer opens a transport and goes quiet, so with ttlSeconds
    // at 60 they aged out of their own broadcast after a minute.
    const t = new ViewerTracker({ redis: mockClient(), ttlSeconds: 60 });
    assert.ok(!t._ttlInterval, 'no timer before anyone is watching');
    assert.strictEqual(t.refreshIntervalMs, 20000, 'three heartbeats per TTL window');

    await t.addViewer(ARN, 'hls-1', 'hls');
    assert.ok(!t._ttlInterval, 'an hls viewer needs no heartbeat from us');

    await t.addViewer(ARN, 'peer-1', 'whep');
    assert.ok(t._ttlInterval, 'a whep viewer does');

    // ...and it stands down once nobody is left to speak for.
    await t.removeViewer(ARN, 'peer-1', 'whep');
    await t.refreshTTLs();
    assert.strictEqual(t._ttlInterval, null, 'no viewers, no timer');
    t.stopTTLRefresh();
  }

  // ── The two transports are counted apart ─────────────────────────────────
  {
    // A viewer surface running mode="realtime" over a pure-WHEP broadcast used
    // to read the HLS number, which is 0 — indistinguishable from an empty
    // house. The union alone cannot tell those apart; the breakdown can.
    const t = new ViewerTracker({ redis: mockClient() });
    await t.addViewer(ARN, 'peer-1', 'whep');
    await t.addViewer(ARN, 'peer-2', 'whep');
    await t.addViewer(ARN, 'hls-1', 'hls');

    assert.strictEqual(await t.getViewerCount(ARN), 3, 'union is still the headline number');
    assert.deepStrictEqual(await t.getViewerCountsByKind(ARN), { total: 3, whep: 2, hls: 1 });

    // A WHEP viewer leaving must not touch the HLS tally.
    await t.removeViewer(ARN, 'peer-1', 'whep');
    assert.deepStrictEqual(await t.getViewerCountsByKind(ARN), { total: 2, whep: 1, hls: 1 });

    // ...and a caller that has forgotten the kind still withdraws them.
    await t.removeViewer(ARN, 'peer-2');
    assert.deepStrictEqual(await t.getViewerCountsByKind(ARN), { total: 1, whep: 0, hls: 1 });
  }

  // ── A stale whep entry ages out of the breakdown too ─────────────────────
  {
    // The per-kind set is pruned with the same cutoff as the union, so a
    // breakdown can never sum to more than the total it is breaking down.
    const client = mockClient();
    const t = new ViewerTracker({ redis: client, ttlSeconds: 60 });
    await t.addViewer(ARN, 'peer-1', 'whep');
    t.localViewers.clear(); // simulate the holding node going away
    client._zsets.get('viewers:z:' + ARN).set('peer-1', Date.now() - 61_000);
    client._zsets.get('viewers:k:whep:' + ARN).set('peer-1', Date.now() - 61_000);

    assert.deepStrictEqual(await t.getViewerCountsByKind(ARN), { total: 0, whep: 0, hls: 0 });
  }

  // ── An unmeasurable breakdown is null, never a confident zero ────────────
  {
    const t = new ViewerTracker({ redis: null });
    assert.strictEqual(await t.getViewerCountsByKind(ARN), null);
  }

  // ── The last viewer out leaves no per-kind key behind ────────────────────
  {
    const client = mockClient();
    const t = new ViewerTracker({ redis: client });
    await t.addViewer(ARN, 'peer-1', 'whep');
    await t.removeViewer(ARN, 'peer-1', 'whep');
    assert.ok(!client._zsets.has('viewers:z:' + ARN), 'union key gone');
    assert.ok(!client._zsets.has('viewers:k:whep:' + ARN), 'per-kind key gone with it');
  }

  // ── Nothing recorded yet ─────────────────────────────────────────────────
  {
    const t = new ViewerTracker({ redis: mockClient() });
    assert.strictEqual(await t.getViewerCount(ARN), 0);
    assert.deepStrictEqual(await t.getViewerCountsByKind(ARN), { total: 0, whep: 0, hls: 0 },
      'measured, and measured empty');
    assert.strictEqual((await t.getAllViewerCounts()).size, 0);
    await t.refreshTTLs(); // must not throw with an empty cache
  }

  console.log('viewer-tracker: all assertions passed');
}

run().catch((err) => { console.error(err); process.exit(1); });
