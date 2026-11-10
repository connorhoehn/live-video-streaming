// Redis-backed session store — the canonical session-owner primitive
// (Wave 4 of the lvs-react migration; see
// `.agent/WAVE-PLAN-LVS-REACT-2026-06-01.md`).
//
// Before this, `/api/sessions` was a thin alias over `channelStore` — a
// "session" was just a channel with a derived response shape. No
// participant registry, no findOrCreate by lobby name, no refresh-token,
// no ref-counted soft-end. The gateway's `CallStateStore` and
// platform-api's `videoSessions.ts` were doing this work in two
// different places that frequently disagreed.
//
// This store owns it. Schema (per Agent 2's audit):
//
//   session:<sid>                HASH  { sid (=arn), lobbyName, createdAt,
//                                        lastActiveAt, expiresAt, creatorId,
//                                        participantCount, status, metadata }
//   session:byname:<lobbyName>   STRING → <sid>            (EX = idleTtl)
//   session:<sid>:participants   SET   of participantId
//   session:<sid>:p:<pid>        HASH  { identity, role, joinedAt, lastRefreshAt }
//
// `sid` is the LVS channelArn — same primary key as channelStore. We don't
// duplicate channel state here; we extend it. ChannelReaper consults both
// to decide reapability.

'use strict';

const DEFAULT_IDLE_TTL_SEC = 60 * 60;            // 1h idle → eligible for soft-end
const DEFAULT_HARD_TTL_SEC = 4 * 60 * 60;        // 4h absolute cap (matches ChannelReaper)

function _safeJson(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

class SessionStore {
  constructor({ redisMesh, idleTtlSec, hardTtlSec } = {}) {
    this.redis = redisMesh;
    this.idleTtlSec = idleTtlSec || DEFAULT_IDLE_TTL_SEC;
    this.hardTtlSec = hardTtlSec || DEFAULT_HARD_TTL_SEC;
  }

  get connected() { return Boolean(this.redis && this.redis.connected); }
  get client() { return this.redis.client; }

  /**
   * Create a new session record for an existing channel. Idempotent on
   * `sid` (HSET writes a fresh record; if a stale one was there, it's
   * overwritten — caller is responsible for not double-creating).
   *
   * If `lobbyName` is provided, the reverse index `session:byname:<lobby>`
   * is set with `SET NX EX <idleTtl>`. Returns the session record on
   * success; throws if the lobby name was already claimed (caller should
   * use `findOrCreateByLobby` to coalesce).
   */
  async create({ sid, lobbyName, creatorId, metadata, expiresInSec }) {
    if (!this.connected) throw new Error('Redis not connected');
    if (!sid) throw new Error('sessionStore.create: sid required');
    const now = Date.now();
    const expiresAt = now + Math.min(expiresInSec || this.hardTtlSec, this.hardTtlSec) * 1000;
    const record = {
      sid,
      lobbyName: lobbyName || '',
      creatorId: creatorId || '',
      createdAt: String(now),
      lastActiveAt: String(now),
      expiresAt: String(expiresAt),
      participantCount: '0',
      status: 'active',
      metadata: JSON.stringify(metadata || {}),
    };

    if (lobbyName) {
      const claimed = await this.client.set(
        `session:byname:${lobbyName}`,
        sid,
        { NX: true, EX: this.idleTtlSec },
      );
      if (!claimed) {
        const err = new Error(`lobbyName "${lobbyName}" already claimed`);
        err.code = 'LOBBY_TAKEN';
        throw err;
      }
    }

    await this.client.hSet(`session:${sid}`, record);
    return this._decode(record);
  }

  /**
   * Find an existing session by lobby name, or create a fresh one. Resolves
   * the `(lobbyName → sid)` race atomically via `SET NX`. If the indexed
   * sid no longer has a session record (race or manual deletion), retry
   * the create.
   *
   * `mintSid` is called to produce the `sid` for a new session — typically
   * a wrapper around `channelStore.create(...)` returning the new ARN.
   */
  async findOrCreateByLobby({ lobbyName, mintSid, creatorId, metadata, expiresInSec }) {
    if (!this.connected) throw new Error('Redis not connected');
    if (!lobbyName) throw new Error('findOrCreateByLobby: lobbyName required');

    const existingSid = await this.client.get(`session:byname:${lobbyName}`);
    if (existingSid) {
      const existing = await this.read(existingSid);
      if (existing) return { session: existing, created: false };
      // Index points at a stale sid; clear it and fall through.
      await this.client.del(`session:byname:${lobbyName}`);
    }

    const sid = await mintSid();
    const session = await this.create({
      sid,
      lobbyName,
      creatorId,
      metadata,
      expiresInSec,
    });
    return { session, created: true };
  }

  /** Read a session record. Returns null if absent. */
  async read(sid) {
    if (!this.connected || !sid) return null;
    const raw = await this.client.hGetAll(`session:${sid}`);
    if (!raw || !raw.sid) return null;
    return this._decode(raw);
  }

  /** Read a session record by lobby name. Returns null if absent. */
  async readByLobby(lobbyName) {
    if (!this.connected || !lobbyName) return null;
    const sid = await this.client.get(`session:byname:${lobbyName}`);
    if (!sid) return null;
    return this.read(sid);
  }

  /**
   * Touch lastActiveAt. Also refreshes the lobby-name index TTL so the
   * reverse lookup doesn't expire mid-call.
   */
  async touch(sid) {
    if (!this.connected || !sid) return null;
    const record = await this.read(sid);
    if (!record) return null;
    const now = Date.now();
    await this.client.hSet(`session:${sid}`, { lastActiveAt: String(now) });
    if (record.lobbyName) {
      await this.client.expire(`session:byname:${record.lobbyName}`, this.idleTtlSec);
    }
    return { ...record, lastActiveAt: now };
  }

  /**
   * Register a participant in the session. Returns the updated
   * participantCount. Idempotent — re-adding the same participantId
   * increments only once.
   */
  /**
   * Remove this identity's OTHER rows, so one person holds one place.
   *
   * Reads each row rather than trusting the id's shape: participantIds are
   * `${userId}-${suffix}` today, but a userId can contain a hyphen, so
   * splitting the id is a guess where the stored `identity` is a fact.
   */
  async _dropOtherRowsFor(sid, identity, keepParticipantId) {
    const ids = await this.client.sMembers(`session:${sid}:participants`);
    for (const id of ids) {
      if (id === keepParticipantId) continue;
      const row = await this.client.hGetAll(`session:${sid}:p:${id}`);
      if (!row || row.identity !== identity) continue;
      const removed = await this.client.sRem(`session:${sid}:participants`, id);
      if (removed > 0) await this.client.hIncrBy(`session:${sid}`, 'participantCount', -1);
      await this.client.del(`session:${sid}:p:${id}`);
    }
  }

  /**
   * Register a participant, replacing any earlier row for the same person.
   *
   * participantIds are minted per CALL — `${userId}-${Date.now()}` — so every
   * token request produced a new roster row while a hang-up removed exactly
   * one. A room call joins twice (the room bridge and the call widget) and
   * hangs up once, so each call netted a participant and `participantCount`
   * only ever climbed. Measured across one testing session: remaining went
   * 3 → 4 → 5 on successive hang-ups, and past about a dozen cycles the room
   * became uncallable — the count never reaches zero, so the session never
   * ends and the client believes it is still in a call.
   *
   * The roster is supposed to count PEOPLE: `participantsRemaining === 0` is
   * what ends a session, and the media layer already treats one userId as one
   * member (`mid` = uuidv5(arn#userId), per the note where the id is minted).
   * So a new row for an identity replaces that identity's old row rather than
   * joining it. Per-call ids survive for audit and for reaping the right
   * transport; only the count changes meaning, to the one it always needed.
   */
  async addParticipant(sid, { participantId, identity, role, displayName, attributes }) {
    if (!this.connected || !sid || !participantId) return null;
    if (identity) await this._dropOtherRowsFor(sid, identity, participantId);
    const added = await this.client.sAdd(`session:${sid}:participants`, participantId);
    if (added > 0) {
      await this.client.hIncrBy(`session:${sid}`, 'participantCount', 1);
    }
    const now = Date.now();
    await this.client.hSet(`session:${sid}:p:${participantId}`, {
      identity: identity || '',
      role: role || 'subscriber',
      // F4: persist the human name so /refresh-token can re-mint it into
      // the claim. Refresh-minted tokens previously dropped displayName,
      // and WhipPublisher prefers the refreshed token — so producers
      // (and therefore remote tiles) lost the name entirely.
      displayName: displayName || '',
      // Token attributes (JSON), re-minted by /refresh-token for the same
      // reason as displayName. Already bounded by the caller.
      attributes: attributes && Object.keys(attributes).length ? JSON.stringify(attributes) : '',
      joinedAt: String(now),
      lastRefreshAt: String(now),
    });
    await this.touch(sid);
    return this._participantCount(sid);
  }

  /**
   * Change the role recorded for a registered participant (publish grant /
   * revoke, src/api/channels/participants.js), which /refresh-token mints
   * from. No-op (false) for a participant that is not registered.
   */
  async setParticipantRole(sid, participantId, role) {
    if (!this.connected || !sid || !participantId) return false;
    if (role !== 'publisher' && role !== 'subscriber') throw new Error('invalid role');
    const key = `session:${sid}:p:${participantId}`;
    if (Number(await this.client.exists(key)) !== 1) return false;
    await this.client.hSet(key, { role });
    return true;
  }

  /**
   * Full participant record (identity, role, displayName, joinedAt,
   * lastRefreshAt) or null. Used by /refresh-token to rebuild claims.
   */
  async getParticipant(sid, participantId) {
    if (!this.connected || !sid || !participantId) return null;
    const rec = await this.client.hGetAll(`session:${sid}:p:${participantId}`);
    if (!rec || Object.keys(rec).length === 0) return null;
    return rec;
  }

  /**
   * Verify a participant is registered in the session. Used by
   * /refresh-token to reject revoked participants.
   */
  async hasParticipant(sid, participantId) {
    if (!this.connected || !sid || !participantId) return false;
    const exists = await this.client.sIsMember(`session:${sid}:participants`, participantId);
    return Boolean(exists);
  }

  /**
   * Record a successful token refresh for the participant. Updates the
   * `lastRefreshAt` field on the per-participant HASH so an operator
   * can audit "when did this participant last rotate."
   */
  async recordRefresh(sid, participantId) {
    if (!this.connected || !sid || !participantId) return;
    await this.client.hSet(
      `session:${sid}:p:${participantId}`,
      { lastRefreshAt: String(Date.now()) },
    );
    await this.touch(sid);
  }

  /**
   * Remove a participant. Returns updated count. When count hits 0, the
   * session enters `'idle'` status (still alive — caller can soft-end if
   * idleTtl elapses, or hard-end immediately).
   */
  async removeParticipant(sid, participantId) {
    if (!this.connected || !sid || !participantId) return null;
    const removed = await this.client.sRem(`session:${sid}:participants`, participantId);
    if (removed > 0) {
      await this.client.hIncrBy(`session:${sid}`, 'participantCount', -1);
    }
    await this.client.del(`session:${sid}:p:${participantId}`);
    const count = await this._participantCount(sid);
    if (count === 0) {
      await this.client.hSet(`session:${sid}`, { status: 'idle' });
    }
    return count;
  }

  /** Hard-end a session: delete all keys. Returns true if anything was deleted. */
  async end(sid) {
    if (!this.connected || !sid) return false;
    const record = await this.read(sid);
    if (!record) return false;
    const pids = await this.client.sMembers(`session:${sid}:participants`).catch(() => []);
    const keys = [
      `session:${sid}`,
      `session:${sid}:participants`,
      ...(pids || []).map((pid) => `session:${sid}:p:${pid}`),
    ];
    if (record.lobbyName) keys.push(`session:byname:${record.lobbyName}`);
    await this.client.del(keys);
    return true;
  }

  /**
   * Used by ChannelReaper to gate channel deletion on session liveness.
   * Returns true if the session is safe to reap:
   *   - no record exists, OR
   *   - participantCount === 0 AND lastActiveAt is older than idleTtl, OR
   *   - absolute age exceeds hardTtl.
   */
  async isReapable(sid, { now = Date.now() } = {}) {
    if (!this.connected || !sid) return true;
    const record = await this.read(sid);
    if (!record) return true;
    if (record.participantCount > 0) return false;
    const idleMs = now - record.lastActiveAt;
    if (idleMs >= this.idleTtlSec * 1000) return true;
    const ageMs = now - record.createdAt;
    if (ageMs >= this.hardTtlSec * 1000) return true;
    return false;
  }

  /**
   * Server-arbitrated cross-tab ownership claim (Wave 5).
   *
   * The first stage-WS subscribe for a given (sid, memberId) wins the
   * "owner" lock; subsequent tabs of the same user receive `isOwner:
   * false` and become silent observers (no WHIP). When the owning tab
   * disconnects, `releaseOwner` clears the lock so the next reconnect
   * can claim it.
   *
   * Lock TTL is short (5min) so a crashed tab's lock self-releases —
   * a sibling tab reconnecting after a crash gets ownership cleanly
   * without a manual release.
   *
   * @returns {Promise<{ acquired: boolean, ownerClientId: string }>}
   */
  async claimOwner(sid, memberId, clientId, { ttlSec = 300 } = {}) {
    if (!this.connected || !sid || !memberId || !clientId) {
      return { acquired: true, ownerClientId: clientId || null };
    }
    const key = `session:${sid}:owner:${memberId}`;
    const acquired = await this.client.set(key, clientId, { NX: true, EX: ttlSec });
    if (acquired) {
      return { acquired: true, ownerClientId: clientId };
    }
    const existing = await this.client.get(key);
    return { acquired: false, ownerClientId: existing || null };
  }

  /**
   * Release the cross-tab owner lock when a tab disconnects. Only releases
   * if the caller is the current holder (compare-and-delete via re-read).
   */
  async releaseOwner(sid, memberId, clientId) {
    if (!this.connected || !sid || !memberId || !clientId) return false;
    const key = `session:${sid}:owner:${memberId}`;
    const current = await this.client.get(key);
    if (current === clientId) {
      await this.client.del(key);
      return true;
    }
    return false;
  }

  async _participantCount(sid) {
    const count = await this.client.hGet(`session:${sid}`, 'participantCount');
    return parseInt(count || '0', 10);
  }

  _decode(raw) {
    return {
      sid: raw.sid,
      lobbyName: raw.lobbyName || '',
      creatorId: raw.creatorId || '',
      createdAt: parseInt(raw.createdAt || '0', 10),
      lastActiveAt: parseInt(raw.lastActiveAt || '0', 10),
      expiresAt: parseInt(raw.expiresAt || '0', 10),
      participantCount: parseInt(raw.participantCount || '0', 10),
      status: raw.status || 'active',
      metadata: _safeJson(raw.metadata, {}),
    };
  }
}

module.exports = SessionStore;
