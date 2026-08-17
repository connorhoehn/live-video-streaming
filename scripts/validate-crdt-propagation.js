#!/usr/bin/env node
// validate-crdt-propagation.js — real-TCP validation of dcore >=4-node
// membership/metadata/entity propagation.
//
// Originally written as the repro/validation for the dcore
// "CRDT propagation fails at >=4 nodes" defect (memory:
// dcore_crdt_5plus_node_propagation_defect, repro 2026-06-11 on 48075513).
//
// Hypothesis under test: the defect was fixed by dcore c4c9e6c7
// ("always seed periodic gossip with local NodeInfo", 2026-06-11 13:22),
// which IS in the current LVS pin (edcf6912 / v0.41.0). This harness runs
// against live-video-streaming's INSTALLED node_modules/distributed-core —
// exactly what production pods run.
//
// Cluster shape mirrors EKS (the shape that broke):
//   - 5 nodes over REAL TCP on 127.0.0.1:4101-4105 (no in-memory adapters,
//     no pre-wired peers — per the dcore session's caution about benches
//     that bypass the broken paths).
//   - ALL nodes share the same 3-entry seed list (nodes 0-2), matching
//     SEED_NODES="sfu-0,sfu-1,sfu-2" on every pod. Nodes 3-4 are in
//     nobody's seed list — their dial addresses reach peers only via
//     gossip. That is the boundary where the original repro broke.
//   - registry: crdt, pubsub: memory-over-TCP, tcp transport — same as
//     src/services/cluster-adapter.js defaults on EKS.
//   - nodeMetadata.tags.browserUrl stamped POST-start (the LVS pattern
//     that c4c9e6c7 specifically fixed).
//
// Pass criteria (all within a 30s settle window):
//   A. every node's membership sees all 5 nodes ALIVE
//   B. every node's membership entry for EVERY peer carries
//      metadata.address + metadata.port (dial info gossiped through)
//   C. every node's membership entry for node-0 carries the post-start
//      tags.browserUrl stamp
//   D. node-0 claims channels:validation-arn; every OTHER node's entity
//      registry converges to ownerNodeId=node-0 — including nodes 3-4
//      (gossip-discovered). This is the exact check that returned
//      "503 no owner pod available" in the 2026-06-11 repro.
//   E. same as D for a claim made by node-4 (gossip-discovered publisher).

'use strict';

process.env.NODE_ENV = 'test';
const path = require('path');
const DCORE = process.env.DCORE_PATH || path.join(__dirname, '..', 'node_modules', 'distributed-core');
const { Cluster } = require(DCORE);

const N = 5;
const BASE = 4101;
const SEEDS = ['127.0.0.1:4101', '127.0.0.1:4102', '127.0.0.1:4103'];
const SETTLE_MS = 30000;
const POLL_MS = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollUntil(label, fn, timeoutMs = SETTLE_MS) {
  const start = Date.now();
  let lastDetail = '';
  while (Date.now() - start < timeoutMs) {
    const r = await fn();
    if (r === true) return { ok: true, ms: Date.now() - start };
    lastDetail = typeof r === 'string' ? r : '';
    await sleep(POLL_MS);
  }
  return { ok: false, ms: timeoutMs, detail: lastDetail };
}

async function main() {
  const clusters = [];
  console.log(`[harness] dcore=${DCORE}`);
  console.log(`[harness] starting ${N} nodes over real TCP, seeds=${SEEDS.join(',')} (nodes 3-4 unseeded — gossip-discovered)`);

  // CONCURRENT boot — EKS pods start in parallel (podManagementPolicy:
  // Parallel). Sequential boot lets later joiners capture earlier nodes'
  // final NodeInfo at JOIN time, which masks the post-start-stamp bug.
  await Promise.all(Array.from({ length: N }, async (_, i) => {
    const cluster = await Cluster.create({
      nodeId: `node-${i}`,
      topic: 'sfu-cluster',
      pubsub: { type: 'memory' },
      transport: {
        type: 'tcp',
        port: BASE + i,
        address: '127.0.0.1',
        announceAddress: '127.0.0.1',
        seedNodes: SEEDS,
      },
      registry: { type: 'crdt' },
      failureDetection: { heartbeatMs: 1000, deadTimeoutMs: 6000 },
      autoReclaim: { jitterMs: 500 },
    });
    await cluster.start();
    clusters[i] = cluster;
  }));

  // Stamp nodeMetadata AFTER the whole cluster has formed — the LVS
  // pattern (browserUrl stamped once the HTTP listener binds, well after
  // peers snapshotted this node's JOIN-time NodeInfo). This is the exact
  // condition c4c9e6c7 fixed; stamping before peers join masks it.
  const stamp = (i) => {
    const cluster = clusters[i];
    try {
      const cm = cluster.clusterManager;
      const meta = { tags: { browserUrl: `http://127.0.0.1:${3901 + i}` } };
      if (cm && typeof cm.setNodeMetadata === 'function') cm.setNodeMetadata(meta);
      else if (cm && cm.nodeMetadata) Object.assign(cm.nodeMetadata, meta);
      else if (cluster.nodeMetadata) Object.assign(cluster.nodeMetadata, meta);
      else console.log(`[warn] node-${i}: no nodeMetadata mutation surface found`);
    } catch (e) {
      console.log(`[warn] node-${i}: metadata stamp failed: ${e.message}`);
    }
  };

  const results = [];
  const record = (name, ok, ms, detail) => {
    results.push({ name, ok });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name} (${ms}ms)${detail ? ' — ' + detail : ''}`);
  };

  const getMembership = (c) => {
    // Facade surfaces differ across versions; try the known ones.
    if (typeof c.getMembership === 'function') return c.getMembership();
    if (c.clusterManager && typeof c.clusterManager.getMembership === 'function') return c.clusterManager.getMembership();
    if (c.clusterManager && c.clusterManager.membership && typeof c.clusterManager.membership.getAll === 'function') {
      const m = new Map();
      for (const e of c.clusterManager.membership.getAll()) m.set(e.id, e);
      return m;
    }
    throw new Error('no membership accessor found');
  };

  // A: full membership everywhere
  {
    const r = await pollUntil('membership', () => {
      for (let i = 0; i < N; i++) {
        const m = getMembership(clusters[i]);
        const alive = [...m.values()].filter((e) => e.status === 'ALIVE').length;
        if (alive < N) return `node-${i} sees ${alive}/${N} alive`;
      }
      return true;
    });
    record(`A: all ${N} nodes see ${N}/${N} ALIVE`, r.ok, r.ms, r.detail);
  }

  // Post-settle stamp — now that every peer holds a snapshot of every
  // node, mutate the tags. Propagation from here on relies on periodic
  // gossip re-carrying local NodeInfo (the c4c9e6c7 fix).
  for (let i = 0; i < N; i++) stamp(i);

  // B: dial addresses present for every peer on every node
  {
    const r = await pollUntil('dial-info', () => {
      for (let i = 0; i < N; i++) {
        const m = getMembership(clusters[i]);
        for (const [id, e] of m) {
          if (id === `node-${i}`) continue;
          const addr = e.metadata && e.metadata.address;
          const port = e.metadata && e.metadata.port;
          if (!addr || !port) return `node-${i} missing dial info for ${id} (addr=${addr} port=${port})`;
        }
      }
      return true;
    });
    record('B: every node has metadata.address+port for every peer (pubsub target requirement)', r.ok, r.ms, r.detail);
  }

  // C: post-start tag stamp visible everywhere
  {
    const r = await pollUntil('tags', () => {
      for (let i = 1; i < N; i++) {
        const m = getMembership(clusters[i]);
        const e = m.get('node-0');
        const url = e && e.metadata && e.metadata.tags && e.metadata.tags.browserUrl;
        if (!url) return `node-${i} missing node-0 tags.browserUrl`;
      }
      return true;
    });
    record('C: post-start tags.browserUrl for node-0 visible on all peers (c4c9e6c7 reproducer)', r.ok, r.ms, r.detail);
  }

  // D: entity claim on node-0 propagates to ALL nodes (the 2026-06-11 failing check)
  {
    await clusters[0].router.claim('channels:validation-arn', { metadata: { podId: 'node-0' } });
    const r = await pollUntil('claim-0', async () => {
      for (let i = 1; i < N; i++) {
        const rec = await clusters[i].registry.getEntity('channels:validation-arn');
        if (!rec) return `node-${i}: entity not present`;
        if (rec.ownerNodeId !== 'node-0') return `node-${i}: owner=${rec.ownerNodeId}`;
      }
      return true;
    });
    record('D: node-0 claim visible on nodes 1-4 incl. gossip-discovered 3+4', r.ok, r.ms, r.detail);
  }

  // E: claim made BY a gossip-discovered node propagates back to everyone
  {
    await clusters[4].router.claim('channels:validation-arn-2', { metadata: { podId: 'node-4' } });
    const r = await pollUntil('claim-4', async () => {
      for (let i = 0; i < N - 1; i++) {
        const rec = await clusters[i].registry.getEntity('channels:validation-arn-2');
        if (!rec) return `node-${i}: entity not present`;
        if (rec.ownerNodeId !== 'node-4') return `node-${i}: owner=${rec.ownerNodeId}`;
      }
      return true;
    });
    record('E: node-4 (gossip-discovered) claim visible on nodes 0-3', r.ok, r.ms, r.detail);
  }

  console.log('\n[harness] stopping clusters…');
  await Promise.allSettled(clusters.map((c) => c.stop()));

  const failed = results.filter((x) => !x.ok);
  console.log(failed.length === 0
    ? `\nRESULT: ALL ${results.length} CHECKS PASS — >=4-node CRDT propagation works on pin edcf6912`
    : `\nRESULT: ${failed.length}/${results.length} FAILED — defect still live: ${failed.map((f) => f.name).join('; ')}`);
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('[harness] fatal:', err);
  process.exit(2);
});
