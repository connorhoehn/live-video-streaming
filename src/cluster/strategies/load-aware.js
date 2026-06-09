// load-aware.js — placement strategy that picks the least-loaded peer pod.
//
// This is the strategy form of the original `_maybePlacementRedirect`
// (src/cluster/ChannelRouter.js) so the pre-Phase-2 behaviour can be
// expressed as a single-strategy pipeline (`LVS_PLACEMENT_PIPELINE=load-aware`)
// without losing parity.
//
// PlacementStrategy contract (ADR-003 + Phase-2 review):
//   id           — registry key, matches the filename
//   description  — operator-facing one-liner
//   pick(ctx)    — async; returns { redirect, reason, candidatesConsidered, scores }
//                  redirect: nodeId | null  (null = pass / abstain)
//
// Inputs the strategy consumes from `ctx`:
//   arn           — channel ARN being claimed (kept for trace logs)
//   peerLoadMap   — Map<nodeId, LoadEntry> pre-fetched by the registry
//   membership    — Map<nodeId, { status, ... }> from clusterManager
//   selfNodeId    — this pod's nodeId (excluded from candidate set)
//
// Inputs from the closure (factory args):
//   redirectMargin — pickLeastLoadedPeer min-delta gate
//
// Notes from the Phase-2 audit (agent 4):
//   - `LVS_AFFINITY_BONUS` is applied to `selfScore`, NOT to candidates,
//     so a pod hosting a room with N existing peers resists being asked
//     to give up that room to a less-loaded peer. Without this asymmetric
//     application the affinity pull never overcomes REDIRECT_MARGIN.
//   - Score floor at 0 prevents pathological negative scores for rooms
//     with 8+ co-residents on an idle pod (which would make every
//     comparison non-sensical).
//
// This module is pure — no Redis, no timers, no side effects. All math
// runs on the in-memory peerLoadMap pre-fetched in registry.js.

'use strict';

const { composeLoadScore, pickLeastLoadedPeer } = require('../placement');

const DEFAULT_REDIRECT_MARGIN = 0.15;

function buildLoadAware({
  redirectMargin = DEFAULT_REDIRECT_MARGIN,
  affinityBonus = 0,
  logger = null,
} = {}) {
  const log = logger || { debug: () => {}, info: () => {}, warn: () => {} };

  return {
    id: 'load-aware',
    description: 'Pick the least-loaded eligible peer pod; respects REDIRECT_MARGIN.',
    async pick(ctx) {
      const { arn, peerLoadMap, membership, selfNodeId, roomMateCount = 0 } = ctx;
      if (!peerLoadMap || typeof peerLoadMap.entries !== 'function' || peerLoadMap.size === 0) {
        return { redirect: null, reason: 'no-peer-load-map', candidatesConsidered: null, scores: null };
      }

      const selfEntry = peerLoadMap.get(selfNodeId);
      if (!selfEntry) {
        return { redirect: null, reason: 'no-self-sample', candidatesConsidered: null, scores: null };
      }
      const baseSelf = composeLoadScore(selfEntry);
      if (!Number.isFinite(baseSelf) || baseSelf <= 0) {
        return { redirect: null, reason: 'no-self-score', candidatesConsidered: null, scores: null };
      }
      // Apply affinity bonus to self (NOT candidates) per audit #4.
      // Floor at 0 so a high-roommate count on an idle pod doesn't go negative.
      const adjustedSelf = Math.max(0, baseSelf - affinityBonus * Math.min(roomMateCount, 8));

      const choice = pickLeastLoadedPeer({
        peerLoadMap,
        exclude: new Set([selfNodeId]),
      });
      if (!choice || !choice.nodeId) {
        return { redirect: null, reason: 'no-candidate', candidatesConsidered: null, scores: null };
      }

      // Membership gate — never redirect to a corpse.
      if (membership && typeof membership.get === 'function') {
        const peer = membership.get(choice.nodeId);
        if (!peer) return { redirect: null, reason: 'candidate-not-in-membership', candidatesConsidered: null, scores: null };
        if (peer.status && peer.status !== 'ALIVE' && peer.status !== 'SUSPECT') {
          return { redirect: null, reason: 'candidate-not-alive', candidatesConsidered: null, scores: null };
        }
      }

      const delta = (adjustedSelf - choice.score) / Math.max(adjustedSelf, 1);
      if (!Number.isFinite(delta) || delta <= redirectMargin) {
        log.debug({ arn, adjustedSelf, baseSelf, peerScore: choice.score, delta, roomMateCount },
          'load-aware: candidate not enough less-loaded; abstain');
        return { redirect: null, reason: 'below-margin', candidatesConsidered: [choice.nodeId],
          scores: { [selfNodeId]: adjustedSelf, [choice.nodeId]: choice.score } };
      }

      log.info({ arn, redirect: choice.nodeId, adjustedSelf, baseSelf, peerScore: choice.score, delta, roomMateCount },
        'load-aware: redirecting claim to less-loaded peer');
      return {
        redirect: choice.nodeId,
        reason: 'load_only',
        candidatesConsidered: [choice.nodeId],
        scores: { [selfNodeId]: adjustedSelf, [choice.nodeId]: choice.score },
      };
    },
  };
}

module.exports = buildLoadAware;
