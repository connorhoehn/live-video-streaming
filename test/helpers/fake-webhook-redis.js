'use strict';
// In-memory stand-in for the channel-mesh Redis (RedisMeshState shape:
// { connected, client }) covering the commands webhookDispatcher uses.
// Several mesh objects can share one store (`fakeWebhookRedis(store)`) to
// model several pods on one Redis. Replies follow node-redis v5 (numbers,
// not booleans, for HSETNX/HDEL/LREM).

function createStore() {
  return { hashes: new Map(), lists: new Map(), zsets: new Map(), strings: new Map(), ttls: new Map() };
}

function fakeWebhookRedis(store = createStore()) {
  const hash = (k) => { if (!store.hashes.has(k)) store.hashes.set(k, new Map()); return store.hashes.get(k); };
  const list = (k) => { if (!store.lists.has(k)) store.lists.set(k, []); return store.lists.get(k); };
  const zset = (k) => { if (!store.zsets.has(k)) store.zsets.set(k, []); return store.zsets.get(k); };
  const mesh = {
    connected: true,
    store,
    client: {
      async hSet(k, f, v) { const h = hash(k); const n = h.has(f) ? 0 : 1; h.set(f, String(v)); return n; },
      async hSetNX(k, f, v) { const h = hash(k); if (h.has(f)) return 0; h.set(f, String(v)); return 1; },
      async hGet(k, f) { const h = store.hashes.get(k); return h && h.has(f) ? h.get(f) : null; },
      async hDel(k, f) { const h = store.hashes.get(k); return h && h.delete(f) ? 1 : 0; },
      async hGetAll(k) { return Object.fromEntries(store.hashes.get(k) || []); },
      async incr(k) { const v = Number(store.strings.get(k) || 0) + 1; store.strings.set(k, String(v)); return v; },
      async expire(k, sec) { store.ttls.set(k, sec); return 1; },
      async lPush(k, v) { const l = list(k); l.unshift(v); return l.length; },
      async lTrim(k, start, stop) {
        const l = list(k);
        const end = stop < 0 ? l.length + stop : stop;
        store.lists.set(k, l.slice(start, end + 1));
        return 'OK';
      },
      async lRange(k, start, stop) {
        const l = store.lists.get(k) || [];
        const end = stop < 0 ? l.length + stop : stop;
        return l.slice(start, end + 1);
      },
      async lRem(k, count, v) {
        const l = store.lists.get(k) || [];
        const i = l.indexOf(v);
        if (i < 0) return 0;
        l.splice(i, 1);
        return 1;
      },
      async zAdd(k, members) {
        const z = zset(k);
        for (const m of members) z.push({ score: m.score, value: m.value });
        return members.length;
      },
      async zRangeByScore(k, min, max, opts) {
        let out = (store.zsets.get(k) || []).slice().sort((a, b) => a.score - b.score)
          .filter(e => e.score >= Number(min) && e.score <= Number(max));
        if (opts && opts.LIMIT) out = out.slice(opts.LIMIT.offset, opts.LIMIT.offset + opts.LIMIT.count);
        return out.map(e => e.value);
      },
      async zRem(k, member) {
        const z = store.zsets.get(k) || [];
        const i = z.findIndex(e => e.value === member);
        if (i < 0) return 0;
        z.splice(i, 1);
        return 1;
      },
      async scan() { return { cursor: '0', keys: [] }; },
    },
  };
  return mesh;
}

module.exports = { fakeWebhookRedis, createStore };
