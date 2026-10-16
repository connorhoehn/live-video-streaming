'use strict';

/**
 * In-memory stand-in for the Redis port distributed-core's `FencedLease`
 * talks to (`command(...args)`). It recognises the library's own scripts
 * (`FENCED_LEASE_SCRIPTS`) by identity and interprets them, plus the plain
 * GET / PTTL / DEL / SET the SFU uses. Keys expire on wall-clock time.
 *
 * Fault injection for failover tests:
 *   - `steal(key, owner)`   overwrite the owner key (a renewal is then refused)
 *   - `expire(key)`         drop the key now (as if its TTL ran out)
 *   - `pause()` / `resume()` hold every command until resume (a Redis stall)
 *   - `failNext(n)`         reject the next n commands
 *   - `ops`                 log of every command name issued
 */

const { FENCED_LEASE_SCRIPTS } = require('distributed-core/cluster/leases');

class FakeLeaseRedis {
  constructor({ now = () => Date.now() } = {}) {
    this.now = now;
    this.data = new Map(); // key -> { value, expiresAt|null }
    this.ops = [];
    this._paused = null;
    this._failNext = 0;
    this._unavailable = new Set();
  }

  _get(key) {
    const row = this.data.get(key);
    if (!row) return null;
    if (row.expiresAt != null && row.expiresAt <= this.now()) {
      this.data.delete(key);
      return null;
    }
    return row;
  }

  _set(key, value, pxMs) {
    this.data.set(key, { value: String(value), expiresAt: pxMs == null ? null : this.now() + Number(pxMs) });
  }

  async command(...args) {
    this.ops.push(args[0] === 'EVAL' ? `EVAL:${this._scriptName(args[1])}` : args[0]);
    if (this._paused) await this._paused.promise;
    if (this._failNext > 0) {
      this._failNext -= 1;
      throw new Error('fake redis: injected failure');
    }
    return this._exec(args.map(String));
  }

  _scriptName(script) {
    for (const [name, body] of Object.entries(FENCED_LEASE_SCRIPTS)) {
      if (body === script) return name;
    }
    return 'UNKNOWN';
  }

  _exec(args) {
    const [cmd, ...rest] = args;
    switch (cmd.toUpperCase()) {
      case 'GET': { const r = this._get(rest[0]); return r ? r.value : null; }
      case 'SET': {
        const [key, value, ...opts] = rest;
        const up = opts.map((o) => o.toUpperCase());
        if (up.includes('NX') && this._get(key)) return null;
        const pxAt = up.indexOf('PX');
        this._set(key, value, pxAt >= 0 ? opts[pxAt + 1] : null);
        return 'OK';
      }
      case 'DEL': { let n = 0; for (const k of rest) { if (this._get(k)) n += 1; this.data.delete(k); } return n; }
      case 'PTTL': {
        const r = this._get(rest[0]);
        if (!r) return -2;
        return r.expiresAt == null ? -1 : Math.max(0, r.expiresAt - this.now());
      }
      case 'INCR': {
        const r = this._get(rest[0]);
        const n = (r ? Number(r.value) : 0) + 1;
        this.data.set(rest[0], { value: String(n), expiresAt: r ? r.expiresAt : null });
        return n;
      }
      case 'EVAL': return this._eval(rest);
      default: throw new Error(`fake redis: unsupported command ${cmd}`);
    }
  }

  _eval([script, numKeysRaw, ...rest]) {
    const numKeys = Number(numKeysRaw);
    const keys = rest.slice(0, numKeys);
    const argv = rest.slice(numKeys);
    switch (this._scriptName(script)) {
      case 'ACQUIRE': {
        if (this._get(keys[0])) return 0;
        this._set(keys[0], argv[0], argv[1]);
        return this._exec(['INCR', keys[1]]);
      }
      case 'RENEW': {
        const owner = this._get(keys[0]);
        if (!owner || owner.value !== argv[0]) return 0;
        owner.expiresAt = this.now() + Number(argv[1]);
        let k = 1;
        for (let a = 3; a < argv.length; a += 2) {
          const n = Number(argv[a + 1]);
          const row = this._get(keys[k]);
          if (row && row.value === argv[a]) {
            row.expiresAt = this.now() + Number(argv[1]);
            for (let c = 1; c <= n; c += 1) {
              const comp = this._get(keys[k + c]);
              if (comp) comp.expiresAt = this.now() + Number(argv[2]);
            }
          }
          k += 1 + n;
        }
        return 1;
      }
      case 'RELEASE': {
        const owner = this._get(keys[0]);
        if (owner && owner.value === argv[0]) { this.data.delete(keys[0]); return 1; }
        return 0;
      }
      default: throw new Error('fake redis: unknown script');
    }
  }

  onUnavailable(handler) {
    this._unavailable.add(handler);
    return () => this._unavailable.delete(handler);
  }

  // ── fault injection ────────────────────────────────────────────────────
  steal(key, owner) { const r = this._get(key); this._set(key, owner, r && r.expiresAt != null ? r.expiresAt - this.now() : 30000); }
  expire(key) { this.data.delete(key); }
  failNext(n = 1) { this._failNext = n; }
  pause() {
    if (this._paused) return;
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    this._paused = { promise, resolve };
  }
  resume() { if (this._paused) { this._paused.resolve(); this._paused = null; } }
  reportUnavailable() { for (const h of [...this._unavailable]) h(); }
  count(op) { return this.ops.filter((o) => o === op).length; }
}

module.exports = FakeLeaseRedis;
module.exports.FakeLeaseRedis = FakeLeaseRedis;

/**
 * A FencedLeaseStore over a fresh (or shared) FakeLeaseRedis — the
 * drop-in for tests that used to hand ChannelRouter / SingletonManager an
 * in-memory LeasedKVLock store.
 */
function makeMemoryLeaseStore({ redis = new FakeLeaseRedis(), keyPrefix = '', leaseMs } = {}) {
  const FencedLeaseStore = require('../../src/cluster/FencedLeaseStore');
  const store = new FencedLeaseStore({ redis, keyPrefix, leaseMs });
  store.fakeRedis = redis;
  return store;
}
module.exports.makeMemoryLeaseStore = makeMemoryLeaseStore;
