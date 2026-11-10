'use strict';

/**
 * In-memory stand-in for the Redis that QuotaEnforcer talks to: strings,
 * sorted sets and hashes, and EVAL of the enforcer's own Lua scripts
 * (QuotaEnforcer._scripts), each run here as the equivalent JS. An unknown
 * script throws, so a new script cannot silently no-op.
 *
 * Shape matches what QuotaEnforcer reads: `{ connected, client }` with the
 * node-redis v5 `eval(script, { keys, arguments })` signature.
 */

const { _scripts: S } = require('../../src/services/quotaEnforcer');

function fakeQuotaRedis() {
  const strings = new Map();
  const zsets = new Map();
  const hashes = new Map();
  const z = (k) => { if (!zsets.has(k)) zsets.set(k, new Map()); return zsets.get(k); };
  const h = (k) => { if (!hashes.has(k)) hashes.set(k, new Map()); return hashes.get(k); };

  function prune(zk, hk, at) {
    const set = z(zk);
    for (const [m, score] of [...set]) {
      if (score <= at) { set.delete(m); h(hk).delete(m); }
    }
  }

  function evalScript(script, keys, args) {
    switch (script) {
      case S.INCR_WITH_TTL_LUA: {
        const v = (parseInt(strings.get(keys[0]), 10) || 0) + 1;
        strings.set(keys[0], String(v));
        return v;
      }
      case S.DECR_WITH_FLOOR_LUA: {
        const v = Math.max(0, (parseInt(strings.get(keys[0]), 10) || 0) - 1);
        strings.set(keys[0], String(v));
        return v;
      }
      case S.CHECK_INCR_WITH_TTL_LUA: {
        const v = (parseInt(strings.get(keys[0]), 10) || 0) + 1;
        if (v > Number(args[0])) return -1;
        strings.set(keys[0], String(v));
        return v;
      }
      case S.SLOT_ACQUIRE_LUA: {
        const [at, expiry, member, owner] = args;
        prune(keys[0], keys[1], Number(at));
        const added = z(keys[0]).has(member) ? 0 : 1;
        z(keys[0]).set(member, Number(expiry));
        h(keys[1]).set(member, owner);
        return [added, z(keys[0]).size];
      }
      case S.SLOT_RELEASE_LUA: {
        const [at, member, owner] = args;
        prune(keys[0], keys[1], Number(at));
        const cur = h(keys[1]).get(member);
        let removed = 0;
        if (owner === '' || cur === undefined || cur === owner) {
          removed = z(keys[0]).delete(member) ? 1 : 0;
          h(keys[1]).delete(member);
        }
        return [removed, z(keys[0]).size];
      }
      case S.SLOT_REFRESH_LUA: {
        const [at, member, owner, expiry] = args;
        prune(keys[0], keys[1], Number(at));
        if (h(keys[1]).get(member) !== owner) return 0;
        z(keys[0]).set(member, Number(expiry));
        return 1;
      }
      case S.SLOT_COUNT_LUA: {
        const [at, member] = args;
        prune(keys[0], keys[1], Number(at));
        return [z(keys[0]).size, member !== '' && z(keys[0]).has(member) ? 1 : 0];
      }
      default:
        throw new Error(`fakeQuotaRedis: unknown script ${String(script).slice(0, 60)}`);
    }
  }

  const client = {
    async get(k) { return strings.has(k) ? strings.get(k) : null; },
    async set(k, v) { strings.set(k, String(v)); return 'OK'; },
    async del(k) {
      let n = 0;
      for (const m of [strings, zsets, hashes]) if (m.delete(k)) n += 1;
      return n;
    },
    async keys(pattern) {
      const re = new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`);
      return [...strings.keys(), ...zsets.keys(), ...hashes.keys()].filter((k) => re.test(k));
    },
    async eval(script, { keys = [], arguments: args = [] } = {}) {
      return evalScript(script, keys, args.map(String));
    },
  };
  return { connected: true, client, _state: { strings, zsets, hashes } };
}

module.exports = { fakeQuotaRedis };
