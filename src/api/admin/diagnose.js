// Operator-debug endpoint: aggregate channel state across all pods.
//
//   GET /api/admin/diagnose/:arn
//
// Auth: Bearer ADMIN_TOKEN (env var REQUIRED — endpoint 500s if unset).
//
// Why this exists: when "publisher on sfu-0, viewer on sfu-1" fails, the
// state that matters is split across pods — the publisher's WebRtcTransport
// is on sfu-0, the mesh PipeTransport is on both, the viewer's Consumer is
// on sfu-1. Without an aggregator the operator has to kubectl-exec into
// each pod and curl /api/diag locally. This endpoint does that in one call.
//
// Response shape:
//   {
//     arn,
//     summary: { producers, pipeTransports, webRtcTransports, viewers },
//     pods: [
//       {
//         nodeId, host, port,
//         localProducers: [...],   // producers ON this pod for this arn
//         pipedProducers: [...],   // piped-from-elsewhere producers for this arn
//         webRtcTransports: [...], // filtered by participants/producers in this arn
//         pipeTransports: [...],   // ALL pipe transports (cluster-wide; not arn-specific)
//         wsSubscribers: number,   // /ws stage-events subscriber count for this arn
//         error?: string           // if a pod was unreachable
//       }
//     ]
//   }
//
// Read first: src/handlers/api/index.js /diag handler (the per-pod source).

'use strict';

const { makeHttpRequest } = require('../../utils/http');
const log = require('../../log').child({ subsystem: 'admin-diagnose' });
const adminAuth = require('../../auth/adminAuth');

// Forward the operator's admin token on the per-pod hops — those
// endpoints are admin-gated, so without the header every pod (including
// SELF) answered 401 'admin token required' and the aggregate reported
// producers:0 for channels that were actively streaming.
function adminHeaders() {
  const t = process.env.ADMIN_TOKEN;
  return t ? { Authorization: `Bearer ${t}` } : {};
}

async function fetchPodDiag(host, port, timeoutMs = 4000) {
  try {
    const raw = await makeHttpRequest(`http://${host}:${port}/api/diag`, { method: 'GET', timeout: timeoutMs, headers: adminHeaders() });
    return JSON.parse(raw);
  } catch (e) {
    return { error: e.message };
  }
}

async function fetchPodProducers(host, port, arnEnc, timeoutMs = 4000) {
  try {
    const raw = await makeHttpRequest(
      `http://${host}:${port}/api/channels/${arnEnc}/producers`,
      { method: 'GET', timeout: timeoutMs, headers: adminHeaders() }
    );
    return JSON.parse(raw);
  } catch (e) {
    return [];
  }
}

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();
  r.use(adminAuth);

  r.get('/:arn', async (req, res) => {
    try {
      const arn = decodeURIComponent(req.params.arn);
      const arnEnc = encodeURIComponent(arn);

      // Discover all live pods. Source priority: clusterAdapter (gossip) →
      // coordination façade → redisMesh. Same order as /api/nodes.
      let nodes = [];
      if (deps.clusterAdapter) {
        try { nodes = deps.clusterAdapter.getAliveNodes() || []; } catch (_) {}
      }
      if (nodes.length === 0 && deps.redisMesh && deps.redisMesh.connected) {
        try { nodes = await deps.redisMesh.getActiveNodes(); } catch (_) {}
      }
      if (nodes.length === 0) {
        return res.status(503).json({ error: 'no pods discoverable' });
      }

      // Query each pod in parallel.
      const podReports = await Promise.all(nodes.map(async (n) => {
        const nodeId = n.id || n.nodeId;
        const host = n.host || n.address;
        const port = n.port || 3001;

        const [diag, producers] = await Promise.all([
          fetchPodDiag(host, port),
          fetchPodProducers(host, port, arnEnc),
        ]);

        if (diag.error) {
          return { nodeId, host, port, error: diag.error };
        }

        // Bucket producers by isPiped — local-on-this-pod vs piped-from-elsewhere.
        // The per-pod endpoint wraps its list ({ producers: [...] }); accept
        // both shapes — the bare-array assumption silently mapped every pod
        // to zero producers (diagnose said 0 while streams were live).
        const arr = Array.isArray(producers)
          ? producers
          : (Array.isArray(producers?.producers) ? producers.producers : []);
        const localProducers = arr.filter((p) => !p.isPiped);
        const pipedProducers = arr.filter((p) => p.isPiped);

        // Filter WebRtc transports to those involved with this arn. Match by
        // appData heuristic: producer/consumer ids that intersect the arn's
        // producers list. Fall back to "no producers" tag for empty transports.
        const arnProducerIds = new Set(arr.map((p) => p.producerId).filter(Boolean));
        const webRtcTransports = (diag.webRtc || []).filter((t) =>
          (t.producers || []).some((p) => arnProducerIds.has(p.id))
          || (t.consumers || []).length > 0
        ).map((t) => ({
          id: t.id, type: t.type,
          iceState: t.iceState, dtlsState: t.dtlsState,
          bytesRecv: t.bytesRecv, bytesSent: t.bytesSent,
          producerCount: t.producerCount, consumerCount: t.consumerCount,
        }));

        // Pipe transports — not arn-filterable (one pipe carries many channels)
        // so include all of them. Aggregate bytes give a coarse health signal.
        const pipeTransports = (diag.pipe || []).map((p) => ({
          id: p.id, remoteNodeId: p.remoteNodeId,
          bytesRecv: p.bytesRecv, bytesSent: p.bytesSent,
        }));

        // /ws subscriber count for this arn — only if streamEventsHub is wired.
        let wsSubscribers = 0;
        if (deps.streamEventsHub && typeof deps.streamEventsHub.subscriberCount === 'function'
            && nodeId === deps.nodeId) {
          wsSubscribers = deps.streamEventsHub.subscriberCount(arn);
        }

        return {
          nodeId, host, port,
          localProducers, pipedProducers,
          webRtcTransports, pipeTransports,
          wsSubscribers,
        };
      }));

      const summary = podReports.reduce((s, p) => {
        if (p.error) return s;
        s.producers += (p.localProducers?.length || 0) + (p.pipedProducers?.length || 0);
        s.pipeTransports += p.pipeTransports?.length || 0;
        s.webRtcTransports += p.webRtcTransports?.length || 0;
        s.viewers += p.webRtcTransports?.reduce((n, t) => n + (t.consumerCount || 0), 0) || 0;
        return s;
      }, { producers: 0, pipeTransports: 0, webRtcTransports: 0, viewers: 0 });

      res.json({ arn, summary, pods: podReports });
    } catch (e) {
      log.error({ err: e.message }, 'diagnose failed');
      res.status(500).json({ error: e.message });
    }
  });

  return r;
};
