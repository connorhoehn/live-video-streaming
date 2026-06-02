// GET /api/debug/ice-config — surfaces the resolved ICE / mediasoup
// WebRTC listen configuration so an operator can verify announcedAddress
// + ports + UDP enablement without grepping logs.
//
// Most common reason a real user reports "DTLS never completes":
//   1. announcedAddress points at a pod IP that the browser can't reach
//      (e.g. left at status.podIP on a NAT'd k8s cluster instead of the
//      external LB / 127.0.0.1 for local-dev).
//   2. ENABLE_UDP defaulted true on a host network where UDP host→pod is
//      blocked (colima, k3d) — the design expects ICE-TCP fallback but
//      the browser picks UDP first and stalls until ICE timeout.
//   3. The TCP port range collides with what kubectl port-forward maps,
//      so the candidate the browser tries doesn't reach mediasoup.
//
// This endpoint reports everything needed to distinguish those:
//   - The resolved env vars (MEDIASOUP_*, ENABLE_UDP, POD_IP, HOST).
//   - The actual listenInfos for each worker's webRtcServer.
//   - Per-worker producer/consumer counts so an operator can see
//     whether traffic is actually flowing on the UDP path or only TCP.
//
// Open endpoint — no PII, no token state. Mounted under /api/debug/ alongside
// the existing diagnostic surface.

'use strict';

function readEnv() {
  const keys = [
    'POD_IP',
    'HOST',
    'MEDIASOUP_ANNOUNCED_IP',
    'MEDIASOUP_ANNOUNCED_IP_TCP',
    'MEDIASOUP_RTC_PORT',
    'MEDIASOUP_RTC_TCP_PORT',
    'ENABLE_UDP',
    'MEDIASOUP_WORKERS',
    'NODE_ID',
  ];
  const out = {};
  for (const k of keys) {
    if (process.env[k] !== undefined) out[k] = process.env[k];
  }
  return out;
}

// Normalize a mediasoup listenInfo for the response. mediasoup's internal
// shape is `{protocol, ip, announcedAddress, port, portRange?}` post-3.13;
// older builds used `announcedIp`. Surface both so the diag still works
// across version skews.
function normalizeListenInfo(info) {
  if (!info) return null;
  return {
    protocol: info.protocol || null,
    ip: info.ip || null,
    announcedAddress: info.announcedAddress || info.announcedIp || null,
    port: typeof info.port === 'number' ? info.port : null,
    portRange: info.portRange || null,
  };
}

// WebRtcServer doesn't expose listenInfos directly — it's stashed on the
// internal `_internal` or `_data` depending on version. Be defensive: try
// known paths and fall back to a "not introspectable" marker rather than
// crashing the diag.
function extractListenInfos(webRtcServer) {
  if (!webRtcServer) return null;
  // mediasoup 3.13+: webRtcServer.listenInfos
  if (Array.isArray(webRtcServer.listenInfos)) {
    return webRtcServer.listenInfos.map(normalizeListenInfo);
  }
  // Older: stored on the internal observer / data
  if (webRtcServer._internal && Array.isArray(webRtcServer._internal.listenInfos)) {
    return webRtcServer._internal.listenInfos.map(normalizeListenInfo);
  }
  if (webRtcServer.appData && Array.isArray(webRtcServer.appData.listenInfos)) {
    return webRtcServer.appData.listenInfos.map(normalizeListenInfo);
  }
  return [];
}

module.exports = (deps) => async (req, res) => {
  try {
    const env = readEnv();
    const workerPool = deps && deps.workerPool;

    const workers = [];
    if (workerPool && Array.isArray(workerPool.workers)) {
      for (let i = 0; i < workerPool.workers.length; i++) {
        const w = workerPool.workers[i];
        const server = workerPool.webRtcServers && workerPool.webRtcServers[i];
        workers.push({
          index: i,
          pid: w ? w.pid : null,
          closed: w ? !!w.closed : null,
          producers: workerPool._producerCounts ? (workerPool._producerCounts[i] || 0) : null,
          consumers: workerPool._consumerCounts ? (workerPool._consumerCounts[i] || 0) : null,
          listenInfos: extractListenInfos(server),
        });
      }
    } else if (deps && deps.webRtcServer) {
      // Legacy single-worker fallback.
      workers.push({
        index: 0,
        pid: deps.worker ? deps.worker.pid : null,
        closed: deps.worker ? !!deps.worker.closed : null,
        listenInfos: extractListenInfos(deps.webRtcServer),
      });
    }

    // Quick heuristics that surface the most common misconfigurations as
    // an explicit `warnings` array — saves an operator from cross-referencing
    // the env block against the listenInfos by eye.
    const warnings = [];
    for (const w of workers) {
      const tcpInfo = (w.listenInfos || []).find((i) => i && i.protocol === 'tcp');
      const udpInfo = (w.listenInfos || []).find((i) => i && i.protocol === 'udp');
      if (!tcpInfo && !udpInfo) {
        warnings.push(`worker ${w.index}: NO listenInfos exposed — webRtcServer may not be initialized`);
        continue;
      }
      if (!udpInfo && env.ENABLE_UDP === 'true') {
        warnings.push(`worker ${w.index}: ENABLE_UDP=true but no UDP listenInfo present`);
      }
      // announcedAddress=127.0.0.1 is only valid when the browser sits on
      // the same host (local-dev via port-forward). On a real cluster this
      // is almost always a misconfiguration.
      if (tcpInfo && tcpInfo.announcedAddress === '127.0.0.1' && process.env.NODE_ENV === 'production') {
        warnings.push(`worker ${w.index}: TCP announcedAddress=127.0.0.1 in production — browser outside the host can't reach it`);
      }
      if (udpInfo && udpInfo.announcedAddress === '127.0.0.1') {
        warnings.push(`worker ${w.index}: UDP announcedAddress=127.0.0.1 — kubectl port-forward does not relay UDP, so browser→pod UDP cannot reach via host loopback`);
      }
      // Pod IP announced for UDP path on local-dev clusters where host→pod
      // UDP is blocked (colima, k3d). The design here is "ICE-TCP only" for
      // local; UDP candidates announced as pod IP will stall the browser
      // until ICE timeout because the browser can't route there.
      if (udpInfo && /^10\.|^192\.168\./.test(udpInfo.announcedAddress || '') && !env.MEDIASOUP_ANNOUNCED_IP_TCP) {
        warnings.push(`worker ${w.index}: UDP announcedAddress=${udpInfo.announcedAddress} (private subnet) and no MEDIASOUP_ANNOUNCED_IP_TCP override — browser may pick UDP first and stall`);
      }
    }

    res.status(200).json({
      ok: true,
      env,
      workers,
      warnings,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err && err.message ? err.message : String(err) });
  }
};
