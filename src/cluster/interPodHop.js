'use strict';

/**
 * Signed inter-pod hop markers.
 *
 * When a pod forwards a request to a peer it may tell the peer two things:
 *   - `X-Sfu-Proxied: 1`       "I already routed this to you as the owner;
 *                               serve it, do not route it again"
 *   - `X-Sfu-Placement-Hop: n` "this publish was placed here by n placement
 *                               redirects; claim locally, do not redirect"
 *
 * Both skip ownership routing on the receiver, so a client must not be able
 * to set them. A forwarding pod therefore adds `X-Sfu-Hop-Signature`, an
 * HMAC-SHA256 over (method, path, proxied flag, placement hop, timestamp,
 * sender node id) keyed by the shared pickoff secret (LVS_PICKOFF_SECRET,
 * the same secret the admission-gate pickoff token uses). The receiver
 * honours the markers only when the signature verifies and the timestamp is
 * within MAX_SKEW_MS; otherwise it ignores them and treats the request as a
 * fresh client request.
 *
 * Without a secret nothing can be signed or verified: markers are never
 * trusted. `canSign()` lets forwarding code avoid hops whose loop
 * protection depended on the receiver trusting the marker.
 */

const crypto = require('crypto');
const constants = require('../utils/constants');

const SIGNATURE_HEADER = 'X-Sfu-Hop-Signature';
const PROXIED_HEADER = 'X-Sfu-Proxied';
const PLACEMENT_HOP_HEADER = constants.PLACEMENT_HOP_HEADER;
// A proxy hop is sent immediately and times out after 15 s; 30 s leaves room
// for clock skew between pods without making a captured header long-lived.
const MAX_SKEW_MS = 30000;
const VERSION = 'v1';

function _secret() {
  return constants.getPickoffSecret();
}

function canSign() {
  return Boolean(_secret());
}

function _mac(secret, { method, path, proxied, placementHop, ts, sender }) {
  return crypto.createHmac('sha256', secret)
    .update([VERSION, String(method || '').toUpperCase(), path || '', proxied ? '1' : '0',
      String(placementHop || 0), String(ts), sender || ''].join('\n'))
    .digest('hex');
}

/**
 * Headers a forwarding pod adds to an outbound hop. Always returns the
 * markers requested; adds the signature only when a secret is configured.
 *
 * @param {object} o
 * @param {string} o.method        outbound HTTP method
 * @param {string} o.path          outbound request path including query
 * @param {boolean} [o.proxied]    set `X-Sfu-Proxied: 1`
 * @param {number} [o.placementHop] value for `X-Sfu-Placement-Hop` (omitted when 0)
 * @param {string} [o.senderNodeId]
 * @param {number} [o.now]
 */
function signHeaders({ method, path, proxied = false, placementHop = 0, senderNodeId = '', now = Date.now() } = {}) {
  const headers = {};
  const hop = Number.isFinite(Number(placementHop)) && Number(placementHop) > 0 ? Math.floor(Number(placementHop)) : 0;
  if (proxied) headers[PROXIED_HEADER] = '1';
  if (hop > 0) headers[PLACEMENT_HOP_HEADER] = String(hop);
  const secret = _secret();
  if (!secret) return headers;
  const ts = Math.floor(now);
  const sender = String(senderNodeId || '');
  const sig = _mac(secret, { method, path, proxied: Boolean(proxied), placementHop: hop, ts, sender });
  headers[SIGNATURE_HEADER] = `${VERSION};ts=${ts};node=${encodeURIComponent(sender)};sig=${sig}`;
  return headers;
}

function _parseSignature(raw) {
  if (typeof raw !== 'string' || !raw.startsWith(`${VERSION};`)) return null;
  const out = {};
  for (const part of raw.split(';').slice(1)) {
    const i = part.indexOf('=');
    if (i <= 0) return null;
    out[part.slice(0, i)] = part.slice(i + 1);
  }
  const ts = Number(out.ts);
  if (!Number.isFinite(ts) || !out.sig || !/^[0-9a-f]{64}$/.test(out.sig) || out.node === undefined) return null;
  let sender;
  try { sender = decodeURIComponent(out.node); } catch (_) { return null; }
  return { ts, sender, sig: out.sig };
}

/**
 * Read the hop markers off an inbound request and decide whether to trust
 * them. Cached on the request so the routing middleware and the handler see
 * the same answer.
 *
 * @returns {{
 *   marked: boolean,      any hop marker or signature header present
 *   verified: boolean,    signature present, valid and fresh
 *   proxied: boolean,     trusted `X-Sfu-Proxied: 1`
 *   placementHop: number, trusted placement hop count (0 when untrusted)
 *   sender: string|null,  signing pod's node id when verified
 *   reason: string,
 * }}
 */
function verify(req, { now = Date.now() } = {}) {
  if (req && req._interPodHop) return req._interPodHop;
  const h = (req && req.headers) || {};
  const rawProxied = h[PROXIED_HEADER.toLowerCase()] === '1';
  const rawHopHeader = h[PLACEMENT_HOP_HEADER.toLowerCase()];
  const rawSig = h[SIGNATURE_HEADER.toLowerCase()];
  const rawHop = parseInt(rawHopHeader, 10);
  const hop = Number.isFinite(rawHop) && rawHop > 0 ? rawHop : 0;
  const marked = rawProxied || rawHopHeader !== undefined || rawSig !== undefined;
  const untrusted = (reason) => ({ marked, verified: false, proxied: false, placementHop: 0, sender: null, reason });

  let result;
  const secret = _secret();
  if (!marked) result = untrusted('none');
  else if (!rawSig) result = untrusted('unsigned');
  else if (!secret) result = untrusted('no-secret');
  else {
    const parsed = _parseSignature(rawSig);
    if (!parsed) result = untrusted('malformed');
    else if (Math.abs(now - parsed.ts) > MAX_SKEW_MS) result = untrusted('stale');
    else {
      const path = (req && (req.originalUrl || req.url)) || '';
      const expected = _mac(secret, {
        method: req && req.method, path, proxied: rawProxied, placementHop: hop, ts: parsed.ts, sender: parsed.sender,
      });
      const ok = crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(parsed.sig, 'hex'));
      result = ok
        ? { marked, verified: true, proxied: rawProxied, placementHop: hop, sender: parsed.sender, reason: 'verified' }
        : untrusted('bad-signature');
    }
  }
  if (req) {
    try { Object.defineProperty(req, '_interPodHop', { value: result, configurable: true }); } catch (_) { /* frozen req */ }
  }
  return result;
}

module.exports = {
  SIGNATURE_HEADER,
  PROXIED_HEADER,
  PLACEMENT_HOP_HEADER,
  MAX_SKEW_MS,
  canSign,
  signHeaders,
  verify,
};
