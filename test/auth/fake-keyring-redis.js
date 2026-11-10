'use strict';

/**
 * In-memory stand-in for the node-redis v5 commands the shared key set uses
 * (src/auth/sharedKeySet.js): GET, MGET, INCR, HSET, HGET, HGETALL, HDEL.
 * Two keyring instances given the same FakeKeyringRedis behave like two pods
 * sharing one Redis.
 *
 * Fault injection:
 *   - `down = true`   every command rejects (connection refused)
 *   - `hang = true`   every command stays pending (a stalled socket)
 *   - `flush()`       drop everything (Redis restarted without persistence)
 *   - `ops`           log of every command issued, e.g. 'HGET lvs:jwks:keys'
 */
class FakeKeyringRedis {
  constructor() {
    this.strings = new Map();
    this.hashes = new Map();
    this.ops = [];
    this.down = false;
    this.hang = false;
    this.isReady = true;
  }

  async _op(name, key, fn) {
    this.ops.push(`${name} ${key}`);
    if (this.hang) return new Promise(() => {});
    if (this.down) throw new Error('connect ECONNREFUSED 127.0.0.1:6379');
    return fn();
  }

  _hash(key) {
    if (!this.hashes.has(key)) this.hashes.set(key, new Map());
    return this.hashes.get(key);
  }

  get(key) { return this._op('GET', key, () => (this.strings.has(key) ? this.strings.get(key) : null)); }

  mGet(keys) {
    return this._op('MGET', keys.join(','), () => keys.map((k) => (this.strings.has(k) ? this.strings.get(k) : null)));
  }

  incr(key) {
    return this._op('INCR', key, () => {
      const n = parseInt(this.strings.get(key) || '0', 10) + 1;
      this.strings.set(key, String(n));
      return n;
    });
  }

  hSet(key, field, value) {
    return this._op('HSET', key, () => {
      const h = this._hash(key);
      const added = h.has(field) ? 0 : 1;
      h.set(field, String(value));
      return added;
    });
  }

  hGet(key, field) {
    return this._op('HGET', key, () => {
      const h = this.hashes.get(key);
      return h && h.has(field) ? h.get(field) : null;
    });
  }

  hGetAll(key) {
    return this._op('HGETALL', key, () => Object.fromEntries(this.hashes.get(key) || []));
  }

  hDel(key, fields) {
    return this._op('HDEL', key, () => {
      const h = this.hashes.get(key);
      if (!h) return 0;
      let n = 0;
      for (const f of [].concat(fields)) if (h.delete(f)) n += 1;
      return n;
    });
  }

  flush() {
    this.strings.clear();
    this.hashes.clear();
  }

  count(prefix) {
    return this.ops.filter((o) => o.startsWith(prefix)).length;
  }
}

module.exports = { FakeKeyringRedis };
