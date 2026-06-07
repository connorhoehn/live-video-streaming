/**
 * Unit tests for src/services/redis-mesh-state.js — agent 5A's KEYS-scan
 * elimination via per-source/per-arn SET indexes.
 *
 * Contract under test (5A spec):
 *   - getActiveStreams(roomId) reads members of `streams-by-room:<roomId>`
 *     when env.RMS_USE_INDEXES === 'true'.
 *   - getActiveStreams() (no roomId) reads `streams-by-room` (or equivalent
 *     all-streams index) under the same flag, OR enumerates per-room sets
 *     via a roster index. Either way: NO `client.keys` call when flag on.
 *   - Write paths (registerStream / updateNodeStatus) populate BOTH the
 *     legacy hash key (`stream:<room>:<pid>` / `node:<id>`) AND the new
 *     SET indexes (`streams-by-room:<room>` / `active-nodes`). Dual-write
 *     keeps in-flight pods reading either shape during rollout.
 *   - getActiveNodes() reads `active-nodes` SET members + the underlying
 *     `node:*` hashes, no KEYS scan.
 *   - cleanupExpiredData iterates `active-nodes` set members; for each
 *     expired entry it calls `del(node:<id>)` AND `sRem('active-nodes', id)`.
 *
 * If 5A's implementation hasn't landed, the tests at the top of each suite
 * detect this and report `BLOCKED: 5A contract not present` rather than a
 * misleading assertion-mismatch error.
 *
 * Mock pattern mirrors test/cluster/RoomMembership.test.js (B1): in-memory
 * store keyed by string name, value type discriminates HASH vs SET vs STRING.
 */

'use strict';

const { describe, it, beforeEach, before } = require('node:test');
const assert = require('node:assert/strict');

const RedisMeshState = require('../../src/services/redis-mesh-state');

// --- in-memory redis shim ---------------------------------------------------
//
// Tracks every method call so we can assert that .keys() is never invoked
// when RMS_USE_INDEXES=true. Stores values as: HASH = Map, SET = Set,
// STRING = string. Mirrors node-redis v4 surface used by RedisMeshState.

function makeFakeClient() {
  const store = new Map();
  const calls = { keys: 0, hSet: 0, hGetAll: 0, sAdd: 0, sRem: 0, sMembers: 0, del: 0 };

  return {
    _store: store,
    _calls: calls,
    async hSet(key, payload) {
      calls.hSet++;
      let h = store.get(key);
      if (!(h instanceof Map)) { h = new Map(); store.set(key, h); }
      const entries = Array.isArray(payload) ? payload : Object.entries(payload);
      for (const [k, v] of entries) h.set(k, String(v));
      return h.size;
    },
    async hGetAll(key) {
      calls.hGetAll++;
      const h = store.get(key);
      if (!(h instanceof Map)) return {};
      return Object.fromEntries(h.entries());
    },
    async sAdd(key, member) {
      calls.sAdd++;
      let s = store.get(key);
      if (!(s instanceof Set)) { s = new Set(); store.set(key, s); }
      const members = Array.isArray(member) ? member : [member];
      let added = 0;
      for (const m of members) if (!s.has(String(m))) { s.add(String(m)); added++; }
      return added;
    },
    async sRem(key, member) {
      calls.sRem++;
      const s = store.get(key);
      if (!(s instanceof Set)) return 0;
      const members = Array.isArray(member) ? member : [member];
      let removed = 0;
      for (const m of members) if (s.delete(String(m))) removed++;
      if (s.size === 0) store.delete(key);
      return removed;
    },
    async sMembers(key) {
      calls.sMembers++;
      const s = store.get(key);
      if (!(s instanceof Set)) return [];
      return Array.from(s);
    },
    async del(key) {
      calls.del++;
      const keys = Array.isArray(key) ? key : [key];
      let n = 0;
      for (const k of keys) if (store.delete(k)) n++;
      return n;
    },
    async keys(pattern) {
      calls.keys++;
      const re = new RegExp('^' + String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
      return Array.from(store.keys()).filter((k) => re.test(k));
    },
  };
}

function makeMesh() {
  const mesh = new RedisMeshState({ nodeId: 'sfu-test' });
  mesh.client = makeFakeClient();
  mesh.connected = true;
  return mesh;
}

// --- 5A feature detection ---------------------------------------------------
//
// We detect that 5A has landed by writing one stream with RMS_USE_INDEXES=true
// and inspecting whether the new index keys appeared.

async function detect5A() {
  const previous = process.env.RMS_USE_INDEXES;
  process.env.RMS_USE_INDEXES = 'true';
  try {
    const mesh = makeMesh();
    await mesh.registerStream({
      streamId: 's-probe',
      participantId: 'p-probe',
      roomId: 'r-probe',
      sourceNode: 'sfu-test',
      hasAudio: true,
      hasVideo: true,
    });
    const indexed = mesh.client._store.get('streams-by-room:r-probe');
    return indexed instanceof Set && indexed.size > 0;
  } catch (_) {
    return false;
  } finally {
    if (previous === undefined) delete process.env.RMS_USE_INDEXES;
    else process.env.RMS_USE_INDEXES = previous;
  }
}

// --- shared fixtures --------------------------------------------------------

const ROOM_A = 'room-alpha';
const ROOM_B = 'room-beta';

function streamShape(overrides = {}) {
  return {
    streamId: overrides.streamId || 's1',
    participantId: overrides.participantId || 'p1',
    roomId: overrides.roomId || ROOM_A,
    sourceNode: overrides.sourceNode || 'sfu-test',
    hasAudio: overrides.hasAudio ?? true,
    hasVideo: overrides.hasVideo ?? true,
    audioProducerId: overrides.audioProducerId || 'ap1',
    videoProducerId: overrides.videoProducerId || 'vp1',
  };
}

function setEnvFlag(value) {
  if (value === null) delete process.env.RMS_USE_INDEXES;
  else process.env.RMS_USE_INDEXES = value;
}

// ---------------------------------------------------------------------------

describe('RedisMeshState — SET-index path (5A)', () => {
  let landed = false;
  let blockedMsg = '';

  before(async () => {
    landed = await detect5A();
    if (!landed) {
      blockedMsg =
        'BLOCKED: agent 5A contract not detected in src/services/redis-mesh-state.js. ' +
        'Expected `streams-by-room:<roomId>` SET to be populated by registerStream() ' +
        'when RMS_USE_INDEXES=true. Re-run after 5A merges.';
      // Emit once so test output surfaces the gate clearly.
      // eslint-disable-next-line no-console
      console.warn(`\n  ${blockedMsg}\n`);
    }
  });

  describe('getActiveStreams(roomId) — flag on', () => {
    let mesh;
    beforeEach(() => {
      setEnvFlag('true');
      mesh = makeMesh();
    });

    it('reads stream IDs via streams-by-room:<roomId> SET (no KEYS scan)', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await mesh.registerStream(streamShape({ streamId: 's1', participantId: 'p1', roomId: ROOM_A }));
      await mesh.registerStream(streamShape({ streamId: 's2', participantId: 'p2', roomId: ROOM_A }));
      await mesh.registerStream(streamShape({ streamId: 's3', participantId: 'p3', roomId: ROOM_B }));

      const keysBefore = mesh.client._calls.keys;
      const list = await mesh.getActiveStreams(ROOM_A);

      assert.strictEqual(mesh.client._calls.keys, keysBefore,
        'getActiveStreams must NOT invoke client.keys when flag on');
      assert.strictEqual(list.length, 2);
      const ids = list.map((s) => s.streamId).sort();
      assert.deepStrictEqual(ids, ['s1', 's2']);
    });

    it('returns empty array for a room with no streams without a KEYS scan', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      const list = await mesh.getActiveStreams('room-empty');
      assert.deepStrictEqual(list, []);
      assert.strictEqual(mesh.client._calls.keys, 0,
        'empty-room read must short-circuit without scanning');
    });

    it('hydrates full stream shape from the hash (preserves legacy contract)', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await mesh.registerStream(streamShape({
        streamId: 's1',
        participantId: 'p1',
        roomId: ROOM_A,
        hasAudio: true,
        hasVideo: false,
        audioProducerId: 'ap-1',
        videoProducerId: '',
      }));
      const [s] = await mesh.getActiveStreams(ROOM_A);
      assert.strictEqual(s.streamId, 's1');
      assert.strictEqual(s.participantId, 'p1');
      assert.strictEqual(s.roomId, ROOM_A);
      assert.strictEqual(s.hasAudio, true);
      assert.strictEqual(s.hasVideo, false);
      assert.strictEqual(s.audioProducerId, 'ap-1');
      // Legacy code stores empty string and getter returns null for falsy.
      assert.ok(!s.videoProducerId);
    });
  });

  describe('getActiveStreams — flag off (fallback)', () => {
    let mesh;
    beforeEach(() => {
      setEnvFlag(null);
      mesh = makeMesh();
    });

    it('falls back to KEYS scan when flag is off', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await mesh.registerStream(streamShape({ streamId: 's1', participantId: 'p1', roomId: ROOM_A }));
      await mesh.registerStream(streamShape({ streamId: 's2', participantId: 'p2', roomId: ROOM_A }));

      const before = mesh.client._calls.keys;
      const list = await mesh.getActiveStreams(ROOM_A);
      assert.ok(mesh.client._calls.keys > before,
        'flag-off path must use client.keys');
      assert.strictEqual(list.length, 2);
    });
  });

  describe('write paths — dual-write', () => {
    let mesh;
    beforeEach(() => {
      setEnvFlag('true');
      mesh = makeMesh();
    });

    it('registerStream writes BOTH the legacy hash AND the per-room SET', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await mesh.registerStream(streamShape({ streamId: 's1', participantId: 'p1', roomId: ROOM_A }));

      // Legacy hash still there for rolling rollout.
      const hash = mesh.client._store.get(`stream:${ROOM_A}:p1`);
      assert.ok(hash instanceof Map, 'legacy stream:<room>:<pid> hash must still be written');
      assert.strictEqual(hash.get('streamId'), 's1');

      // New SET index.
      const idx = mesh.client._store.get(`streams-by-room:${ROOM_A}`);
      assert.ok(idx instanceof Set, 'streams-by-room:<roomId> SET must be written');
      assert.ok(idx.size >= 1, 'SET must contain the new participant/stream');
    });

    it('updateNodeStatus writes BOTH the node hash AND the active-nodes SET', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await mesh.updateNodeStatus({
        id: 'sfu-test',
        host: '10.0.0.1',
        port: 4443,
        rooms: 2,
        participants: 5,
      });

      const hash = mesh.client._store.get('node:sfu-test');
      assert.ok(hash instanceof Map, 'legacy node:<id> hash must still be written');

      const active = mesh.client._store.get('active-nodes');
      assert.ok(active instanceof Set, 'active-nodes SET must be written');
      assert.ok(active.has('sfu-test'));
    });
  });

  describe('getActiveNodes — flag on', () => {
    let mesh;
    beforeEach(() => {
      setEnvFlag('true');
      mesh = makeMesh();
    });

    it('reads node IDs via the active-nodes SET (no KEYS scan)', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      // Seed two pods via updateNodeStatus on separate mesh instances so
      // each can write its own node:<id> with a distinct id field.
      const meshB = makeMesh();
      meshB.client = mesh.client; // share store
      meshB.nodeId = 'sfu-b';

      await mesh.updateNodeStatus({ id: 'sfu-test', host: 'h1', port: 1, rooms: 0, participants: 0 });
      await meshB.updateNodeStatus({ id: 'sfu-b', host: 'h2', port: 2, rooms: 1, participants: 3 });

      const keysBefore = mesh.client._calls.keys;
      const nodes = await mesh.getActiveNodes();

      assert.strictEqual(mesh.client._calls.keys, keysBefore,
        'getActiveNodes must NOT invoke client.keys when flag on');
      const ids = nodes.map((n) => n.id).sort();
      assert.deepStrictEqual(ids, ['sfu-b', 'sfu-test']);
    });

    it('omits nodes whose lastSeen is older than 30s', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await mesh.updateNodeStatus({ id: 'sfu-test', host: 'h1', port: 1, rooms: 0, participants: 0 });
      // Backdate the node so the live filter drops it.
      const h = mesh.client._store.get('node:sfu-test');
      h.set('lastSeen', new Date(Date.now() - 60_000).toISOString());

      const nodes = await mesh.getActiveNodes();
      assert.strictEqual(nodes.length, 0,
        'stale node (>30s lastSeen) must be filtered out');
    });
  });

  describe('cleanupExpiredData — flag on', () => {
    let mesh;
    beforeEach(() => {
      setEnvFlag('true');
      mesh = makeMesh();
    });

    it('iterates active-nodes SET (no KEYS scan) and SREMs expired members', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      await mesh.updateNodeStatus({ id: 'sfu-test', host: 'h', port: 1, rooms: 0, participants: 0 });
      // Mint a second pod's record by writing directly through the shared client.
      await mesh.client.hSet('node:sfu-old', {
        id: 'sfu-old',
        host: 'h2',
        port: '2',
        status: 'active',
        lastSeen: new Date(Date.now() - 120_000).toISOString(),
        rooms: '0',
        participants: '0',
      });
      await mesh.client.sAdd('active-nodes', 'sfu-old');

      const keysBefore = mesh.client._calls.keys;
      await mesh.cleanupExpiredData();
      assert.strictEqual(mesh.client._calls.keys, keysBefore,
        'cleanupExpiredData must NOT invoke client.keys when flag on');

      // Expired node removed from both the hash and the index.
      assert.strictEqual(mesh.client._store.has('node:sfu-old'), false,
        'expired node hash must be DEL-ed');
      const idx = mesh.client._store.get('active-nodes');
      assert.ok(idx instanceof Set);
      assert.ok(!idx.has('sfu-old'), 'expired node must be SREM-ed from active-nodes');
      assert.ok(idx.has('sfu-test'), 'live node must remain in the index');
    });
  });

  describe('no KEYS calls anywhere when flag on', () => {
    it('full happy-path write + read + cleanup loop touches zero KEYS calls', async (t) => {
      if (!landed) return t.skip(blockedMsg);

      setEnvFlag('true');
      const mesh = makeMesh();

      await mesh.registerStream(streamShape({ streamId: 's1', participantId: 'p1', roomId: ROOM_A }));
      await mesh.registerStream(streamShape({ streamId: 's2', participantId: 'p2', roomId: ROOM_B }));
      await mesh.updateNodeStatus({ id: 'sfu-test', host: 'h', port: 1, rooms: 2, participants: 2 });

      await mesh.getActiveStreams(ROOM_A);
      await mesh.getActiveStreams(ROOM_B);
      await mesh.getActiveNodes();
      await mesh.cleanupExpiredData();

      assert.strictEqual(mesh.client._calls.keys, 0,
        'no code path may invoke client.keys when RMS_USE_INDEXES=true');
    });
  });
});
