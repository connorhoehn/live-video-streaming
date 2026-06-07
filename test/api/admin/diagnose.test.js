'use strict';
/**
 * Unit tests for src/api/admin/diagnose.js — the operator-facing
 * multi-pod aggregator endpoint hit when "publisher on sfu-0,
 * viewer on sfu-1" fails.
 *
 *   GET /api/admin/diagnose/:arn
 *
 * Validates: adminAuth wiring; pod-discovery order (clusterAdapter →
 * redisMesh → 503); producer local-vs-piped bucketing; WebRtc
 * transport arn-filter heuristic; pipe-transport mapping; per-pod
 * unreachable error capture; summary aggregation across healthy pods;
 * wsSubscribers local-pod guard; outer try/catch 500.
 *
 * Pod backends are real in-process http.createServer instances —
 * makeHttpRequest is not monkey-patched.
 */

const assert = require('assert');
const express = require('express');
const http = require('http');

const diagnoseAdmin = require('../../../src/api/admin/diagnose');

// ── Test doubles ─────────────────────────────────────────────────────────────

function makeApp(deps) {
  const app = express();
  app.use('/api/admin/diagnose', diagnoseAdmin(deps));
  return app;
}

function reqClient(app, { method, path, token }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      const headers = {};
      if (token) headers.authorization = `Bearer ${token}`;
      const r = http.request({ hostname: '127.0.0.1', port, path, method, headers }, (res) => {
        let data = '';
        res.on('data', c => { data += c; });
        res.on('end', () => {
          server.close();
          let parsed = null;
          try { parsed = data ? JSON.parse(data) : null; } catch { parsed = data; }
          resolve({ status: res.statusCode, body: parsed });
        });
      });
      r.on('error', reject);
      r.end();
    });
  });
}

// Stand up an in-process pod backend exposing /api/diag and
// /api/channels/:arn/producers. Returns { host, port, close }.
function makePodBackend({ diag = {}, producers = [], diagStatus = 200, producersStatus = 200, diagError = false } = {}) {
  return new Promise((resolve) => {
    const srv = http.createServer((req, res) => {
      if (diagError) {
        // Force a socket-level error: destroy without writing.
        return req.socket.destroy();
      }
      if (req.url === '/api/diag') {
        res.statusCode = diagStatus;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(diag));
        return;
      }
      if (req.url.startsWith('/api/channels/')) {
        res.statusCode = producersStatus;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(producers));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      resolve({ host: '127.0.0.1', port, close: () => new Promise(r => srv.close(r)) });
    });
  });
}

// ── Test runner ──────────────────────────────────────────────────────────────

let passed = 0; let failed = 0;
async function t(name, fn) {
  try { await fn(); console.log(`  ok - ${name}`); passed++; }
  catch (err) {
    console.error(`  FAIL - ${name}: ${err.message}`);
    if (err.stack) console.error(err.stack.split('\n').slice(1, 4).join('\n'));
    failed++;
  }
}

async function main() {
  console.log('admin/diagnose.js — multi-pod aggregator');

  const TOKEN = 'test-admin-secret';
  const originalToken = process.env.ADMIN_TOKEN;
  process.env.ADMIN_TOKEN = TOKEN;
  const ARN = 'arn:aws:ivs::123:channel/abc';
  const PATH = `/api/admin/diagnose/${encodeURIComponent(ARN)}`;

  try {
    // ── Auth ──────────────────────────────────────────────────────────────────

    await t('GET without bearer → 401', async () => {
      const res = await reqClient(makeApp({ clusterAdapter: { getAliveNodes: () => [] } }),
        { method: 'GET', path: PATH });
      assert.strictEqual(res.status, 401);
    });

    await t('GET with wrong bearer → 401', async () => {
      const res = await reqClient(makeApp({ clusterAdapter: { getAliveNodes: () => [] } }),
        { method: 'GET', path: PATH, token: 'nope' });
      assert.strictEqual(res.status, 401);
    });

    await t('ADMIN_TOKEN unset → 500 server-misconfigured', async () => {
      delete process.env.ADMIN_TOKEN;
      const res = await reqClient(makeApp({ clusterAdapter: { getAliveNodes: () => [] } }),
        { method: 'GET', path: PATH });
      assert.strictEqual(res.status, 500);
      assert.match(res.body.error, /ADMIN_TOKEN unset/);
      process.env.ADMIN_TOKEN = TOKEN;
    });

    // ── Pod discovery ────────────────────────────────────────────────────────

    await t('no pods discoverable from any source → 503', async () => {
      const res = await reqClient(
        makeApp({
          clusterAdapter: { getAliveNodes: () => [] },
          redisMesh: { connected: true, getActiveNodes: async () => [] },
        }),
        { method: 'GET', path: PATH, token: TOKEN }
      );
      assert.strictEqual(res.status, 503);
      assert.match(res.body.error, /no pods discoverable/);
    });

    await t('clusterAdapter throws → falls through to redisMesh', async () => {
      const pod = await makePodBackend({ diag: { webRtc: [], pipe: [] }, producers: [] });
      try {
        const res = await reqClient(
          makeApp({
            clusterAdapter: { getAliveNodes: () => { throw new Error('gossip-down'); } },
            redisMesh: { connected: true, getActiveNodes: async () => [{ id: 'sfu-r', host: pod.host, port: pod.port }] },
          }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.pods.length, 1);
        assert.strictEqual(res.body.pods[0].nodeId, 'sfu-r');
      } finally { await pod.close(); }
    });

    await t('redisMesh.getActiveNodes throws → still 503', async () => {
      const res = await reqClient(
        makeApp({
          clusterAdapter: { getAliveNodes: () => [] },
          redisMesh: { connected: true, getActiveNodes: async () => { throw new Error('redis-down'); } },
        }),
        { method: 'GET', path: PATH, token: TOKEN }
      );
      assert.strictEqual(res.status, 503);
    });

    await t('clusterAdapter is primary; redisMesh is NOT consulted when adapter returns nodes', async () => {
      const pod = await makePodBackend({ diag: { webRtc: [], pipe: [] }, producers: [] });
      let meshHit = false;
      try {
        const res = await reqClient(
          makeApp({
            clusterAdapter: { getAliveNodes: () => [{ id: 'sfu-c', host: pod.host, port: pod.port }] },
            redisMesh: { connected: true, getActiveNodes: async () => { meshHit = true; return []; } },
          }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        assert.strictEqual(meshHit, false);
        assert.strictEqual(res.body.pods[0].nodeId, 'sfu-c');
      } finally { await pod.close(); }
    });

    await t('node shape uses nodeId/address aliases when id/host are absent', async () => {
      const pod = await makePodBackend({ diag: { webRtc: [], pipe: [] }, producers: [] });
      try {
        const res = await reqClient(
          makeApp({
            clusterAdapter: { getAliveNodes: () => [{ nodeId: 'sfu-alias', address: pod.host, port: pod.port }] },
          }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.pods[0].nodeId, 'sfu-alias');
        assert.strictEqual(res.body.pods[0].host, pod.host);
      } finally { await pod.close(); }
    });

    // ── Producer bucketing ───────────────────────────────────────────────────

    await t('producers split into local (isPiped=false) vs piped (isPiped=true)', async () => {
      const pod = await makePodBackend({
        diag: { webRtc: [], pipe: [] },
        producers: [
          { producerId: 'p1', isPiped: false },
          { producerId: 'p2', isPiped: true },
          { producerId: 'p3', isPiped: false },
        ],
      });
      try {
        const res = await reqClient(
          makeApp({ clusterAdapter: { getAliveNodes: () => [{ id: 'sfu-0', host: pod.host, port: pod.port }] } }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.pods[0].localProducers.length, 2);
        assert.strictEqual(res.body.pods[0].pipedProducers.length, 1);
        assert.strictEqual(res.body.pods[0].pipedProducers[0].producerId, 'p2');
      } finally { await pod.close(); }
    });

    await t('non-array producers response is tolerated (empty buckets)', async () => {
      const pod = await makePodBackend({
        diag: { webRtc: [], pipe: [] },
        producers: { error: 'not an array' },
      });
      try {
        const res = await reqClient(
          makeApp({ clusterAdapter: { getAliveNodes: () => [{ id: 'sfu-0', host: pod.host, port: pod.port }] } }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        assert.deepStrictEqual(res.body.pods[0].localProducers, []);
        assert.deepStrictEqual(res.body.pods[0].pipedProducers, []);
      } finally { await pod.close(); }
    });

    // ── WebRtc transport filter ──────────────────────────────────────────────

    await t('WebRtc transport included when its producer id intersects arn producers', async () => {
      const pod = await makePodBackend({
        diag: {
          webRtc: [
            { id: 't-keep', type: 'webrtc', iceState: 'connected', dtlsState: 'connected',
              bytesRecv: 100, bytesSent: 200, producerCount: 1, consumerCount: 0,
              producers: [{ id: 'p1' }], consumers: [] },
            { id: 't-drop', type: 'webrtc', iceState: 'new', dtlsState: 'new',
              bytesRecv: 0, bytesSent: 0, producerCount: 0, consumerCount: 0,
              producers: [{ id: 'p-other' }], consumers: [] },
          ],
          pipe: [],
        },
        producers: [{ producerId: 'p1', isPiped: false }],
      });
      try {
        const res = await reqClient(
          makeApp({ clusterAdapter: { getAliveNodes: () => [{ id: 'sfu-0', host: pod.host, port: pod.port }] } }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        const ts = res.body.pods[0].webRtcTransports;
        assert.strictEqual(ts.length, 1);
        assert.strictEqual(ts[0].id, 't-keep');
        assert.strictEqual(ts[0].iceState, 'connected');
        assert.strictEqual(ts[0].bytesRecv, 100);
      } finally { await pod.close(); }
    });

    await t('WebRtc transport with consumers is included even if producers do not match', async () => {
      const pod = await makePodBackend({
        diag: {
          webRtc: [{
            id: 't-viewer', type: 'webrtc', iceState: 'connected', dtlsState: 'connected',
            producers: [], consumers: [{ id: 'c1' }], consumerCount: 1, producerCount: 0,
            bytesRecv: 0, bytesSent: 500,
          }],
          pipe: [],
        },
        producers: [{ producerId: 'p-elsewhere', isPiped: true }],
      });
      try {
        const res = await reqClient(
          makeApp({ clusterAdapter: { getAliveNodes: () => [{ id: 'sfu-1', host: pod.host, port: pod.port }] } }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.pods[0].webRtcTransports.length, 1);
        assert.strictEqual(res.body.pods[0].webRtcTransports[0].id, 't-viewer');
      } finally { await pod.close(); }
    });

    // ── Pipe transports ──────────────────────────────────────────────────────

    await t('pipe transports mapped with id/remoteNodeId/bytesRecv/bytesSent', async () => {
      const pod = await makePodBackend({
        diag: {
          webRtc: [],
          pipe: [
            { id: 'pipe-a', remoteNodeId: 'sfu-1', bytesRecv: 10, bytesSent: 20, extra: 'dropped' },
            { id: 'pipe-b', remoteNodeId: 'sfu-2', bytesRecv: 30, bytesSent: 40 },
          ],
        },
        producers: [],
      });
      try {
        const res = await reqClient(
          makeApp({ clusterAdapter: { getAliveNodes: () => [{ id: 'sfu-0', host: pod.host, port: pod.port }] } }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        const pts = res.body.pods[0].pipeTransports;
        assert.strictEqual(pts.length, 2);
        assert.deepStrictEqual(pts[0], { id: 'pipe-a', remoteNodeId: 'sfu-1', bytesRecv: 10, bytesSent: 20 });
        assert.strictEqual(pts[0].extra, undefined);
      } finally { await pod.close(); }
    });

    // ── Per-pod error capture ────────────────────────────────────────────────

    await t('unreachable pod returns {nodeId,host,port,error} and is skipped in summary', async () => {
      const healthy = await makePodBackend({
        diag: { webRtc: [], pipe: [{ id: 'pipe-x', remoteNodeId: 'sfu-bad', bytesRecv: 1, bytesSent: 1 }] },
        producers: [{ producerId: 'p1', isPiped: false }],
      });
      try {
        const res = await reqClient(
          makeApp({
            clusterAdapter: { getAliveNodes: () => [
              { id: 'sfu-healthy', host: healthy.host, port: healthy.port },
              // 127.0.0.1:1 is reliably unreachable (ECONNREFUSED).
              { id: 'sfu-dead', host: '127.0.0.1', port: 1 },
            ] },
          }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.pods.length, 2);
        const dead = res.body.pods.find(p => p.nodeId === 'sfu-dead');
        assert.ok(dead.error, 'dead pod has error');
        assert.strictEqual(dead.host, '127.0.0.1');
        assert.strictEqual(dead.port, 1);
        // Summary aggregates healthy only.
        assert.strictEqual(res.body.summary.producers, 1);
        assert.strictEqual(res.body.summary.pipeTransports, 1);
      } finally { await healthy.close(); }
    });

    await t('producers endpoint failure → empty array, pod still reported (not errored)', async () => {
      const pod = await makePodBackend({
        diag: { webRtc: [], pipe: [] },
        producers: 'not-json{{',
        producersStatus: 500,
      });
      try {
        const res = await reqClient(
          makeApp({ clusterAdapter: { getAliveNodes: () => [{ id: 'sfu-0', host: pod.host, port: pod.port }] } }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        // Empty producer buckets, but pod is healthy (not error-tagged).
        assert.ok(!res.body.pods[0].error, 'pod has no error tag');
        assert.deepStrictEqual(res.body.pods[0].localProducers, []);
      } finally { await pod.close(); }
    });

    // ── Summary aggregation ──────────────────────────────────────────────────

    await t('summary sums producers/pipeTransports/webRtcTransports/viewers across pods', async () => {
      const podA = await makePodBackend({
        diag: {
          webRtc: [{
            id: 'ta', type: 'webrtc', producers: [{ id: 'p1' }], consumers: [{ id: 'c1' }, { id: 'c2' }],
            consumerCount: 2, producerCount: 1,
          }],
          pipe: [{ id: 'pa', remoteNodeId: 'B', bytesRecv: 1, bytesSent: 1 }],
        },
        producers: [{ producerId: 'p1', isPiped: false }],
      });
      const podB = await makePodBackend({
        diag: {
          webRtc: [{
            id: 'tb', type: 'webrtc', producers: [], consumers: [{ id: 'c3' }],
            consumerCount: 1, producerCount: 0,
          }],
          pipe: [{ id: 'pb', remoteNodeId: 'A', bytesRecv: 1, bytesSent: 1 }],
        },
        producers: [{ producerId: 'p2', isPiped: true }],
      });
      try {
        const res = await reqClient(
          makeApp({ clusterAdapter: { getAliveNodes: () => [
            { id: 'A', host: podA.host, port: podA.port },
            { id: 'B', host: podB.host, port: podB.port },
          ] } }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.summary.producers, 2);
        assert.strictEqual(res.body.summary.pipeTransports, 2);
        assert.strictEqual(res.body.summary.webRtcTransports, 2);
        assert.strictEqual(res.body.summary.viewers, 3);
      } finally { await podA.close(); await podB.close(); }
    });

    // ── wsSubscribers local-pod guard ────────────────────────────────────────

    await t('wsSubscribers populated only on the pod whose nodeId matches deps.nodeId', async () => {
      const podA = await makePodBackend({ diag: { webRtc: [], pipe: [] }, producers: [] });
      const podB = await makePodBackend({ diag: { webRtc: [], pipe: [] }, producers: [] });
      try {
        const res = await reqClient(
          makeApp({
            clusterAdapter: { getAliveNodes: () => [
              { id: 'sfu-A', host: podA.host, port: podA.port },
              { id: 'sfu-B', host: podB.host, port: podB.port },
            ] },
            nodeId: 'sfu-A',
            streamEventsHub: { subscriberCount: () => 7 },
          }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        const a = res.body.pods.find(p => p.nodeId === 'sfu-A');
        const b = res.body.pods.find(p => p.nodeId === 'sfu-B');
        assert.strictEqual(a.wsSubscribers, 7);
        assert.strictEqual(b.wsSubscribers, 0);
      } finally { await podA.close(); await podB.close(); }
    });

    await t('wsSubscribers stays 0 when streamEventsHub is unwired', async () => {
      const pod = await makePodBackend({ diag: { webRtc: [], pipe: [] }, producers: [] });
      try {
        const res = await reqClient(
          makeApp({
            clusterAdapter: { getAliveNodes: () => [{ id: 'sfu-A', host: pod.host, port: pod.port }] },
            nodeId: 'sfu-A',
            // no streamEventsHub
          }),
          { method: 'GET', path: PATH, token: TOKEN }
        );
        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.pods[0].wsSubscribers, 0);
      } finally { await pod.close(); }
    });

    // ── Outer try/catch ──────────────────────────────────────────────────────

    await t('outer try/catch returns 500 on internal failure', async () => {
      const res = await reqClient(
        makeApp({
          clusterAdapter: {
            getAliveNodes: () => {
              // Pass discovery guard with a single node, then blow up during pod query
              // by returning a node whose port handling throws inside map.
              return [{ get id() { throw new Error('boom-during-map'); } }];
            },
          },
        }),
        { method: 'GET', path: PATH, token: TOKEN }
      );
      assert.strictEqual(res.status, 500);
      assert.match(res.body.error, /boom-during-map/);
    });

    // ── Summary ──────────────────────────────────────────────────────────────

    console.log(`\nadmin/diagnose.js: ${passed} passed, ${failed} failed`);
    if (failed > 0) process.exit(1);
  } finally {
    if (originalToken === undefined) delete process.env.ADMIN_TOKEN;
    else process.env.ADMIN_TOKEN = originalToken;
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
