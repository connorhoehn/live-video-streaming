// GET /api/cluster/singletons
//
// Operator-facing view of the SingletonManager's current fenced-lease
// holders. Lets an operator confirm "exactly one pod holds each
// election" without redis-cli, and distinguish split-brain risks
// (isLocalLeader=true but Redis says someone else holds it) from
// healthy elections in one glance.
//
// Response shape (stable; consumers may pin):
//   {
//     "nodeId": str,        // this pod's nodeId — context for myOwnerId
//     "ttlMs": int,         // lease TTL configured on this pod
//     "groups": [
//       {
//         "group": "recording-gc",
//         "myOwnerId": "sfu-0:recording-gc",
//         "isLocalLeader": true,
//         "workerRunning": true,
//         "currentOwner": "sfu-0:recording-gc",        // null if Redis unreachable / key missing
//         "leaseExpiresAt": "2026-06-07T12:34:56.000Z" // null if Redis unreachable / key missing
//       },
//       ...
//     ],
//     "ts": "2026-06-07T..."
//   }
//
// Empty `groups[]` is valid — means SingletonManager isn't wired
// (single-pod dev, missing channelRedis) — not an error.
//
// Why this exists: SINGLETON-SPLIT-BRAIN-2026-05-13.md flagged a CRDT-
// mode split-brain that read as "every pod has elected itself leader".
// The LeasedKVLock migration fixed it, but the only ways to verify
// before today were (a) read prom metrics, which doesn't tell you WHO
// owns the lease, just whether YOU do, or (b) ssh + redis-cli, which
// requires production access. This endpoint closes that gap.
//
// CORS open. Read-only. Cheap (one Redis GET per group, parallel).

'use strict';

const log = require('../../log').child({ subsystem: 'api-cluster-singletons' });

function corsHeaders(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
}

const handler = (deps) => async (req, res) => {
  corsHeaders(res);
  try {
    const mgr = deps && deps.singletonManager;
    if (!mgr || typeof mgr.snapshot !== 'function') {
      // SingletonManager not wired — return an empty groups list rather
      // than 503 so the admin UI can render "no singletons configured"
      // without an error toast. Single-pod dev environments hit this.
      res.setHeader('Cache-Control', 'no-cache');
      res.json({
        nodeId: null,
        ttlMs: null,
        groups: [],
        ts: new Date().toISOString(),
      });
      return;
    }
    const snap = await mgr.snapshot();
    res.setHeader('Cache-Control', 'no-cache');
    res.json({
      nodeId: snap.nodeId,
      ttlMs: snap.ttlMs,
      groups: snap.groups,
      ts: new Date().toISOString(),
    });
  } catch (err) {
    log.error({ err: err && err.message }, 'cluster/singletons failed');
    res.status(500).json({ error: err && err.message });
  }
};

module.exports = handler;
module.exports.handler = handler;
