'use strict';
/**
 * Webhook target validation — refuses URLs that would make the SFU call into
 * its own network (server-side request forgery).
 *
 * A target is accepted only when it is http(s) and every address its host
 * resolves to is a public unicast address. Private (10/8, 172.16/12,
 * 192.168/16, fc00::/7), loopback, link-local (169.254/16, fe80::/10 — the
 * instance metadata service lives there), carrier-grade NAT, unspecified,
 * multicast and reserved ranges are refused, including IPv4-mapped IPv6
 * spellings of them.
 *
 * Internal receivers (platform-api on a compose network or a Cloud Map name)
 * are named explicitly by the operator in LVS_WEBHOOK_ALLOWED_HOSTS — a
 * comma-separated list of exact hostnames. An allowlisted host may resolve to
 * private or loopback addresses, never to link-local ones.
 *
 * The check runs at registration time. The hostname is resolved here, so a
 * name that points inside the network is caught; a name whose DNS changes
 * after registration is not (the route is ops-only, which bounds that).
 */

const dns = require('dns');
const net = require('net');

function v4Blocks() {
  const b = new net.BlockList();
  b.addSubnet('0.0.0.0', 8, 'ipv4');        // "this" network / unspecified
  b.addSubnet('10.0.0.0', 8, 'ipv4');       // private
  b.addSubnet('100.64.0.0', 10, 'ipv4');    // carrier-grade NAT
  b.addSubnet('127.0.0.0', 8, 'ipv4');      // loopback
  b.addSubnet('169.254.0.0', 16, 'ipv4');   // link-local (metadata service)
  b.addSubnet('172.16.0.0', 12, 'ipv4');    // private
  b.addSubnet('192.0.0.0', 24, 'ipv4');     // IETF protocol assignments
  b.addSubnet('192.168.0.0', 16, 'ipv4');   // private
  b.addSubnet('198.18.0.0', 15, 'ipv4');    // benchmarking
  b.addSubnet('224.0.0.0', 4, 'ipv4');      // multicast
  b.addSubnet('240.0.0.0', 4, 'ipv4');      // reserved + broadcast
  b.addSubnet('::', 128, 'ipv6');           // unspecified
  b.addSubnet('::1', 128, 'ipv6');          // loopback
  b.addSubnet('fc00::', 7, 'ipv6');         // unique local (incl. fd00:ec2::254)
  b.addSubnet('fe80::', 10, 'ipv6');        // link-local
  b.addSubnet('ff00::', 8, 'ipv6');         // multicast
  b.addSubnet('64:ff9b::', 96, 'ipv6');     // NAT64 — could reach any v4
  return b;
}

const BLOCKED = v4Blocks();

const LINK_LOCAL = new net.BlockList();
LINK_LOCAL.addSubnet('169.254.0.0', 16, 'ipv4');
LINK_LOCAL.addSubnet('fe80::', 10, 'ipv6');

// ::ffff:a.b.c.d → a.b.c.d so the v4 rules apply to mapped spellings.
function unmap(address) {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  if (m) return { address: m[1], family: 'ipv4' };
  // ::ffff:a9fe:a9fe (hex form)
  const h = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(address);
  if (h) {
    const hi = parseInt(h[1], 16);
    const lo = parseInt(h[2], 16);
    return { address: `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`, family: 'ipv4' };
  }
  return { address, family: net.isIPv6(address) ? 'ipv6' : 'ipv4' };
}

function isBlockedAddress(address) {
  const a = unmap(address);
  return BLOCKED.check(a.address, a.family);
}

function isLinkLocal(address) {
  const a = unmap(address);
  return LINK_LOCAL.check(a.address, a.family);
}

function allowedHostsFromEnv() {
  return (process.env.LVS_WEBHOOK_ALLOWED_HOSTS || '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

async function defaultLookup(hostname) {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

/**
 * @param {string} rawUrl
 * @param {object} [opts]
 * @param {(host: string) => Promise<Array<{address: string, family: number}>>} [opts.lookup]
 * @param {string[]} [opts.allowedHosts] defaults to LVS_WEBHOOK_ALLOWED_HOSTS
 * @returns {Promise<{ok: true, addresses: string[]} | {ok: false, reason: string}>}
 */
async function validateWebhookTarget(rawUrl, opts = {}) {
  let url;
  try { url = new URL(rawUrl); } catch (_) {
    return { ok: false, reason: 'url must be a valid URL' };
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, reason: 'url must be http or https' };
  }
  if (url.username || url.password) {
    return { ok: false, reason: 'url must not carry credentials' };
  }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return { ok: false, reason: 'url has no host' };

  const allowedHosts = (opts.allowedHosts || allowedHostsFromEnv()).map((h) => h.toLowerCase());
  const allowlisted = allowedHosts.includes(host);

  let addresses;
  if (net.isIP(host)) {
    addresses = [host];
  } else if (!allowlisted && (host === 'localhost' || host.endsWith('.localhost'))) {
    return { ok: false, reason: 'webhook target resolves to a loopback address' };
  } else {
    try {
      const found = await (opts.lookup || defaultLookup)(host);
      addresses = (found || []).map((r) => r.address);
    } catch (err) {
      return { ok: false, reason: `webhook host does not resolve (${err.code || err.message})` };
    }
    if (addresses.length === 0) return { ok: false, reason: 'webhook host does not resolve' };
  }

  for (const address of addresses) {
    if (isLinkLocal(address)) {
      return { ok: false, reason: 'webhook target resolves to a link-local address' };
    }
    if (!allowlisted && isBlockedAddress(address)) {
      return { ok: false, reason: 'webhook target resolves to a private, loopback or reserved address' };
    }
  }
  return { ok: true, addresses };
}

module.exports = { validateWebhookTarget, isBlockedAddress };
