'use strict';

// Server-side owner routing for channel-scoped control actions that are not
// mounted under the channels router (so the OWNED_PATTERNS 307 middleware in
// ./index.js never sees them): session end, admin participant disconnect.
//
// When another live pod owns the channel, the request is relayed to it with
// ChannelRouter.proxyRequestToOwner (the same transparent proxy WHIP/WHEP
// use) and the caller sees the owner's response. Otherwise the caller
// handles the request here.
//
// Loop safety follows the WHEP rule (./whep.js): a hop a peer signed
// (src/cluster/interPodHop.js) is already routed and is served here; so is
// an unverifiable hop marker when this pod cannot sign (no
// LVS_PICKOFF_SECRET), because forwarding it again could bounce between two
// pods whose ownership views disagree. With the secret, a client-set marker
// is ignored and the request is routed like any other. Without the secret
// a relayed request is therefore always answered by the pod it lands on —
// at most one hop, never a loop.

const interPodHop = require('../../cluster/interPodHop');

function _ownerIsAlive(deps, ownerNodeId) {
  const ca = deps._clusterAdapter;
  if (ca && typeof ca.aliveIdSet === 'function') return ca.aliveIdSet().has(ownerNodeId);
  if (ca && typeof ca.getAliveNodes === 'function') {
    return ca.getAliveNodes().some((n) => (n.id || n.nodeId) === ownerNodeId);
  }
  return true;
}

/**
 * True when this request must be served on this pod without routing.
 */
function servedHere(req) {
  const hop = interPodHop.verify(req);
  return hop.proxied || (hop.marked && !interPodHop.canSign());
}

/**
 * Relay `req` to the pod that owns `arn` when that is another live pod.
 *
 * @returns {Promise<boolean>} true when the request was relayed (the
 *   response has been sent); false when the caller should handle it here
 *   (this pod owns the channel, nobody owns it, the owner is not alive, the
 *   request is already a routed hop, or no ChannelRouter is wired).
 */
async function relayToOwner(deps, arn, req, res, log) {
  if (servedHere(req)) return false;
  const channelRouter = deps.channelRouter;
  if (!channelRouter || typeof channelRouter.getOwnerNodeId !== 'function'
      || typeof channelRouter.proxyRequestToOwner !== 'function') return false;
  let ownerNodeId = null;
  try { ownerNodeId = await channelRouter.getOwnerNodeId(arn); } catch (_) { ownerNodeId = null; }
  if (!ownerNodeId || ownerNodeId === channelRouter.nodeId) return false;
  // Same rule as the OWNED_PATTERNS middleware (K10): an owner that is not
  // alive any more is not relayed to; this pod handles the request.
  if (!_ownerIsAlive(deps, ownerNodeId)) {
    if (log) log.info({ arn, deadOwner: ownerNodeId }, 'owner not alive — handling on this pod');
    return false;
  }
  if (log) log.info({ arn, ownerNodeId }, 'relaying to the channel owner');
  await channelRouter.proxyRequestToOwner(arn, req, res);
  return true;
}

module.exports = { relayToOwner, servedHere };
