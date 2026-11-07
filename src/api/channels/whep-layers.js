// POST /api/channels/:arn/whep/:transportId/layers — change the simulcast
// layer a WHEP subscriber receives, on a live subscription.
//
// The WHEP POST's `Prefer-Layer` header picks the layer a subscription starts
// on; this changes it afterwards, with no re-subscribe (no new transport, no
// new consumers — the chat call shelf's B1 contract that a chrome swap never
// re-subscribes). A viewer drawing a 176×88 tile asks for spatial layer 0 and
// one that pops the call out to a large window asks for the top one
// (realtime-examples chat call shelf audit, B5).
//
// Body: `{ "spatialLayer": <int>, "temporalLayer"?: <int> }` (JSON), or the
// same `Prefer-Layer: spatial=<int>[,temporal=<int>]` header the POST takes.
// mediasoup clamps a layer above what the producer offers to its highest.
// Applies to every video consumer on the transport (a WHEP transport
// subscribes one publisher); audio and non-simulcast consumers are skipped.
// 200 `{ applied, consumers: [{ id, preferredLayers }] }`; 404 when the
// transport is not a WHEP consumer transport; 400 without a usable layer.

const log = require('../../log').child({ subsystem: 'api-channels' });
const { parsePreferLayer } = require('./whep');

function layerFromBody(body) {
  if (!body || typeof body !== 'object') return null;
  const out = {};
  for (const [key, field] of [['spatialLayer', 'spatialLayer'], ['temporalLayer', 'temporalLayer']]) {
    const v = body[key];
    if (Number.isInteger(v) && v >= 0 && v <= 31) out[field] = v;
  }
  return Object.keys(out).length ? out : null;
}

module.exports = function whepLayers(deps) {
  return async (req, res) => {
    if (!req.log) req.log = log;
    try {
      const { transportId } = req.params;
      const layers = layerFromBody(req.body) || parsePreferLayer(req.headers && req.headers['prefer-layer']);
      if (!layers) return res.status(400).type('text/plain').send('spatialLayer / temporalLayer (0–31) required');
      const entry = deps.transportManager.transports.get(transportId);
      // Only a consumer in THIS channel (:arn).
      const arn = req.params.arn ? decodeURIComponent(req.params.arn) : null;
      if (!entry || entry.type !== 'consumer' || (arn && entry.roomId !== arn)) {
        return res.status(404).type('text/plain').send('transport not found');
      }
      const consumers = (entry.transport && entry.transport.appData && entry.transport.appData.consumers) || new Map();
      const out = [];
      for (const c of consumers.values()) {
        if (!c || c.kind !== 'video' || c.closed) continue;
        if (c.type && c.type !== 'simulcast' && c.type !== 'svc') continue;
        try {
          await c.setPreferredLayers(layers);
          out.push({ id: c.id, preferredLayers: c.preferredLayers || layers });
        } catch (err) {
          req.log.debug({ err: err && err.message, consumerId: c.id, layers }, 'WHEP layers: setPreferredLayers rejected');
        }
      }
      req.log.info({ transportId, layers, applied: out.length }, 'WHEP layers');
      return res.status(200).json({ applied: out.length, consumers: out });
    } catch (err) {
      req.log.error({ err: err && err.message, transportId: req.params.transportId }, 'WHEP layers failed');
      return res.status(500).type('text/plain').send('internal error');
    }
  };
};
