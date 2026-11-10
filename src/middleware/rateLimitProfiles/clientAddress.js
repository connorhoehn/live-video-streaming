'use strict';

/**
 * Client address for rate-limit keying, derived from the TCP peer and the
 * X-Forwarded-For chain under an explicit trust setting.
 *
 * The limiter does not read `req.ip`: that value depends on the app-wide
 * `trust proxy` setting, which nothing in this service sets (so behind the
 * ingress it is the ingress's address for every client), and a blanket
 * `trust proxy = true` would let any client pick its own bucket by sending
 * X-Forwarded-For. The trust is configured here instead, by two variables:
 *
 *   RATE_LIMIT_TRUSTED_HOPS     positive integer N: at most N proxies in
 *                               front of this pod are trusted
 *   RATE_LIMIT_TRUSTED_PROXIES  comma-separated IPs / CIDRs (and the keywords
 *                               loopback, linklocal, uniquelocal): only
 *                               proxies at these addresses are trusted
 *
 * The walk starts at the TCP peer and moves one X-Forwarded-For entry to the
 * left (nearest hop first) for each trusted hop; the first untrusted hop is
 * the client. Hop i (0 = the TCP peer) is trusted when
 *   - neither variable is set: never (the TCP peer is the client; default)
 *   - only HOPS:               i < N
 *   - only PROXIES:            its address is in the list
 *   - both:                    i < N and its address is in the list
 * Because the walk stops at the first untrusted hop, entries a client puts
 * in X-Forwarded-For itself are never reached. There is no "trust every hop"
 * setting for that reason.
 */

const net = require('net');
const log = require('../../log').child({ subsystem: 'rate-limit' });
const interPodHop = require('../../cluster/interPodHop');

const HOPS_ENV = 'RATE_LIMIT_TRUSTED_HOPS';
const PROXIES_ENV = 'RATE_LIMIT_TRUSTED_PROXIES';

const KEYWORD_RANGES = Object.freeze({
  loopback: ['127.0.0.0/8', '::1/128'],
  linklocal: ['169.254.0.0/16', 'fe80::/10'],
  uniquelocal: ['10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'],
});

const TRUST_NOTHING = Object.freeze({ hops: 0, blockList: null, description: 'none' });

/** Normalise one address: trim, drop IPv4-mapped IPv6 prefix and IPv4 port. */
function normalizeAddress(raw) {
  if (typeof raw !== 'string') return null;
  let a = raw.trim();
  if (!a) return null;
  if (a.startsWith('[')) {
    // [v6]:port
    const end = a.indexOf(']');
    if (end > 0) a = a.slice(1, end);
  } else if (/^\d{1,3}(\.\d{1,3}){3}:\d+$/.test(a)) {
    a = a.slice(0, a.lastIndexOf(':'));
  }
  if (/^::ffff:\d{1,3}(\.\d{1,3}){3}$/i.test(a)) a = a.slice(7);
  return net.isIP(a) ? a : null;
}

function addSubnet(blockList, entry) {
  const slash = entry.indexOf('/');
  const ip = normalizeAddress(slash === -1 ? entry : entry.slice(0, slash));
  if (!ip) return false;
  const family = net.isIP(ip) === 6 ? 'ipv6' : 'ipv4';
  const maxPrefix = family === 'ipv6' ? 128 : 32;
  if (slash === -1) {
    blockList.addAddress(ip, family);
    return true;
  }
  const prefixText = entry.slice(slash + 1);
  if (!/^\d{1,3}$/.test(prefixText)) return false;
  const prefix = Number(prefixText);
  if (prefix > maxPrefix) return false;
  blockList.addSubnet(ip, prefix, family);
  return true;
}

function parseHops(value) {
  if (value === undefined || value === null || value === '') return null;
  const text = String(value).trim();
  if (!text) return null;
  if (!/^\d+$/.test(text)) {
    log.error({ env: HOPS_ENV, value: text }, `${HOPS_ENV} must be a non-negative integer; trusting no proxy hops`);
    return 0;
  }
  return parseInt(text, 10);
}

function parseProxies(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  if (!text) return null;
  const blockList = new net.BlockList();
  const accepted = [];
  for (const raw of text.split(',')) {
    const entry = raw.trim();
    if (!entry) continue;
    const ranges = KEYWORD_RANGES[entry.toLowerCase()] || [entry];
    let ok = true;
    for (const r of ranges) ok = addSubnet(blockList, r) && ok;
    if (ok) accepted.push(entry);
    else log.error({ env: PROXIES_ENV, entry }, `${PROXIES_ENV}: ignoring invalid address or CIDR`);
  }
  // Every entry invalid: trust no address (not "no address restriction").
  return { blockList, accepted };
}

/**
 * Build a trust setting from { hops, proxies } (the two env values, raw).
 * Invalid input always resolves toward trusting less.
 * @returns {{ hops: number, blockList: net.BlockList|null, description: string }}
 *   hops: Infinity when only a proxy list is set; 0 trusts nothing.
 */
function parseTrust({ hops, proxies } = {}) {
  const n = parseHops(hops);
  const list = parseProxies(proxies);
  if (n === null && list === null) return TRUST_NOTHING;
  const maxHops = n === null ? Infinity : n;
  if (maxHops === 0) return TRUST_NOTHING;
  if (list && list.accepted.length === 0) return TRUST_NOTHING;
  const parts = [];
  if (Number.isFinite(maxHops)) parts.push(`${maxHops} hop(s)`);
  if (list) parts.push(`from ${list.accepted.join(',')}`);
  return { hops: maxHops, blockList: list ? list.blockList : null, description: parts.join(' ') };
}

/** The trust setting from the environment. */
function trustFromEnv(env = process.env) {
  return parseTrust({ hops: env[HOPS_ENV], proxies: env[PROXIES_ENV] });
}

function isTrusted(trust, addr, hopIndex, maxHops) {
  if (hopIndex >= maxHops) return false;
  if (!trust.blockList) return true;
  return trust.blockList.check(addr, net.isIP(addr) === 6 ? 'ipv6' : 'ipv4');
}

function socketAddress(req) {
  const raw = (req.socket && req.socket.remoteAddress)
    || (req.connection && req.connection.remoteAddress)
    || req.ip;
  return normalizeAddress(raw);
}

/**
 * The client address for `req` under `trust`. Starts at the TCP peer and
 * moves one X-Forwarded-For entry to the left for each trusted hop. An
 * unparseable entry ends the walk at the last trusted hop.
 *
 * A request relayed by a peer pod (/api/proxy) arrives one hop further from
 * the ingress than a direct one, because the relaying pod appends the
 * address it saw. When the relay is proven by a valid inter-pod hop
 * signature (src/cluster/interPodHop.js, LVS_PICKOFF_SECRET), the hop budget
 * grows by one so both paths resolve to the same client. An unsigned or
 * forged marker changes nothing.
 */
function clientAddress(req, trust = TRUST_NOTHING) {
  let addr = socketAddress(req);
  if (!addr) return 'unknown';
  if (trust.hops === 0) return addr;
  const header = req.headers && req.headers['x-forwarded-for'];
  const forwarded = (Array.isArray(header) ? header.join(',') : (header || ''))
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .reverse(); // nearest hop first
  if (forwarded.length === 0) return addr;
  let maxHops = trust.hops;
  if (Number.isFinite(maxHops) && interPodHop.verify(req).verified) maxHops += 1;
  for (let i = 0; i < forwarded.length; i++) {
    if (!isTrusted(trust, addr, i, maxHops)) break;
    const next = normalizeAddress(forwarded[i]);
    if (!next) break;
    addr = next;
  }
  return addr;
}

module.exports = {
  HOPS_ENV,
  PROXIES_ENV,
  TRUST_NOTHING,
  parseTrust,
  trustFromEnv,
  clientAddress,
  normalizeAddress,
};
