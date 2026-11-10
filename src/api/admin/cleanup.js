// Lifecycle cleanup tools: prune Redis state that no longer reflects reality.
//
//   GET  /api/admin/cleanup/dry-run  → list what WOULD be pruned (no mutations)
//                                      Auth: ADMIN_TOKEN (read-only)
//   POST /api/admin/cleanup/nodes    → drop nodes with no heartbeat in `staleAfterSec`
//                                      Auth: OPS_TOKEN (or ADMIN_TOKEN fallback)
//   POST /api/admin/cleanup/recordings
//         body: { arns?: string[] }  → optional filter; defaults to all channels
//     Removes recording-list entries whose MP4 is NOT reachable on the
//     currently-registered pod for that record.
//                                      Auth: OPS_TOKEN (or ADMIN_TOKEN fallback)
//   POST /api/admin/cleanup/all      → shorthand for nodes + recordings
//                                      Auth: OPS_TOKEN (or ADMIN_TOKEN fallback)
//
// See src/auth/opsAuth.js for the two-tier token scheme.

const fs = require('fs');
const path = require('path');
const adminAuth = require('../../auth/adminAuth');
const opsAuth = require('../../auth/opsAuth');

// True when storage (not this pod's disk) holds media for the record: a
// track, segment or composed output with a non-file URL. Such a record is
// playable after its local files are gone (per-peer recordings never have a
// `recording_N.mp4`; released recordings have no local files at all), so it
// is not an orphan.
function hasStoredMedia(rec) {
  if (!rec || typeof rec !== 'object') return false;
  const stored = (url) => typeof url === 'string' && url.length > 0 && !url.startsWith('file://');
  if (stored(rec.composedUrl)) return true;
  const entries = [
    ...(Array.isArray(rec.tracks) ? rec.tracks : []),
    ...(Array.isArray(rec.segments) ? rec.segments : []),
  ];
  return entries.some((e) => e && stored(e.url) && e.uploadStatus !== 'pending' && e.uploadStatus !== 'failed');
}

// dryRun: report what would be removed without deleting anything.
async function pruneStaleNodes(deps, { staleAfterSec = 30, dryRun = false } = {}) {
  const { redisMesh } = deps;
  if (!redisMesh || !redisMesh.client) return { removed: [], kept: [] };
  const nodes = await redisMesh.getActiveNodes().catch(() => []);
  const now = Date.now();
  const removed = [];
  const kept = [];
  for (const n of nodes) {
    // lastSeen may be a number (ms or seconds since epoch) or an ISO string
    // depending on how Redis stored it; handle all three.
    const raw = n.lastSeen ?? n.lastHeartbeat ?? 0;
    let lastSeen;
    if (typeof raw === 'string') lastSeen = Date.parse(raw) || 0;
    else if (typeof raw === 'number') lastSeen = raw < 1e11 ? raw * 1000 : raw;
    else lastSeen = 0;
    const ageSec = lastSeen > 0 ? (now - lastSeen) / 1000 : Infinity;
    const nodeId = n.id || n.nodeId;
    if (lastSeen && ageSec > staleAfterSec) {
      if (dryRun) {
        removed.push({ nodeId, ageSec: Math.round(ageSec) });
        continue;
      }
      try {
        await redisMesh.client.del(`nodes:${nodeId}`);
        // Legacy mesh-pipe key cleanup (cleanupStaleNodePipes) was removed
        // alongside hub#1007 — pipe state no longer lives in Redis.
        removed.push({ nodeId, ageSec: Math.round(ageSec) });
      } catch (err) {
        kept.push({ nodeId, reason: err.message });
      }
    } else {
      kept.push({ nodeId, ageSec: Math.round(ageSec) });
    }
  }
  return { removed, kept };
}

async function pruneOrphanRecordings(deps, { arns } = {}) {
  const { channelStore, recordingManager } = deps;
  if (!channelStore || !recordingManager) return { scanned: 0, removed: [] };
  const redis = channelStore.redis;
  if (!redis || !redis.connected) return { scanned: 0, removed: [] };

  // Pick target channel list. When no explicit filter, scan ALL recordings:*
  // keys in Redis (not just currently-registered channels) so we find
  // orphans for deleted channels too.
  let targets;
  if (Array.isArray(arns) && arns.length) {
    targets = arns;
  } else {
    try {
      const keys = await redis.client.keys('recordings:*');
      targets = keys.map(k => k.replace(/^recordings:/, ''));
    } catch (_) {
      const all = await channelStore.list().catch(() => []);
      targets = all.map(c => c.arn);
    }
  }

  const nodeId = process.env.NODE_ID;
  const recordingDir = recordingManager.outputDir || '/tmp/recordings';
  const scanned = [];
  const removed = [];

  for (const arn of targets) {
    const key = `recordings:${arn}`;
    const items = await redis.client.lRange(key, 0, -1).catch(() => []);
    const kept = [];
    for (const raw of items) {
      let rec;
      try { rec = JSON.parse(raw); } catch { continue; }
      scanned.push(rec.recordingId || '(unknown)');
      // Orphan check: if this record claims to live on a pod that exists but
      // the local file is gone, drop it. Only prune when WE (the handler pod)
      // are the owner — avoids racing other pods.
      const ourRecord = !rec.nodeId || rec.nodeId === nodeId;
      if (!ourRecord) { kept.push(raw); continue; }
      const localPath = rec.path && typeof rec.path === 'string' ? rec.path : null;
      const exists = localPath && fs.existsSync(localPath) &&
        fs.readdirSync(localPath).some(f => /recording_\d+\.mp4$/.test(f));
      if (exists || hasStoredMedia(rec)) { kept.push(raw); continue; }
      removed.push({ arn, recordingId: rec.recordingId, path: localPath });
    }
    // Rewrite the list with only the survivors
    if (kept.length !== items.length) {
      await redis.client.del(key);
      if (kept.length) await redis.client.rPush(key, kept);
    }
  }

  return { scanned: scanned.length, removed };
}

module.exports = (deps) => {
  const express = require('express');
  const r = express.Router();

  r.get('/dry-run', adminAuth, async (_req, res) => {
    try {
      // Dry-run: don't mutate (this route only needs the read-only admin
      // token). Stale nodes are listed, not deleted; orphan recordings are
      // previewed by scanning all recordings:* keys in Redis.
      const staleNodes = await pruneStaleNodes(deps, { staleAfterSec: 30, dryRun: true })
        .catch(e => ({ error: e.message }));
      const redis = deps.channelStore && deps.channelStore.redis;
      const orphanPreview = [];
      let totalKeys = 0;
      if (redis && redis.connected) {
        const keys = await redis.client.keys('recordings:*').catch(() => []);
        totalKeys = keys.length;
        for (const key of keys) {
          const arn = key.replace(/^recordings:/, '');
          const items = await redis.client.lRange(key, 0, -1).catch(() => []);
          for (const raw of items) {
            let rec; try { rec = JSON.parse(raw); } catch { continue; }
            const exists = rec.path && fs.existsSync(rec.path) &&
              fs.readdirSync(rec.path).some(f => /recording_\d+\.mp4$/.test(f));
            if (!exists && !hasStoredMedia(rec)) orphanPreview.push({ arn, recordingId: rec.recordingId, nodeId: rec.nodeId });
          }
        }
      }
      res.json({ stale_nodes: staleNodes, orphan_recordings: orphanPreview, redis_recording_keys: totalKeys });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/nodes', opsAuth, async (req, res) => {
    try {
      const staleAfterSec = Number(req.body && req.body.staleAfterSec) || 30;
      const result = await pruneStaleNodes(deps, { staleAfterSec });
      res.json(result);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/recordings', opsAuth, async (req, res) => {
    try {
      const arns = Array.isArray(req.body && req.body.arns) ? req.body.arns : undefined;
      const result = await pruneOrphanRecordings(deps, { arns });
      res.json(result);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  r.post('/all', opsAuth, async (req, res) => {
    try {
      const nodes = await pruneStaleNodes(deps, { staleAfterSec: 30 });
      const recs  = await pruneOrphanRecordings(deps, {});
      res.json({ nodes, recordings: recs });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  return r;
};

module.exports.pruneStaleNodes = pruneStaleNodes;
module.exports.pruneOrphanRecordings = pruneOrphanRecordings;
module.exports.hasStoredMedia = hasStoredMedia;
