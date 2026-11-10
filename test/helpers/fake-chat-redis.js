'use strict';

/**
 * In-memory stand-in for the Redis mesh ChatHub uses: strings, lists, sets,
 * a counter and pub/sub. Several meshes made from one store share keys and
 * the bus, which is how the chat tests model two pods.
 *
 * EVAL is not implemented, so ChatSendLimiter falls back to its in-memory
 * limiter (per pod), which is the documented behaviour without Lua.
 */

function makeStore() {
  return { kv: new Map(), subs: new Map() };
}

function normRange(len, start, stop) {
  let s = start < 0 ? len + start : start;
  let e = stop < 0 ? len + stop : stop;
  if (s < 0) s = 0;
  if (e >= len) e = len - 1;
  return [s, e];
}

function makeClient(store) {
  const { kv, subs } = store;
  const list = (k) => { const v = kv.get(k); return Array.isArray(v) ? v : null; };
  return {
    isOpen: true,
    async get(k) { const v = kv.get(k); return typeof v === 'string' ? v : null; },
    async set(k, v) { kv.set(k, String(v)); return 'OK'; },
    async del(keys) {
      let n = 0;
      for (const k of [].concat(keys)) if (kv.delete(k)) n += 1;
      return n;
    },
    async incr(k) {
      const n = (parseInt(kv.get(k) || '0', 10) || 0) + 1;
      kv.set(k, String(n));
      return n;
    },
    async rPush(k, v) {
      const l = list(k) || [];
      l.push(v);
      kv.set(k, l);
      return l.length;
    },
    async lTrim(k, start, stop) {
      const l = list(k);
      if (!l) return 'OK';
      const [s, e] = normRange(l.length, start, stop);
      const kept = s > e ? [] : l.slice(s, e + 1);
      if (kept.length === 0) kv.delete(k); else kv.set(k, kept);
      return 'OK';
    },
    async lRange(k, start, stop) {
      const l = list(k);
      if (!l) return [];
      const [s, e] = normRange(l.length, start, stop);
      return s > e ? [] : l.slice(s, e + 1);
    },
    async lRem(k, count, value) {
      const l = list(k);
      if (!l) return 0;
      let removed = 0;
      for (let i = 0; i < l.length && (count === 0 || removed < Math.abs(count));) {
        if (l[i] === value) { l.splice(i, 1); removed++; } else i++;
      }
      return removed;
    },
    async sAdd(k, v) { const st = kv.get(k) instanceof Set ? kv.get(k) : new Set(); st.add(v); kv.set(k, st); return 1; },
    async sIsMember(k, v) { const st = kv.get(k); return st instanceof Set && st.has(v); },
    async sMembers(k) { const st = kv.get(k); return st instanceof Set ? [...st] : []; },
    async zScore() { return null; },
    async publish(channel, payload) {
      const set = subs.get(channel);
      if (!set) return 0;
      for (const cb of [...set]) queueMicrotask(() => cb(payload));
      return set.size;
    },
    async subscribe(channel, cb) {
      let s = subs.get(channel);
      if (!s) { s = new Set(); subs.set(channel, s); }
      s.add(cb);
    },
    async quit() {},
  };
}

/** A connected mesh over `store` (pass the same store to model another pod). */
function makeMesh(store = makeStore()) {
  const client = makeClient(store);
  return {
    connected: true,
    client,
    store,
    duplicateForPubSub() {
      const sub = makeClient(store);
      sub.isOpen = false;
      sub.connect = async () => { sub.isOpen = true; };
      return sub;
    },
  };
}

module.exports = { makeStore, makeMesh };
