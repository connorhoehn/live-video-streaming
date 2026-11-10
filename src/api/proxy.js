// /api/proxy/:nodeId/*  — forwards a request to the named SFU pod via cluster-
// known host:port. Lets the dashboard probe peer SFUs and lets 307-redirected
// ARN-scoped requests reach the owning pod without exposing every pod IP to
// the browser.
//
// Goes through the coordination façade so the membership backend can be
// swapped (see src/cluster/coordination.js).
//
// Forwards all methods + bodies and the end-to-end request headers the
// destination's handlers read (FORWARDED_HEADERS). Hop-by-hop headers and
// any inter-pod hop marker the CLIENT sent are never forwarded.
//
// The target node is chosen by the caller, so this pod vouches for the hop
// (signed `X-Sfu-Proxied: 1`, see src/cluster/interPodHop.js) only when its
// own ownership view agrees the target owns the channel the path names —
// otherwise any client could aim a publish at a non-owner pod and have it
// skip the ownership claim. Unvouched requests are routed by the target
// like any fresh request.
const http = require('http');
const interPodHop = require('../cluster/interPodHop');

// End-to-end request headers forwarded to the target pod: everything the
// channel/recording handlers read (grep `req.headers[` under src/api and
// src/auth), conditional-request and idempotency headers (WHEP ICE restart
// keys on If-Match), and trace context.
const FORWARDED_HEADERS = [
  'content-type',
  'authorization',
  'range',
  'if-match',
  'if-none-match',
  'idempotency-key',
  'traceparent',
  'tracestate',
  'prefer-layer',
  'x-sfu-direct',
  'accept',
  'user-agent',
  (process.env.OTLP_HEAD_SAMPLE_HEADER || 'x-trace-sample').toLowerCase(),
];

function _forwardedHeaders(req) {
  const out = {};
  const inbound = req.headers || {};
  for (const name of FORWARDED_HEADERS) {
    const v = inbound[name];
    if (v !== undefined && v !== null && v !== '') out[name] = v;
  }
  // Keep the client address visible to the target (rate limits, logs).
  const peer = req.socket && req.socket.remoteAddress;
  const xff = inbound['x-forwarded-for'];
  if (xff || peer) out['x-forwarded-for'] = [xff, peer].filter(Boolean).join(', ');
  return out;
}

const CHANNEL_PATH_RE = /^\/api\/channels\/([^/?#]+)(?:[/?#]|$)/;

// True when this pod's ownership view says `nodeId` owns the channel the
// upstream path names. Any lookup failure is "no".
async function _targetOwnsChannel(coordination, nodeId, upstreamPath) {
  const m = CHANNEL_PATH_RE.exec(upstreamPath);
  if (!m || typeof coordination.routeChannel !== 'function') return false;
  let arn;
  try { arn = decodeURIComponent(m[1]); } catch (_) { return false; }
  try {
    const owner = await coordination.routeChannel(arn);
    return Boolean(owner && owner.nodeId === nodeId);
  } catch (_) {
    return false;
  }
}

// Bump the proxy-hop counter. Lazy-required so test rigs without prom-client
// don't crash this handler. kind is derived from the path tail: WHIP/WHEP
// for the SFU API hops, 'other' for anything else (dashboard probes etc).
function _incProxyHop(kind, status) {
  try {
    const m = require('../observability/cluster-metrics');
    if (m && typeof m.incChannelForwardProxied === 'function') {
      m.incChannelForwardProxied(kind || 'other', status || 'success');
    }
  } catch (_) {}
}
function _kindFromPath(p) {
  if (/\/whep(\/|$|\?)/.test(p)) return 'whep';
  if (/\/whip(\/|$|\?)/.test(p)) return 'whip';
  return 'other';
}

module.exports = ({ coordination }) => async (req, res) => {
  const proxyKind = _kindFromPath(req.originalUrl || req.url || '');
  try {
    if (!coordination || !coordination.isConnected()) {
      _incProxyHop(proxyKind, 'error');
      return res.status(503).json({ error: 'cluster coordination unavailable' });
    }
    const { nodeId } = req.params;
    const node = await coordination.getMember(nodeId);
    if (!node) { _incProxyHop(proxyKind, 'error'); return res.status(404).json({ error: `unknown node ${nodeId}` }); }

    // K13: derive the upstream path from req.originalUrl (raw, still URL-
    // encoded) rather than `req.params[0]` which Express decodes — that
    // decoding turned `%2F` (slash inside the ARN) into a literal `/`,
    // breaking the upstream's `:arn` path-param match and returning a
    // 404 "Cannot POST /api/channels/arn:local:ivs:channel/UUID/whep".
    // Surfaced 2026-05-13 by validate-cross-pod-watch.sh in dcore mode.
    //
    // req.originalUrl is `/api/proxy/<nodeId>/<rest>?<qs>`. Strip the
    // `/api/proxy/<nodeId>` prefix to get the upstream-relative path.
    const prefix = `/api/proxy/${encodeURIComponent(nodeId)}`;
    const tail = req.originalUrl.startsWith(prefix)
      ? req.originalUrl.slice(prefix.length)  // includes leading '/' and any qs
      : req.originalUrl;
    // Forward query string by virtue of being inside `tail` already.
    const qs = '';
    const subPath = tail.startsWith('/') ? tail.slice(1) : tail;

    const upstreamPath = '/' + subPath + qs;
    const headers = _forwardedHeaders(req);
    if (await _targetOwnsChannel(coordination, nodeId, upstreamPath)) {
      Object.assign(headers, interPodHop.signHeaders({
        method: req.method,
        path: upstreamPath,
        proxied: true,
        senderNodeId: process.env.NODE_ID || '',
      }));
    }

    const upstream = http.request(
      {
        host: node.host,
        port: node.port,
        path: upstreamPath,
        method: req.method,
        headers,
        timeout: 5000,
      },
      (up) => {
        res.status(up.statusCode || 502);
        // Forward upstream headers except hop-by-hop.
        for (const [k, v] of Object.entries(up.headers)) {
          if (k === 'connection' || k === 'transfer-encoding') continue;
          res.setHeader(k, v);
        }
        const status = (up.statusCode >= 200 && up.statusCode < 400) ? 'success' : 'error';
        _incProxyHop(proxyKind, status);
        up.pipe(res);
      }
    );
    upstream.on('timeout', () => {
      upstream.destroy();
      _incProxyHop(proxyKind, 'error');
      if (!res.headersSent) res.status(504).json({ error: 'upstream timeout' });
    });
    upstream.on('error', (e) => {
      if (res.headersSent) return;
      _incProxyHop(proxyKind, 'error');
      // K10: if the upstream is unreachable (the common case during the
      // 6.5s window between pod-kill and AutoReclaim re-routing channel
      // ownership), tell the client "try again in 2 seconds" instead of
      // the bare 502 that wcli/Go-http misread as a fatal error. 503 +
      // Retry-After is the canonical "service is temporarily out, back
      // off" signal — clients that respect Retry-After (wcli does not
      // today, but SDK shims should) get clean recovery.
      if (e && (e.code === 'ECONNREFUSED' || e.code === 'EHOSTUNREACH'
                || e.code === 'ETIMEDOUT' || e.code === 'ENOTFOUND')) {
        res.setHeader('Retry-After', '2');
        res.status(503).json({
          error: 'upstream temporarily unreachable',
          upstreamNodeId: req.params.nodeId,
          code: e.code,
        });
        return;
      }
      res.status(502).json({ error: e.message });
    });

    // For POST/PUT/PATCH, forward the body. The body may be raw (SDP) or JSON.
    // Express body-parsers have already consumed the stream; use req.body.
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      let payload = null;
      if (typeof req.body === 'string') payload = req.body;
      else if (Buffer.isBuffer(req.body)) payload = req.body;
      else if (req.body && Object.keys(req.body).length > 0) payload = JSON.stringify(req.body);
      if (payload) upstream.write(payload);
    }
    upstream.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
};
