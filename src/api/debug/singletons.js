// GET /api/debug/singletons — singleton leadership snapshot.
//
// On-call runbook companion: shows each singleton lock's current leader
// and lease expiry in one curl so operators can diagnose missing-leader
// alerts without redis-cli. Complements /api/cluster/singletons which
// exposes the same data but without admin-auth gating and with a
// slightly different shape optimised for the Admin UI cluster tab.
//
// Response shape (stable; consumers may pin):
//   {
//     "recording-gc":      {
//       "leader":         "sfu-2",        // null when no leader or Redis unreachable
//       "leaseExpiresAt": "ISO8601",       // null when Redis unreachable / key missing
//       "isLocal":        false,           // true when THIS pod holds the lease
//       "lastHeartbeat":  "ISO8601"        // null — not tracked on in-memory entry
//     },
//     "channel-reaper":    { ... },
//     "metrics-aggregator": { ... },
//     "room-membership-sweeper": { ... }
//   }
//
// The response keys are exactly the group names SingletonManager uses.
// Groups not registered on this pod (e.g. room-membership-sweeper when
// RM_DEAD_POD_SWEEP_ENABLED is off) appear with all-null values.
//
// Admin auth required. Read-only. One Redis GET per group (parallel),
// same as /api/cluster/singletons.
//
// Why this is separate from /api/cluster/singletons:
//   - Auth-gated (consistent with other /api/debug/* endpoints).
//   - Response shape is keyed by group name for easy curl | jq '.["recording-gc"]'.
//   - Includes an explicit isLocal flag so the on-call can instantly see
//     which groups THIS pod leads without reading every leader field.

'use strict';

const log = require('../../log').child({ subsystem: 'api-debug-singletons' });

// Canonical group list. Groups absent from SingletonManager._leases still
// appear in the response with null values so operators see a complete picture
// even on pods where some workers are disabled.
const ALL_GROUPS = [
  'recording-gc',
  'channel-reaper',
  'metrics-aggregator',
  'room-membership-sweeper',
];

const handler = (deps) => async (req, res) => {
  try {
    const mgr = deps && deps.singletonManager;

    // If SingletonManager is not wired (single-pod dev, missing channelRedis),
    // return all-null entries so the caller can distinguish "not wired" from
    // "wired but no leader yet".
    if (!mgr || typeof mgr.snapshot !== 'function') {
      const empty = {};
      for (const group of ALL_GROUPS) {
        empty[group] = { leader: null, leaseExpiresAt: null, isLocal: false, lastHeartbeat: null };
      }
      res.setHeader('Cache-Control', 'no-cache');
      return res.json(empty);
    }

    // snapshot() returns { nodeId, ttlMs, groups: [...] } where each group
    // has { group, myOwnerId, isLocalLeader, workerRunning, currentOwner,
    //       leaseExpiresAt }.
    const snap = await mgr.snapshot();
    const byGroup = new Map((snap.groups || []).map((g) => [g.group, g]));

    const result = {};
    for (const group of ALL_GROUPS) {
      const entry = byGroup.get(group);
      if (!entry) {
        // Group not participating on this pod.
        result[group] = { leader: null, leaseExpiresAt: null, isLocal: false, lastHeartbeat: null };
        continue;
      }
      result[group] = {
        // currentOwner is the Redis-confirmed ownerId string
        // (e.g. "sfu-2:recording-gc"). Strip the ":groupId" suffix
        // so operators see "sfu-2" rather than the internal composite.
        leader: entry.currentOwner
          ? entry.currentOwner.replace(new RegExp(`:${group}$`), '')
          : null,
        leaseExpiresAt: entry.leaseExpiresAt || null,
        isLocal: !!entry.isLocalLeader,
        // Heartbeat timestamp is not exposed by LeasedKVLock; always null.
        lastHeartbeat: null,
      };
    }

    res.setHeader('Cache-Control', 'no-cache');
    res.json(result);
  } catch (err) {
    log.error({ err: err && err.message }, 'debug/singletons failed');
    res.status(500).json({ error: err && err.message });
  }
};

module.exports = handler;
module.exports.handler = handler;
