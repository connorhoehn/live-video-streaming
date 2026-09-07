/**
 * Unit tests for sessionStore — the canonical session-owner primitive
 * (Wave 4 of the lvs-react migration; see
 * `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md`).
 *
 * Verifies: create + read + touch + addParticipant + removeParticipant +
 * hasParticipant + recordRefresh + end + findOrCreateByLobby + isReapable.
 *
 * Uses an in-memory mock Redis (the same shape as redis@4 client) so the
 * test runs without a live Redis.
 *
 * Run: node test/services/sessionStore.test.js
 */

'use strict';

const assert = require('assert');
const SessionStore = require('../../src/services/sessionStore');

// ── In-memory Redis mock ──────────────────────────────────────────────────────
function makeFakeRedis() {
  const hash = new Map();   // key → Map(field → value)
  const string = new Map(); // key → { value, expireAtMs }
  const set = new Map();    // key → Set
  const now = () => Date.now();

  function ttlAwareGet(key) {
    const v = string.get(key);
    if (!v) return null;
    if (v.expireAtMs && v.expireAtMs <= now()) {
      string.delete(key);
      return null;
    }
    return v.value;
  }

  return {
    connected: true,
    client: {
      async hSet(key, fields) {
        const h = hash.get(key) || new Map();
        for (const [k, v] of Object.entries(fields)) h.set(k, String(v));
        hash.set(key, h);
        return Object.keys(fields).length;
      },
      async hGet(key, field) {
        return hash.get(key)?.get(field) ?? null;
      },
      async hGetAll(key) {
        const h = hash.get(key);
        if (!h) return {};
        return Object.fromEntries(h.entries());
      },
      async hIncrBy(key, field, delta) {
        const h = hash.get(key) || new Map();
        const next = (parseInt(h.get(field) || '0', 10) || 0) + delta;
        h.set(field, String(next));
        hash.set(key, h);
        return next;
      },
      async set(key, value, opts) {
        if (opts && opts.NX) {
          if (ttlAwareGet(key) !== null) return null;
        }
        const expireAtMs = opts && opts.EX ? now() + opts.EX * 1000 : 0;
        string.set(key, { value: String(value), expireAtMs });
        return 'OK';
      },
      async get(key) { return ttlAwareGet(key); },
      async del(keys) {
        const list = Array.isArray(keys) ? keys : [keys];
        let n = 0;
        for (const k of list) {
          if (hash.delete(k)) n += 1;
          if (string.delete(k)) n += 1;
          if (set.delete(k)) n += 1;
        }
        return n;
      },
      async expire(key, secs) {
        const v = string.get(key);
        if (!v) return 0;
        v.expireAtMs = now() + secs * 1000;
        return 1;
      },
      async sAdd(key, member) {
        const s = set.get(key) || new Set();
        const before = s.size;
        s.add(member);
        set.set(key, s);
        return s.size - before;
      },
      async sRem(key, member) {
        const s = set.get(key);
        if (!s) return 0;
        return s.delete(member) ? 1 : 0;
      },
      async sIsMember(key, member) {
        return Boolean(set.get(key)?.has(member));
      },
      async sMembers(key) {
        return [...(set.get(key) || [])];
      },
    },
    _debug: { hash, string, set },
  };
}

function makeStore(opts = {}) {
  return new SessionStore({ redisMesh: makeFakeRedis(), ...opts });
}

// ── runner ───────────────────────────────────────────────────────────────────
async function runTest(name, fn) {
  try {
    await fn();
    console.log(`  ok — ${name}`);
  } catch (err) {
    console.error(`  FAIL — ${name}\n    ${err.stack || err.message}`);
    process.exitCode = 1;
  }
}

// ── tests ────────────────────────────────────────────────────────────────────

async function testCreateAndRead() {
  const s = makeStore();
  const created = await s.create({ sid: 'arn:test:1', creatorId: 'alice', metadata: { foo: 'bar' } });
  assert.equal(created.sid, 'arn:test:1');
  assert.equal(created.creatorId, 'alice');
  assert.deepStrictEqual(created.metadata, { foo: 'bar' });
  assert.equal(created.status, 'active');
  assert.equal(created.participantCount, 0);

  const read = await s.read('arn:test:1');
  assert.equal(read.sid, 'arn:test:1');
  assert.equal(read.creatorId, 'alice');
}

async function testLobbyNameDedupAtomic() {
  const s = makeStore();
  await s.create({ sid: 'arn:test:lobby1', lobbyName: 'room:alice-bob', creatorId: 'alice' });
  await assert.rejects(
    () => s.create({ sid: 'arn:test:lobby2', lobbyName: 'room:alice-bob', creatorId: 'eve' }),
    /lobbyName "room:alice-bob" already claimed/,
  );

  const byLobby = await s.readByLobby('room:alice-bob');
  assert.equal(byLobby.sid, 'arn:test:lobby1');
}

async function testFindOrCreateByLobby() {
  const s = makeStore();
  let mintCount = 0;
  const mintSid = () => { mintCount += 1; return `arn:test:fc-${mintCount}`; };

  const first = await s.findOrCreateByLobby({ lobbyName: 'dm:a-b', mintSid, creatorId: 'a' });
  assert.equal(first.created, true);
  assert.equal(first.session.sid, 'arn:test:fc-1');
  assert.equal(mintCount, 1);

  const second = await s.findOrCreateByLobby({ lobbyName: 'dm:a-b', mintSid, creatorId: 'a' });
  assert.equal(second.created, false);
  assert.equal(second.session.sid, 'arn:test:fc-1');
  assert.equal(mintCount, 1, 'mintSid not called when session exists');
}

async function testFindOrCreateRecoversFromStaleIndex() {
  const s = makeStore();
  // Manually create a stale index entry that points at a sid with no session record.
  await s.client.set('session:byname:dm:c-d', 'arn:test:ghost', { NX: true, EX: 600 });
  let mintCount = 0;
  const result = await s.findOrCreateByLobby({
    lobbyName: 'dm:c-d',
    mintSid: () => { mintCount += 1; return `arn:test:real-${mintCount}`; },
    creatorId: 'c',
  });
  assert.equal(result.created, true);
  assert.equal(result.session.sid, 'arn:test:real-1');
}

async function testParticipantLifecycle() {
  const s = makeStore();
  await s.create({ sid: 'arn:test:p', creatorId: 'a' });

  const count1 = await s.addParticipant('arn:test:p', { participantId: 'alice-1', identity: 'alice', role: 'publisher' });
  assert.equal(count1, 1);

  const count2 = await s.addParticipant('arn:test:p', { participantId: 'bob-2', identity: 'bob', role: 'subscriber' });
  assert.equal(count2, 2);

  // Re-adding alice is idempotent
  const count3 = await s.addParticipant('arn:test:p', { participantId: 'alice-1', identity: 'alice', role: 'publisher' });
  assert.equal(count3, 2);

  assert.equal(await s.hasParticipant('arn:test:p', 'alice-1'), true);
  assert.equal(await s.hasParticipant('arn:test:p', 'stranger'), false);

  const count4 = await s.removeParticipant('arn:test:p', 'alice-1');
  assert.equal(count4, 1);

  const count5 = await s.removeParticipant('arn:test:p', 'bob-2');
  assert.equal(count5, 0);

  const rec = await s.read('arn:test:p');
  assert.equal(rec.status, 'idle', 'status flips to idle when count hits 0');
}

async function testRefreshRecord() {
  const s = makeStore();
  await s.create({ sid: 'arn:test:r', creatorId: 'a' });
  await s.addParticipant('arn:test:r', { participantId: 'alice', identity: 'alice', role: 'publisher' });

  // Sleep a bit to make sure lastRefreshAt would advance
  await new Promise((r) => setTimeout(r, 10));
  await s.recordRefresh('arn:test:r', 'alice');

  const pRec = await s.client.hGetAll('session:arn:test:r:p:alice');
  assert.ok(parseInt(pRec.lastRefreshAt, 10) > 0);
}

async function testEndRemovesAllKeys() {
  const s = makeStore();
  await s.create({ sid: 'arn:test:e', lobbyName: 'l1', creatorId: 'a' });
  await s.addParticipant('arn:test:e', { participantId: 'p1', identity: 'a' });
  const ended = await s.end('arn:test:e');
  assert.equal(ended, true);
  assert.equal(await s.read('arn:test:e'), null);
  assert.equal(await s.readByLobby('l1'), null);
}

async function testIsReapable() {
  const s = makeStore({ idleTtlSec: 1, hardTtlSec: 60 });
  await s.create({ sid: 'arn:test:rp1', creatorId: 'a' });
  await s.addParticipant('arn:test:rp1', { participantId: 'alice', identity: 'alice' });

  // Has participants → NOT reapable
  assert.equal(await s.isReapable('arn:test:rp1'), false);

  // Remove participant → idle → reapable after idleTtl
  await s.removeParticipant('arn:test:rp1', 'alice');
  // Within idleTtl: still not reapable
  assert.equal(await s.isReapable('arn:test:rp1', { now: Date.now() }), false);
  // After idleTtl elapsed
  assert.equal(await s.isReapable('arn:test:rp1', { now: Date.now() + 2000 }), true);
}

async function testMissingSessionIsReapable() {
  const s = makeStore();
  assert.equal(await s.isReapable('arn:test:never-existed'), true,
    'absent sessions are reapable (no record means no liveness signal)');
}

async function testOwnerClaimFirstTabWins() {
  const s = makeStore();
  await s.create({ sid: 'arn:o:1', creatorId: 'a' });

  const tab1 = await s.claimOwner('arn:o:1', 'member-x', 'client-tab1');
  assert.equal(tab1.acquired, true);
  assert.equal(tab1.ownerClientId, 'client-tab1');

  const tab2 = await s.claimOwner('arn:o:1', 'member-x', 'client-tab2');
  assert.equal(tab2.acquired, false, 'second tab does NOT acquire');
  assert.equal(tab2.ownerClientId, 'client-tab1', 'second tab sees first tab as owner');
}

async function testOwnerClaimDistinctMembersDoNotCollide() {
  const s = makeStore();
  await s.create({ sid: 'arn:o:2', creatorId: 'a' });

  const alice = await s.claimOwner('arn:o:2', 'member-alice', 'c-a');
  const bob   = await s.claimOwner('arn:o:2', 'member-bob',   'c-b');
  assert.equal(alice.acquired, true);
  assert.equal(bob.acquired, true, 'different members claim independently');
}

async function testReleaseOwnerOnlyByHolder() {
  const s = makeStore();
  await s.create({ sid: 'arn:o:3', creatorId: 'a' });
  await s.claimOwner('arn:o:3', 'm', 'client-A');

  // Non-holder tries to release → no-op
  const fromImpostor = await s.releaseOwner('arn:o:3', 'm', 'client-B');
  assert.equal(fromImpostor, false);

  // Verify lock still held by A
  const stillHeld = await s.claimOwner('arn:o:3', 'm', 'client-C');
  assert.equal(stillHeld.acquired, false);
  assert.equal(stillHeld.ownerClientId, 'client-A');

  // Holder releases → succeeds, next claim wins
  const fromHolder = await s.releaseOwner('arn:o:3', 'm', 'client-A');
  assert.equal(fromHolder, true);
  const next = await s.claimOwner('arn:o:3', 'm', 'client-D');
  assert.equal(next.acquired, true);
}

async function testOwnerClaimFallbackWhenNotConnected() {
  // Mimic the path where sessionStore isn't wired: claimOwner is a no-op
  // that grants ownership to whoever asks (backward-compat with pre-Wave-5
  // clients that don't read isOwner).
  const s = makeStore();
  s.redis.connected = false;
  const out = await s.claimOwner('arn:o:4', 'm', 'client-A');
  assert.equal(out.acquired, true, 'no-redis path defaults to acquired=true');
}

async function testRejoinDoesNotLeakAParticipant() {
  // participantIds are minted per call — `${userId}-${Date.now()}` — so every
  // token request used to add a roster row while a hang-up removed exactly
  // one. A room call joins twice (room bridge + call widget) and hangs up
  // once, so each call netted a participant and the count only climbed:
  // measured 3 → 4 → 5 across one testing session, after which the room
  // became uncallable because the count never reached zero.
  const s = makeStore();
  await s.create({ sid: 'arn:test:leak', creatorId: 'alice' });

  await s.addParticipant('arn:test:leak', { participantId: 'alice-aaa', identity: 'alice' });
  const afterSecondJoin = await s.addParticipant('arn:test:leak', { participantId: 'alice-bbb', identity: 'alice' });
  assert.equal(afterSecondJoin, 1, 'one person holds one place, however many times they join');

  // And the stale row is gone, not merely uncounted.
  assert.equal(await s.hasParticipant('arn:test:leak', 'alice-aaa'), false);
  assert.equal(await s.hasParticipant('arn:test:leak', 'alice-bbb'), true);

  // The decisive part: ONE hang-up now empties the room, so the session ends.
  const remaining = await s.removeParticipant('arn:test:leak', 'alice-bbb');
  assert.equal(remaining, 0, 'a single leave ends a call the same person joined twice');
}

async function testDistinctPeopleStillEachHoldAPlace() {
  const s = makeStore();
  await s.create({ sid: 'arn:test:two', creatorId: 'alice' });
  await s.addParticipant('arn:test:two', { participantId: 'alice-1', identity: 'alice' });
  const two = await s.addParticipant('arn:test:two', { participantId: 'bob-1', identity: 'bob' });
  assert.equal(two, 2, 'deduping is per identity, not per session');

  // A userId containing a hyphen must not be mistaken for someone else: the
  // stored identity is a fact, the id's shape is a guess.
  const three = await s.addParticipant('arn:test:two', { participantId: 'alice-smith-1', identity: 'alice-smith' });
  assert.equal(three, 3);
}

async function main() {
  console.log('sessionStore (Wave 4 — canonical session-owner primitive):');
  const cases = [
    ['create + read decode HASH fields',                       testCreateAndRead],
    ['lobbyName dedup is atomic (SET NX)',                     testLobbyNameDedupAtomic],
    ['findOrCreateByLobby returns existing on second call',    testFindOrCreateByLobby],
    ['findOrCreateByLobby recovers from stale index',          testFindOrCreateRecoversFromStaleIndex],
    ['participant add/remove counts + idle flip',              testParticipantLifecycle],
    ['re-joining does not leak a participant',                 testRejoinDoesNotLeakAParticipant],
    ['distinct people still each hold a place',                testDistinctPeopleStillEachHoldAPlace],
    ['recordRefresh updates lastRefreshAt',                    testRefreshRecord],
    ['end() removes session + lobby index + per-pid hashes',   testEndRemovesAllKeys],
    ['isReapable: false with live participants; true on idle', testIsReapable],
    ['isReapable: true when no session record exists',         testMissingSessionIsReapable],
    ['claimOwner: first tab wins; second sees holder',         testOwnerClaimFirstTabWins],
    ['claimOwner: different members do not collide',           testOwnerClaimDistinctMembersDoNotCollide],
    ['releaseOwner: only the holder may release',              testReleaseOwnerOnlyByHolder],
    ['claimOwner: no-redis fallback grants ownership',         testOwnerClaimFallbackWhenNotConnected],
  ];
  for (const [name, fn] of cases) await runTest(name, fn);
}

main().catch((err) => { console.error(err); process.exitCode = 1; });
