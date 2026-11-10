'use strict';

/**
 * Participants (AWS IVS ListParticipants / GetParticipant) for a channel.
 *
 * A participant is one holder of a participant token (keyed by the token's
 * `participantId` claim, or its memberId `mid` when it has none), or one
 * stream-key / admin publisher (keyed by the id it publishes under, without
 * the `:screen` suffix). It exists from its first connection to the channel
 * and is CONNECTED while it holds at least one of, on any pod:
 *   - a stage socket subscribed with its token (`/api/channels/:arn/ws`)
 *   - a publisher transport (WHIP)
 *   - a viewer transport created with its token (WHEP)
 *
 * Where the truth comes from: each pod reports its own connections. WHIP
 * calls the tracker directly (src/api/channels/index.js) with the verified
 * token; WHEP transports are observed through TransportManager's
 * `transportCreated` event and the verified token identities WHEP stamps on
 * the transport entry; stage sockets are observed on the stage WebSocket
 * server's `connection` event, verifying the subscribe frame's token the way
 * the stage socket does. Producer mute state follows the
 * `producer.state-changed` frames of this pod's producers.
 *
 * Persistence (Redis, so any pod answers the list correctly whichever pod
 * holds the media or the socket):
 *   participant:{<arn>}:index          ZSET  participantId scored by first join (ms)
 *   participant:{<arn>}:p:<id>         HASH  record (identity, attributes, client info, times)
 *   participant:{<arn>}:p:<id>:conns   HASH  connId → { pod, kind, since }
 *   participant:{<arn>}:p:<id>:tracks  HASH  producerId → { kind, source, muted, pod, since }
 *   participant:{<arn>}:meta           HASH  { truncated: '1' } once a join was not stored
 *   participantpod:<nodeId>#<boot>     STRING heartbeat of a pod process (TTL 3 beats)
 * Every channel key expires LVS_PARTICIPANT_RETENTION_SECONDS (default 24 h)
 * after the last write; a connected participant's keys are refreshed by its
 * pod's heartbeat, so a disconnected participant stays listable for the
 * retention period after it left. At most LVS_PARTICIPANTS_MAX participants
 * (default 1000) are kept per channel: a new participant evicts the oldest
 * disconnected one, and when every stored participant is connected the new
 * one is not stored and the list reports `truncated`. Channel deletion
 * purges everything (purgeParticipants, from ChannelStore.delete).
 *
 * Crash and restart: connections and tracks name the pod process that holds
 * them (`<nodeId>#<boot>`, boot random per process). A process's heartbeat
 * key expires within 3 heartbeats of it dying, after which its connections
 * and tracks no longer count; a participant left with none reads as
 * DISCONNECTED with disconnectTime = its last heartbeat.
 */

const crypto = require('crypto');
const url = require('url');
const log = require('../log').child({ subsystem: 'participants' });
const { verifyAny } = require('../auth/bearerAuth');
const { deriveMemberId } = require('../auth/memberId');

const DEFAULT_MAX_PARTICIPANTS = 1000;
const MAX_MAX_PARTICIPANTS = 100_000;
const DEFAULT_RETENTION_SEC = 24 * 60 * 60;
const MAX_RETENTION_SEC = 14 * 24 * 60 * 60;
const HEARTBEAT_MS = 15_000;
const POD_TTL_BEATS = 3;
const EVICTION_SCAN = 50;

const keyBase = (arn) => `participant:{${arn}}`;
const indexKey = (arn) => `${keyBase(arn)}:index`;
const metaKey = (arn) => `${keyBase(arn)}:meta`;
const recKey = (arn, id) => `${keyBase(arn)}:p:${id}`;
const connsKey = (arn, id) => `${recKey(arn, id)}:conns`;
const tracksKey = (arn, id) => `${recKey(arn, id)}:tracks`;
const podKey = (pod) => `participantpod:${pod}`;

function readIntEnv(name, def, min, max, env = process.env) {
  const raw = env[name];
  if (raw === undefined || String(raw).trim() === '') return def;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < min) {
    log.warn({ name, value: raw, defaultValue: def }, 'invalid participant setting; using default');
    return def;
  }
  return Math.min(n, max);
}

/** LVS_PARTICIPANTS_MAX: participants kept per channel, 1..100000 (default 1000). */
const readMaxParticipants = (env) => readIntEnv('LVS_PARTICIPANTS_MAX', DEFAULT_MAX_PARTICIPANTS, 1, MAX_MAX_PARTICIPANTS, env);
/** LVS_PARTICIPANT_RETENTION_SECONDS: 60..1209600 (default 86400). */
const readRetentionSec = (env) => readIntEnv('LVS_PARTICIPANT_RETENTION_SECONDS', DEFAULT_RETENTION_SEC, 60, MAX_RETENTION_SEC, env);

function parseJson(s, fallback = null) {
  if (typeof s !== 'string' || s === '') return fallback;
  try { return JSON.parse(s); } catch (_) { return fallback; }
}

function uniq(list) {
  const out = [];
  for (const v of list || []) if (typeof v === 'string' && v.trim() && !out.includes(v)) out.push(v);
  return out;
}

// ── Client information from the join request ───────────────────────────────

const SDK_VERSION_RE = /^[\w.+\-/ ]{1,64}$/;

/**
 * Browser and OS from a User-Agent header (coarse: the families IVS reports).
 * Unknown parts are null; a non-browser client (an encoder, a server) has no
 * browser.
 */
function parseUserAgent(ua) {
  const out = { browserName: null, browserVersion: null, osName: null, osVersion: null };
  if (typeof ua !== 'string' || !ua) return out;
  const s = ua.slice(0, 512);
  let m;
  if ((m = s.match(/Edg(?:e|A|iOS)?\/([\d.]+)/))) { out.browserName = 'Edge'; out.browserVersion = m[1]; }
  else if ((m = s.match(/(?:OPR|Opera)\/([\d.]+)/))) { out.browserName = 'Opera'; out.browserVersion = m[1]; }
  else if ((m = s.match(/(?:Firefox|FxiOS)\/([\d.]+)/))) { out.browserName = 'Firefox'; out.browserVersion = m[1]; }
  else if ((m = s.match(/(?:Chrome|CriOS)\/([\d.]+)/))) { out.browserName = 'Chrome'; out.browserVersion = m[1]; }
  else if (/Safari\//.test(s) && (m = s.match(/Version\/([\d.]+)/))) { out.browserName = 'Safari'; out.browserVersion = m[1]; }
  if ((m = s.match(/Windows NT ([\d.]+)/))) { out.osName = 'Windows'; out.osVersion = m[1]; }
  else if ((m = s.match(/(?:iPhone|CPU) OS ([\d_]+)/))) { out.osName = 'iOS'; out.osVersion = m[1].replace(/_/g, '.'); }
  else if ((m = s.match(/Mac OS X ([\d_.]+)/))) { out.osName = 'macOS'; out.osVersion = m[1].replace(/_/g, '.'); }
  else if ((m = s.match(/Android ([\d.]+)/))) { out.osName = 'Android'; out.osVersion = m[1]; }
  else if (/CrOS/.test(s)) out.osName = 'ChromeOS';
  else if (/Linux/.test(s)) out.osName = 'Linux';
  return out;
}

/**
 * What the server knows about the client from a join request: browser and
 * OS from User-Agent, and the SDK version the client reports in the
 * `X-LVS-SDK-Version` header or the `sdkVersion` query parameter (a browser
 * WebSocket cannot set headers).
 */
function clientInfo(headers, query) {
  const h = headers || {};
  const ua = typeof h['user-agent'] === 'string' ? h['user-agent'].slice(0, 256) : null;
  const rawSdk = (typeof h['x-lvs-sdk-version'] === 'string' && h['x-lvs-sdk-version'])
    || (query && typeof query.sdkVersion === 'string' && query.sdkVersion) || null;
  return {
    ...parseUserAgent(ua),
    userAgent: ua,
    sdkVersion: rawSdk && SDK_VERSION_RE.test(rawSdk) ? rawSdk : null,
  };
}

// ── Identity ────────────────────────────────────────────────────────────────

/** The participant a verified stage token belongs to. */
function participantKeyFromClaims(claims) {
  if (!claims) return null;
  for (const id of [claims.participantId, claims.mid]) {
    if (typeof id === 'string' && id.trim()) return id;
  }
  return null;
}

/** Record fields a verified stage token supplies. */
function profileFromClaims(claims) {
  const attrs = claims && claims.attributes && typeof claims.attributes === 'object' && !Array.isArray(claims.attributes)
    && Object.keys(claims.attributes).length ? claims.attributes : null;
  return {
    credential: 'participantToken',
    role: claims && (claims.role === 'publisher' || claims.role === 'subscriber') ? claims.role : null,
    userId: claims && typeof claims.sub === 'string' && claims.sub ? claims.sub : null,
    memberId: claims && typeof claims.mid === 'string' && claims.mid ? claims.mid : null,
    displayName: claims && typeof claims.displayName === 'string' && claims.displayName ? claims.displayName : null,
    attributes: attrs,
    identities: uniq([claims && claims.mid, claims && claims.participantId, claims && claims.sub]),
  };
}

/**
 * The participant id behind a viewer transport's verified token identities.
 * WHEP stamps them as [mid?, participantId?, sub?] with duplicates removed
 * (src/api/channels/whep.js), so three ids name the participantId second;
 * fewer means the participantId claim equals the first (sign() falls back to
 * the memberId when no participantId is given).
 */
function inferParticipantKey(identities) {
  const ids = uniq(identities);
  if (!ids.length) return null;
  return ids.length >= 3 ? ids[1] : ids[0];
}

/** userId / memberId recoverable from a viewer transport's identities. */
function profileFromIdentities(arn, identities) {
  const ids = uniq(identities);
  const out = { identities: ids };
  if (ids.length >= 2) {
    const sub = ids[ids.length - 1];
    if (ids[0] === deriveMemberId(arn, sub)) {
      out.userId = sub;
      out.memberId = ids[0];
    }
  }
  return out;
}

// ── Redis persistence ───────────────────────────────────────────────────────

const RECORD_JSON_FIELDS = new Set(['attributes', 'identities']);

function flattenProfile(profile) {
  const out = {};
  for (const [k, v] of Object.entries(profile || {})) {
    if (v === undefined || v === null) continue;
    if (RECORD_JSON_FIELDS.has(k)) out[k] = JSON.stringify(v);
    else out[k] = String(v);
  }
  return out;
}

class ParticipantStore {
  /**
   * @param {object} opts
   * @param {() => object|null} opts.getClient  node-redis client, or null when Redis is unavailable
   * @param {number} [opts.maxParticipants]
   * @param {number} [opts.retentionSec]
   */
  constructor({ getClient, maxParticipants = readMaxParticipants(), retentionSec = readRetentionSec() } = {}) {
    this._getClient = typeof getClient === 'function' ? getClient : () => null;
    this.maxParticipants = maxParticipants;
    this.retentionSec = retentionSec;
    // This process's pod id; its own connections always count as live.
    this.localPod = null;
  }

  client() {
    try { return this._getClient() || null; } catch (_) { return null; }
  }

  get available() { return Boolean(this.client()); }

  async markPodAlive(pod, ttlSec) {
    const c = this.client();
    if (!c) return;
    await c.set(podKey(pod), '1', { EX: ttlSec });
  }

  /** The pods among `pods` whose process is alive (heartbeat key present). */
  async alivePods(pods) {
    const out = new Set();
    const others = [];
    for (const p of pods) {
      if (!p) continue;
      if (p === this.localPod) out.add(p);
      else if (!others.includes(p)) others.push(p);
    }
    const c = this.client();
    if (!c || !others.length) return out;
    const vals = await c.mGet(others.map(podKey));
    others.forEach((p, i) => { if (vals[i]) out.add(p); });
    return out;
  }

  _expireAll(m, arn, id) {
    const ttl = this.retentionSec;
    m.expire(recKey(arn, id), ttl);
    m.expire(connsKey(arn, id), ttl);
    m.expire(tracksKey(arn, id), ttl);
    m.expire(indexKey(arn), ttl);
    return m;
  }

  async _hasLiveConnection(c, arn, id) {
    const conns = Object.values(await c.hGetAll(connsKey(arn, id)) || {}).map((v) => parseJson(v)).filter(Boolean);
    if (!conns.length) return false;
    const alive = await this.alivePods(conns.map((x) => x.pod));
    return conns.some((x) => alive.has(x.pod));
  }

  async _deleteParticipant(c, arn, id) {
    await c.multi()
      .del([recKey(arn, id), connsKey(arn, id), tracksKey(arn, id)])
      .zRem(indexKey(arn), id)
      .exec();
  }

  /** Make room for one more participant. False when every stored one is connected. */
  async _makeRoom(c, arn) {
    const n = Number(await c.zCard(indexKey(arn)));
    if (n < this.maxParticipants) return true;
    let excess = n - this.maxParticipants + 1;
    let offset = 0;
    while (excess > 0) {
      const ids = await c.zRange(indexKey(arn), offset, offset + EVICTION_SCAN - 1);
      if (!ids.length) return false;
      for (const id of ids) {
        if (excess === 0) break;
        if (await this._hasLiveConnection(c, arn, id)) { offset += 1; continue; }
        await this._deleteParticipant(c, arn, id);
        excess -= 1;
      }
    }
    return true;
  }

  /**
   * Record one connection of a participant, creating it on its first one.
   * @returns {Promise<{ stored: boolean, created: boolean }>}
   */
  async connect(arn, id, { profile = {}, connId, conn, nowMs = Date.now() }) {
    const c = this.client();
    if (!c) return { stored: false, created: false };
    const exists = Number(await c.exists(recKey(arn, id))) === 1;
    if (!exists && !(await this._makeRoom(c, arn))) {
      await c.multi().hSet(metaKey(arn), { truncated: '1' }).expire(metaKey(arn), this.retentionSec).exec();
      return { stored: false, created: false };
    }
    const fields = flattenProfile(profile);
    if (Array.isArray(profile.identities) && exists) {
      const known = parseJson(await c.hGet(recKey(arn, id), 'identities'), []);
      fields.identities = JSON.stringify(uniq([...(Array.isArray(known) ? known : []), ...profile.identities]));
    }
    const iso = new Date(nowMs).toISOString();
    const m = c.multi()
      .hSetNX(recKey(arn, id), 'firstJoinTime', iso)
      .hSetNX(recKey(arn, id), 'firstJoinMs', String(nowMs))
      .hSet(recKey(arn, id), { ...fields, participantId: id, channelArn: arn, lastJoinTime: iso, lastSeenAt: iso })
      .hDel(recKey(arn, id), 'disconnectTime')
      .hSet(connsKey(arn, id), connId, JSON.stringify(conn))
      .zAdd(indexKey(arn), { score: nowMs, value: id }, { NX: true });
    await this._expireAll(m, arn, id).exec();
    return { stored: true, created: !exists };
  }

  /** Drop one connection; the last live one marks the participant disconnected. */
  async disconnect(arn, id, connId, { nowMs = Date.now() } = {}) {
    const c = this.client();
    if (!c) return false;
    await c.hDel(connsKey(arn, id), connId);
    if (Number(await c.exists(recKey(arn, id))) !== 1) return false;
    if (await this._hasLiveConnection(c, arn, id)) return false;
    const iso = new Date(nowMs).toISOString();
    await this._expireAll(c.multi().hSet(recKey(arn, id), { disconnectTime: iso, lastSeenAt: iso }), arn, id).exec();
    return true;
  }

  async putTrack(arn, id, producerId, track) {
    const c = this.client();
    if (!c || Number(await c.exists(recKey(arn, id))) !== 1) return false;
    const m = c.multi()
      .hSet(tracksKey(arn, id), producerId, JSON.stringify(track))
      .hSet(recKey(arn, id), { published: '1' });
    await this._expireAll(m, arn, id).exec();
    return true;
  }

  async patchTrack(arn, id, producerId, fields) {
    const c = this.client();
    if (!c) return false;
    const cur = parseJson(await c.hGet(tracksKey(arn, id), producerId));
    if (!cur) return false;
    await c.hSet(tracksKey(arn, id), producerId, JSON.stringify({ ...cur, ...fields }));
    return true;
  }

  async dropTrack(arn, id, producerId) {
    const c = this.client();
    if (!c) return false;
    await c.hDel(tracksKey(arn, id), producerId);
    return true;
  }

  /** Heartbeat for participants with a connection on this pod: keep their keys and lastSeenAt fresh. */
  async touchMany(list, nowMs = Date.now()) {
    const c = this.client();
    if (!c || !list.length) return;
    const ex = c.multi();
    for (const { arn, id } of list) ex.exists(recKey(arn, id));
    const found = await ex.exec();
    const iso = new Date(nowMs).toISOString();
    const m = c.multi();
    let any = false;
    list.forEach(({ arn, id }, i) => {
      if (Number(found[i]) !== 1) return;
      any = true;
      m.hSet(recKey(arn, id), { lastSeenAt: iso });
      this._expireAll(m, arn, id);
    });
    if (any) await m.exec();
  }

  async exists(arn, id) {
    const c = this.client();
    return Boolean(c && Number(await c.exists(recKey(arn, id))) === 1);
  }

  /** The stored participant (raw), or null. */
  async read(arn, id) {
    const c = this.client();
    if (!c) return null;
    const [rec, conns, tracks] = await c.multi()
      .hGetAll(recKey(arn, id)).hGetAll(connsKey(arn, id)).hGetAll(tracksKey(arn, id)).exec();
    if (!rec || !rec.participantId) return null;
    return { rec, conns: conns || {}, tracks: tracks || {} };
  }

  /** Every stored participant of `arn` (raw), oldest first, plus whether joins were dropped. */
  async readAll(arn) {
    const c = this.client();
    if (!c) return null;
    const [ids, meta] = await c.multi().zRange(indexKey(arn), 0, -1).hGetAll(metaKey(arn)).exec();
    const out = [];
    if (ids && ids.length) {
      const m = c.multi();
      for (const id of ids) m.hGetAll(recKey(arn, id)).hGetAll(connsKey(arn, id)).hGetAll(tracksKey(arn, id));
      const rows = await m.exec();
      const gone = [];
      ids.forEach((id, i) => {
        const rec = rows[i * 3];
        if (!rec || !rec.participantId) { gone.push(id); return; }
        out.push({ rec, conns: rows[i * 3 + 1] || {}, tracks: rows[i * 3 + 2] || {} });
      });
      // Expired records whose index entry outlived them.
      if (gone.length) await c.zRem(indexKey(arn), gone).catch(() => {});
    }
    return { participants: out, truncated: Boolean(meta && meta.truncated === '1') };
  }

  async purge(arn) {
    return purgeParticipants(this.client(), arn);
  }
}

/** Delete every participant record of `arn`. Used by ChannelStore.delete. */
async function purgeParticipants(client, arn) {
  if (!client || !arn) return 0;
  const ids = await client.zRange(indexKey(arn), 0, -1);
  const keys = [indexKey(arn), metaKey(arn)];
  for (const id of ids) keys.push(recKey(arn, id), connsKey(arn, id), tracksKey(arn, id));
  await client.del(keys);
  return ids.length;
}

// ── Record → API view ───────────────────────────────────────────────────────

function parseValues(hash) {
  return Object.entries(hash || {}).map(([k, v]) => ({ key: k, value: parseJson(v) })).filter((e) => e.value);
}

/**
 * The API shape of a stored participant.
 *
 * @param {object} raw  ParticipantStore.read() result
 * @param {object} opts
 * @param {Set<string>} opts.alive  pod processes that are alive
 * @param {object|null} [opts.control]  PublishControl.stateOf() for the participant
 * @param {boolean} [opts.full]  the owner-level view (admin / service / stream key);
 *   otherwise the reduced view a participant token gets
 */
function participantView(raw, { alive, control = null, full = false }) {
  const { rec } = raw;
  const conns = parseValues(raw.conns).filter((e) => alive.has(e.value.pod));
  const tracks = parseValues(raw.tracks).filter((e) => alive.has(e.value.pod));
  const connected = conns.length > 0;
  const role = rec.role === 'publisher' || rec.role === 'subscriber' ? rec.role : null;
  const revoked = Boolean(control && control.state === 'revoked');
  const granted = Boolean(control && control.state === 'granted');
  const view = {
    participantId: rec.participantId,
    channelArn: rec.channelArn,
    userId: rec.userId || null,
    memberId: rec.memberId || null,
    displayName: rec.displayName || null,
    attributes: parseJson(rec.attributes, {}) || {},
    state: connected ? 'CONNECTED' : 'DISCONNECTED',
    published: rec.published === '1',
    publishing: tracks
      .map((e) => ({
        producerId: e.key,
        kind: e.value.kind || null,
        source: e.value.source || null,
        muted: typeof e.value.muted === 'boolean' ? e.value.muted : null,
      }))
      .sort((a, b) => (a.producerId < b.producerId ? -1 : a.producerId > b.producerId ? 1 : 0)),
    role,
    capabilities: !revoked && (role === 'publisher' || granted) ? ['PUBLISH', 'SUBSCRIBE'] : ['SUBSCRIBE'],
    firstJoinTime: rec.firstJoinTime || null,
    disconnectTime: connected ? null : (rec.disconnectTime || rec.lastSeenAt || rec.lastJoinTime || rec.firstJoinTime || null),
  };
  if (!full) return view;
  const count = (kind) => conns.filter((e) => e.value.kind === kind).length;
  return {
    ...view,
    publishRevoked: revoked,
    publishPermission: control ? {
      state: control.state, reason: control.reason || null, by: control.by || null, at: control.at || null,
    } : null,
    credential: rec.credential || null,
    identities: parseJson(rec.identities, []) || [],
    connections: { stageSocket: count('stage-socket'), whip: count('whip'), whep: count('whep') },
    sdkVersion: rec.sdkVersion || null,
    browserName: rec.browserName || null,
    browserVersion: rec.browserVersion || null,
    osName: rec.osName || null,
    osVersion: rec.osVersion || null,
    userAgent: rec.userAgent || null,
  };
}

// ── Per-pod tracking ────────────────────────────────────────────────────────

const localKey = (arn, id) => `${arn}\u0000${id}`;

class ParticipantTracker {
  /**
   * @param {object} opts
   * @param {ParticipantStore} opts.store
   * @param {object} [opts.deps]  API dependency bag (channelRouter, nodeId,
   *   streamEventsHub are read from it when needed)
   * @param {number} [opts.heartbeatMs]
   * @param {() => number} [opts.now]
   */
  constructor({ store, deps = {}, heartbeatMs = HEARTBEAT_MS, now = Date.now } = {}) {
    this.store = store;
    this.deps = deps;
    this.heartbeatMs = heartbeatMs;
    this._now = now;
    this._boot = crypto.randomBytes(6).toString('hex');
    this._pod = null;
    this.local = new Map();      // localKey → { arn, id, conns: Set<connId> }
    this.producers = new Map();  // producerId → { arn, id }
    this._chains = new Map();    // arn → latest queued write
    this._timer = null;
    this._hubUnsubscribe = null;
    this._observed = new WeakSet();
    this._ensureHubSubscription();
  }

  nodeId() {
    const r = this.deps.channelRouter;
    return this.deps.nodeId || (r && r.nodeId) || process.env.NODE_ID || 'local';
  }

  /** `<nodeId>#<boot>` of this process, fixed at first use. */
  pod() {
    if (!this._pod) {
      this._pod = `${this.nodeId()}#${this._boot}`;
      this.store.localPod = this._pod;
    }
    return this._pod;
  }

  _ensureHubSubscription() {
    if (this._hubUnsubscribe) return;
    const hub = this.deps.streamEventsHub;
    if (!hub || typeof hub.subscribeAll !== 'function') return;
    this._hubUnsubscribe = hub.subscribeAll({
      _isInternal: true,
      emit: (name, msg) => {
        if (name !== 'stream-event' || !msg || msg.type !== 'producer.state-changed') return;
        const d = msg.data || {};
        if (d.producerId && d.state) this.trackStateChanged(d.producerId, d.state);
      },
    });
  }

  _queue(arn, what, fn) {
    const prev = this._chains.get(arn) || Promise.resolve();
    const next = prev.then(fn).catch((err) => {
      log.warn({ arn, err: err && err.message }, `participant ${what} failed`);
    });
    this._chains.set(arn, next);
    next.then(() => { if (this._chains.get(arn) === next) this._chains.delete(arn); });
    return next;
  }

  /** Wait for queued writes for `arn` (tests, request handlers). */
  async flush(arn) {
    for (;;) {
      const chain = this._chains.get(arn);
      if (!chain) return;
      await chain;
      await new Promise((r) => setImmediate(r));
    }
  }

  /** Heartbeat key lifetime: three beats (the default beat when beats are off). */
  _podTtlSec() {
    const beat = this.heartbeatMs > 0 ? this.heartbeatMs : HEARTBEAT_MS;
    return Math.max(1, Math.ceil((beat * POD_TTL_BEATS) / 1000));
  }

  _ensureHeartbeat() {
    if (this._timer || this.heartbeatMs <= 0) return;
    this._timer = setInterval(() => { this._beat().catch(() => {}); }, this.heartbeatMs);
    if (this._timer.unref) this._timer.unref();
  }

  async _beat() {
    if (!this.store.available) return;
    await this.store.markPodAlive(this.pod(), this._podTtlSec());
    const list = [...this.local.values()].map(({ arn, id }) => ({ arn, id }));
    if (list.length) await this.store.touchMany(list, this._now());
  }

  /**
   * A connection of a participant opened on this pod.
   * @param {object} c
   * @param {string} c.arn
   * @param {string} c.participantId
   * @param {string} c.connId       unique per connection (transport id, socket id)
   * @param {'stage-socket'|'whip'|'whep'} c.kind
   * @param {object} [c.profile]    record fields (identity, attributes, client info)
   */
  connectionOpened({ arn, participantId, connId, kind, profile = {} }) {
    if (!arn || !participantId || !connId) return Promise.resolve();
    this._ensureHubSubscription();
    this._ensureHeartbeat();
    const k = localKey(arn, participantId);
    let entry = this.local.get(k);
    if (!entry) { entry = { arn, id: participantId, conns: new Set() }; this.local.set(k, entry); }
    entry.conns.add(connId);
    const pod = this.pod();
    const nowMs = this._now();
    const conn = { pod, kind, since: new Date(nowMs).toISOString() };
    return this._queue(arn, 'join', async () => {
      if (!this.store.available) return;
      if (!this._podMarked) {
        await this.store.markPodAlive(pod, this._podTtlSec());
        this._podMarked = true;
      }
      const r = await this.store.connect(arn, participantId, { profile, connId, conn, nowMs });
      if (!r.stored) log.warn({ arn, participantId }, 'participant not stored: every stored participant of the channel is connected (LVS_PARTICIPANTS_MAX)');
    });
  }

  /** A connection of a participant on this pod closed. */
  connectionClosed({ arn, participantId, connId }) {
    if (!arn || !participantId || !connId) return Promise.resolve();
    const k = localKey(arn, participantId);
    const entry = this.local.get(k);
    if (entry) {
      entry.conns.delete(connId);
      if (!entry.conns.size) this.local.delete(k);
    }
    const nowMs = this._now();
    return this._queue(arn, 'leave', () => this.store.disconnect(arn, participantId, connId, { nowMs }));
  }

  /** A producer of a participant started on this pod. */
  trackStarted({ arn, participantId, producerId, kind, source, muted }) {
    if (!arn || !participantId || !producerId) return Promise.resolve();
    this.producers.set(producerId, { arn, id: participantId });
    const track = {
      kind: kind || null,
      source: source || null,
      muted: typeof muted === 'boolean' ? muted : null,
      pod: this.pod(),
      since: new Date(this._now()).toISOString(),
    };
    return this._queue(arn, 'track start', () => this.store.putTrack(arn, participantId, producerId, track));
  }

  trackEnded(producerId) {
    const p = this.producers.get(producerId);
    if (!p) return Promise.resolve();
    this.producers.delete(producerId);
    return this._queue(p.arn, 'track end', () => this.store.dropTrack(p.arn, p.id, producerId));
  }

  trackStateChanged(producerId, state) {
    const p = this.producers.get(producerId);
    if (!p || !state || typeof state.muted !== 'boolean') return Promise.resolve();
    return this._queue(p.arn, 'track state', () => this.store.patchTrack(p.arn, p.id, producerId, { muted: state.muted }));
  }

  /**
   * Follow this pod's WHEP viewer transports. TransportManager announces a
   * transport before WHEP stamps the token identities on its entry, so the
   * entry is read on the next turn of the event loop.
   */
  observeTransports(tm) {
    if (!tm || typeof tm.on !== 'function' || this._observed.has(tm)) return;
    this._observed.add(tm);
    tm.on('transportCreated', ({ transportId, type, roomId } = {}) => {
      if (type !== 'consumer' || !roomId || !transportId) return;
      setImmediate(() => this._onViewerTransport(tm, transportId, roomId));
    });
  }

  _onViewerTransport(tm, transportId, arn) {
    const entry = tm.transports && typeof tm.transports.get === 'function' ? tm.transports.get(transportId) : null;
    const ids = entry && Array.isArray(entry.tokenIdentities) ? uniq(entry.tokenIdentities) : [];
    if (!ids.length) return; // an anonymous viewer is not a participant
    const connId = `whep-${transportId}`;
    const state = { closed: false, id: null };
    const transport = entry.transport;
    const onClose = () => {
      state.closed = true;
      if (state.id) this.connectionClosed({ arn, participantId: state.id, connId });
    };
    if (transport && transport.closed) return;
    if (transport && transport.observer && typeof transport.observer.once === 'function') transport.observer.once('close', onClose);
    this._queue(arn, 'viewer join', async () => {
      if (state.closed) return;
      // An existing record named by one of the identities wins (the stage
      // socket or WHIP already keyed it from the full token); otherwise the
      // id is inferred from the identity list.
      const inferred = inferParticipantKey(ids);
      let id = inferred;
      for (const candidate of [inferred, ...ids]) {
        if (await this.store.exists(arn, candidate)) { id = candidate; break; }
      }
      if (state.closed) return;
      state.id = id;
      this.connectionOpened({
        arn, participantId: id, connId, kind: 'whep',
        profile: { credential: 'participantToken', ...profileFromIdentities(arn, ids) },
      });
    });
  }

  /**
   * Follow the stage sockets of a stage WebSocket server
   * (src/ws/stageWsServer.js attach() result). A socket counts from its
   * first `subscribe-channel` frame whose token verifies for the socket's
   * channel (the same check the server makes) until it closes; a socket the
   * server then refuses (a kicked participant) closes at once.
   */
  attachStageSockets(wss) {
    if (!wss || typeof wss.on !== 'function') return;
    wss.on('connection', (ws, req, ctx) => {
      const arn = ctx && ctx.arn;
      if (!arn || !ws || typeof ws.on !== 'function') return;
      let query = {};
      try { query = url.parse((req && req.url) || '', true).query || {}; } catch (_) { query = {}; }
      const info = clientInfo(req && req.headers, query);
      let tracked = null;
      let pending = false;
      let closed = false;
      ws.on('message', async (raw) => {
        if (tracked || pending) return;
        let msg;
        try { msg = JSON.parse(raw.toString()); } catch (_) { return; }
        if (!msg || msg.type !== 'subscribe-channel' || typeof msg.token !== 'string' || !msg.token) return;
        pending = true;
        let claims = null;
        try { claims = await verifyAny(msg.token); } catch (_) { claims = null; }
        pending = false;
        // '*' is the INSECURE_DEV_MODE admin wildcard: an operator, not a participant.
        if (closed || !claims || claims.arn !== arn) return;
        const id = participantKeyFromClaims(claims);
        if (!id) return;
        tracked = { id, connId: `ws-${crypto.randomBytes(8).toString('hex')}` };
        this.connectionOpened({
          arn, participantId: id, connId: tracked.connId, kind: 'stage-socket',
          profile: { ...profileFromClaims(claims), ...info },
        });
      });
      ws.once('close', () => {
        closed = true;
        if (tracked) this.connectionClosed({ arn, participantId: tracked.id, connId: tracked.connId });
      });
    });
  }

  // ── Reads ──────────────────────────────────────────────────────────────

  async _alive(raws) {
    const pods = [];
    for (const raw of raws) {
      for (const v of [...Object.values(raw.conns || {}), ...Object.values(raw.tracks || {})]) {
        const p = parseJson(v);
        if (p && p.pod) pods.push(p.pod);
      }
    }
    this.pod();
    return this.store.alivePods(pods);
  }

  /** Stored participants of `arn` with the set of live pods: { participants, alive, truncated } or null. */
  async readAll(arn) {
    await this.flush(arn);
    const all = await this.store.readAll(arn);
    if (!all) return null;
    return { ...all, alive: await this._alive(all.participants) };
  }

  /** One stored participant with the set of live pods: { raw, alive } or null. */
  async read(arn, id) {
    await this.flush(arn);
    const raw = await this.store.read(arn, id);
    if (!raw) return null;
    return { raw, alive: await this._alive([raw]) };
  }

  stop() {
    if (this._timer) { clearInterval(this._timer); this._timer = null; }
    if (this._hubUnsubscribe) { this._hubUnsubscribe(); this._hubUnsubscribe = null; }
  }
}

// One tracker per dependency bag (the channels router and app.js share it).
const _trackers = new WeakMap();

/**
 * The tracker for `deps`, built on first use. Redis is the channel store's
 * client (deps.channelRedis), else deps.redisMesh's, read per call so a
 * connection that comes up later is used.
 */
function participantsFor(deps) {
  if (deps.participants) return deps.participants;
  let t = _trackers.get(deps);
  if (!t) {
    const store = new ParticipantStore({
      getClient: () => {
        for (const mesh of [deps.channelRedis, deps.redisMesh]) {
          if (mesh && mesh.client && mesh.connected !== false) return mesh.client;
        }
        return null;
      },
    });
    t = new ParticipantTracker({ store, deps });
    _trackers.set(deps, t);
  }
  return t;
}

module.exports = {
  ParticipantStore,
  ParticipantTracker,
  participantsFor,
  purgeParticipants,
  participantView,
  parseUserAgent,
  clientInfo,
  participantKeyFromClaims,
  profileFromClaims,
  inferParticipantKey,
  profileFromIdentities,
  readMaxParticipants,
  readRetentionSec,
  keys: { indexKey, metaKey, recKey, connsKey, tracksKey, podKey },
  DEFAULT_MAX_PARTICIPANTS,
  DEFAULT_RETENTION_SEC,
  HEARTBEAT_MS,
};
