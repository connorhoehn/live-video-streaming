'use strict';

/**
 * Per-participant publish permission on a channel: revoke publishing without
 * a kick, and grant it back (the explicit promote path). AWS IVS has no
 * direct equivalent; it is what a co-host / guest-invite flow needs (BACKLOG
 * IVS-11, INT-4).
 *
 * A revocation is keyed by every identity the participant's tokens carry
 * (the per-join participantId, the memberId `mid` and the app user id `sub`),
 * so a WHIP POST with any token naming one of them is refused, whatever id
 * the WHIP asks to publish under. A grant replaces the revocation.
 *
 * Storage (Redis, the channel store's client), all with a TTL so entries do
 * not accumulate (LVS_PUBLISH_CONTROL_TTL_SECONDS, default 24 h):
 *   publishcontrol:{<arn>}:id:<identity>  STRING JSON { state: 'revoked'|'granted',
 *                                         participantId, reason, by, at }
 *   publishcontrol:{<arn>}:ids            SET    identities with an entry (purge index)
 * The entries are what WHIP checks, so a revocation holds on every pod and
 * across pod restarts until it is granted back or expires.
 *
 * Propagation: every change is published on the cluster pub/sub topic
 * `publish-control` (the deny list's mechanism, src/services/denyList.js),
 * and the writing pod's own subscribers run at once. Each pod's
 * PublishControlWatcher (src/workers/publishControlWatcher.js) closes its own
 * producer transports of a revoked participant; viewer transports and stage
 * sockets are left alone.
 */

const DEFAULT_TTL_SEC = 24 * 60 * 60;
const MAX_TTL_SEC = 14 * 24 * 60 * 60;
const PUBSUB_TOPIC = 'publish-control';
const STATES = new Set(['revoked', 'granted']);

const keyBase = (arn) => `publishcontrol:{${arn}}`;
const idKey = (arn, identity) => `${keyBase(arn)}:id:${identity}`;
const idsKey = (arn) => `${keyBase(arn)}:ids`;

/** LVS_PUBLISH_CONTROL_TTL_SECONDS: positive integer, at most 14 days. */
function readTtlSec(env = process.env) {
  const raw = env.LVS_PUBLISH_CONTROL_TTL_SECONDS;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_TTL_SEC;
  const n = Number(String(raw).trim());
  if (!Number.isInteger(n) || n < 1) return DEFAULT_TTL_SEC;
  return Math.min(n, MAX_TTL_SEC);
}

function parseEntry(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  try {
    const v = JSON.parse(raw);
    return v && STATES.has(v.state) ? v : null;
  } catch (_) {
    return null;
  }
}

function uniqueIdentities(list) {
  const out = [];
  for (const id of list || []) {
    if (typeof id === 'string' && id.trim() && !out.includes(id)) out.push(id);
  }
  return out;
}

class PublishControl {
  /**
   * @param {object} opts
   * @param {object} opts.redisMesh        { client, connected } (the channel store's Redis)
   * @param {object} [opts.clusterAdapter] exposes .pubsub.publish/subscribe
   * @param {string} [opts.nodeId]         this pod (suppresses the echo of its own publishes)
   * @param {number} [opts.ttlSec]
   */
  constructor({ redisMesh, clusterAdapter, nodeId, ttlSec } = {}) {
    this.redis = redisMesh || null;
    this.clusterAdapter = clusterAdapter || null;
    this.nodeId = nodeId || null;
    this.ttlSec = ttlSec || readTtlSec();
    this._localSubs = new Set();
    this._clusterSubId = null;
  }

  get connected() { return Boolean(this.redis && this.redis.connected && this.redis.client); }
  get client() { return this.redis.client; }

  /**
   * Hear every change: this pod's own writes at once, other pods' over the
   * cluster topic. Handler: ({ action: 'revoke'|'grant', arn, participantId,
   * identities, reason, by, sourceNodeId, at }) => void
   * @returns {function} unsubscribe
   */
  subscribe(handler) {
    if (typeof handler !== 'function') return () => undefined;
    this._localSubs.add(handler);
    this._wireClusterSubscriber();
    return () => { this._localSubs.delete(handler); };
  }

  /** Call again once a cluster adapter is set after construction. */
  _wireClusterSubscriber() {
    if (this._clusterSubId || !this._localSubs.size || !this.clusterAdapter || !this.clusterAdapter.pubsub) return;
    this._clusterSubId = this.clusterAdapter.pubsub.subscribe(PUBSUB_TOPIC, (_topic, payload) => {
      if (!payload || typeof payload !== 'object') return;
      if (payload.sourceNodeId && payload.sourceNodeId === this.nodeId) return;
      this._fanOutLocal(payload);
    });
  }

  setClusterAdapter(clusterAdapter) {
    this.clusterAdapter = clusterAdapter || null;
    this._wireClusterSubscriber();
  }

  _fanOutLocal(event) {
    for (const handler of this._localSubs) {
      try { handler(event); } catch (_) { /* a listener error must not stop the others */ }
    }
  }

  _broadcast(event) {
    this._fanOutLocal(event);
    if (!this.clusterAdapter || !this.clusterAdapter.pubsub) return;
    try {
      const p = this.clusterAdapter.pubsub.publish(PUBSUB_TOPIC, event);
      if (p && typeof p.catch === 'function') p.catch(() => undefined);
    } catch (_) { /* best-effort, as the deny list */ }
  }

  /**
   * The stored entry per identity (null where none).
   * @returns {Promise<Map<string, object|null>>}
   */
  async entries(arn, identities) {
    const ids = uniqueIdentities(identities);
    const out = new Map();
    if (!this.connected || !arn || !ids.length) return out;
    const raw = await this.client.mGet(ids.map((id) => idKey(arn, id)));
    ids.forEach((id, i) => out.set(id, parseEntry(raw[i])));
    return out;
  }

  /**
   * The participant's effective permission across `identities`: a revocation
   * on any of them wins over a grant; null when none has an entry.
   */
  async stateOf(arn, identities) {
    let granted = null;
    for (const entry of (await this.entries(arn, identities)).values()) {
      if (!entry) continue;
      if (entry.state === 'revoked') return entry;
      granted = granted || entry;
    }
    return granted;
  }

  /** The revocation that blocks a publish under any of `identities`, or null. */
  async revokedFor(arn, identities) {
    const s = await this.stateOf(arn, identities);
    return s && s.state === 'revoked' ? s : null;
  }

  async _set(arn, state, { participantId, identities, reason, by }) {
    const ids = uniqueIdentities([participantId, ...(identities || [])]);
    if (!this.connected || !arn || !ids.length) return { changed: false, identities: ids, entry: null };
    const before = await this.entries(arn, ids);
    const at = new Date().toISOString();
    const entry = { state, participantId, reason: reason || null, by: by || null, at };
    const m = this.client.multi();
    for (const id of ids) m.set(idKey(arn, id), JSON.stringify(entry), { EX: this.ttlSec });
    m.sAdd(idsKey(arn), ids);
    m.expire(idsKey(arn), this.ttlSec);
    await m.exec();
    const changed = ids.some((id) => !before.get(id) || before.get(id).state !== state);
    this._broadcast({
      action: state === 'revoked' ? 'revoke' : 'grant',
      arn, participantId, identities: ids, reason: entry.reason, by: entry.by,
      sourceNodeId: this.nodeId, at: Date.now(),
    });
    return { changed, identities: ids, entry };
  }

  /**
   * Revoke publishing for a participant. Writes an entry per identity and
   * tells every pod to close the participant's producer transports.
   * @returns {Promise<{ changed: boolean, identities: string[], entry: object|null }>}
   *   changed: false when every identity was already revoked
   */
  revoke(arn, opts) { return this._set(arn, 'revoked', opts); }

  /** Grant publishing back (replaces a revocation; marks a promotion). */
  grant(arn, opts) { return this._set(arn, 'granted', opts); }

  /** Delete every entry of `arn` (channel deletion). */
  async purge(arn) {
    return purgePublishControl(this.connected ? this.client : null, arn);
  }
}

/** Delete every publish-control entry of `arn`. Used by ChannelStore.delete. */
async function purgePublishControl(client, arn) {
  if (!client || !arn) return 0;
  const ids = await client.sMembers(idsKey(arn));
  await client.del([idsKey(arn), ...ids.map((id) => idKey(arn, id))]);
  return ids.length;
}

PublishControl.PUBSUB_TOPIC = PUBSUB_TOPIC;

module.exports = {
  PublishControl,
  purgePublishControl,
  readTtlSec,
  keys: { idKey, idsKey },
  PUBSUB_TOPIC,
  DEFAULT_TTL_SEC,
  MAX_TTL_SEC,
};
