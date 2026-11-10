/**
 * Boot smoke test: spawn the real `node src/server.js` (single node, one
 * mediasoup worker, free ports, temp dirs), check the health probes and a
 * handful of routes over HTTP, then SIGTERM it and check it drains and
 * exits 0 inside the shutdown budget with no error-level log lines.
 *
 * Two variants:
 *   - without Redis: REDIS_URL points at a closed local port. The server
 *     must still boot; liveness 200, readiness 503 `redis_unavailable`.
 *     Always runs.
 *   - with Redis: a throwaway `redis-server` (loopback, free port, no
 *     persistence, temp dir). Full happy path: probes, admin auth, channel
 *     create/read, WHEP on a channel that is not live, metrics, JWKS.
 *     Skipped when `redis-server` is not on PATH.
 *
 * Both skip (not fail) when a mediasoup worker cannot be spawned here.
 *
 * Error-level log lines: none are exempted. The two seen on a bare manual
 * boot are configuration warnings that a real deployment resolves, so the
 * test sets the env that resolves them instead of exempting them:
 *   - webhook "HMAC signing secret not configured" (pino level 50)
 *     -> LVS_WEBHOOK_SECRET is set.
 *   - `[ERROR] [ClusterManager] ... listens on a public address (0.0.0.0)
 *     with no cluster key material` -> CLUSTER_LISTEN_ADDRESS=127.0.0.1
 *     (single node, gossip needs no other interface).
 *
 * Run: node --test test/server-boot-smoke.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, before, after } = require('node:test');

const {
  allocateServerPorts, errorLines, findRedisServer, indexOfMsg, pollUntil,
  request, startRedis, startServer, waitForExit, waitForPidsGone, workerPids,
} = require('./helpers/server-process');

const ADMIN_TOKEN = 'boot-smoke-admin-token-0123456789abcdef';
const OPS_TOKEN = 'boot-smoke-ops-token-0123456789abcdefgh';
const BOOT_DEADLINE_MS = 20_000; // no-Redis boot waits ~5 s for Redis first
const EXIT_BUDGET_MS = 8_000; // DRAIN_TIMEOUT_MS 3000 + teardown, well under the 11 s force-exit

// Error-level lines allowed during a clean boot + shutdown, by message
// prefix. Empty on purpose: see the header for the two avoided by env.
const ERROR_EXEMPTIONS = [];

const BASE_ENV = {
  ADMIN_TOKEN,
  OPS_TOKEN,
  LVS_WEBHOOK_SECRET: 'boot-smoke-webhook-secret-0123456789abcdef',
  CLUSTER_LISTEN_ADDRESS: '127.0.0.1',
};

let mediasoupSkip = null;

before(async () => {
  try {
    const mediasoup = require('mediasoup');
    const w = await mediasoup.createWorker({ logLevel: 'error' });
    w.close();
  } catch (err) {
    mediasoupSkip = `mediasoup worker unavailable: ${err.message}`;
  }
});

function withLogs(server, message) {
  return `${message}\n--- last server log lines ---\n${server.tail(60)}`;
}

async function bootAndWaitLive(server) {
  const r = await pollUntil(`${server.baseUrl}/api/health/live`, (res) => res.status === 200, {
    deadlineMs: BOOT_DEADLINE_MS, child: server.child,
  });
  assert.ok(r.ok, withLogs(server, r.exited
    ? `server exited during boot (code ${server.child.exitCode}, signal ${server.child.signalCode})`
    : `/api/health/live not 200 within ${BOOT_DEADLINE_MS} ms (last: ${r.last && r.last.status})`));
}

/**
 * SIGTERM, then: exit 0 within budget, drain + shutdown lines in order, no
 * error-level lines, workers closed by the teardown (not by the signal) and
 * no worker child left behind.
 */
async function assertCleanShutdown(server) {
  server.child.kill('SIGTERM');
  const exit = await waitForExit(server.child, EXIT_BUDGET_MS);
  assert.ok(exit, withLogs(server, `process still running ${EXIT_BUDGET_MS} ms after SIGTERM`));
  assert.deepStrictEqual(exit, { code: 0, signal: null }, withLogs(server, 'unexpected exit after SIGTERM'));

  const lines = server.lines;
  const iSignal = indexOfMsg(lines, 'Received shutdown signal');
  const iStart = indexOfMsg(lines, 'drain started');
  const iDone = indexOfMsg(lines, 'drain complete');
  const iShut = indexOfMsg(lines, 'application shutdown complete');
  assert.ok(iSignal >= 0, withLogs(server, 'no "Received shutdown signal" line'));
  assert.ok(iStart > iSignal, withLogs(server, '"drain started" missing or before the signal line'));
  assert.ok(iDone > iStart, withLogs(server, '"drain complete" missing or out of order'));
  assert.ok(iShut > iDone, withLogs(server, '"application shutdown complete" missing or before drain complete'));

  const bad = errorLines(lines, ERROR_EXEMPTIONS);
  assert.deepStrictEqual(bad, [], withLogs(server, 'error-level / uncaught lines during boot + shutdown'));

  // The workers (and their routers) are closed by app.shutdown() after the
  // drain, not by the signal itself: WorkerPool removes the per-worker
  // SIGINT/SIGTERM listeners mediasoup registers.
  const iRouterClosed = indexOfMsg(lines, 'mediasoup router closed');
  assert.ok(iRouterClosed === -1 || iRouterClosed > iDone,
    withLogs(server, `"mediasoup router closed" at log line ${iRouterClosed}, "drain complete" at line ${iDone}`));
  const iPoolClosed = indexOfMsg(lines, 'closing worker pool');
  assert.ok(iPoolClosed > iDone && iPoolClosed < iShut,
    withLogs(server, `"closing worker pool" at log line ${iPoolClosed}; expected between drain complete (${iDone}) and shutdown complete (${iShut})`));

  // Every mediasoup-worker child is gone once the server has exited.
  const alive = await waitForPidsGone(workerPids(lines), 3000);
  assert.deepStrictEqual(alive, [], withLogs(server, `mediasoup-worker pids ${alive.join(',')} outlived the server`));
}

describe('server boot without Redis', { timeout: 60_000 }, () => {
  let server = null;

  after(async () => {
    if (server) await server.stop();
  });

  it('boots, is live but not ready (redis_unavailable), and exits 0 on SIGTERM', async (t) => {
    if (mediasoupSkip) return t.skip(mediasoupSkip);
    const ports = await allocateServerPorts();
    server = startServer({
      ports,
      redisUrl: `redis://127.0.0.1:${ports.closedPort}`, // nothing listens there
      env: BASE_ENV,
    });
    await bootAndWaitLive(server);

    const health = await request(`${server.baseUrl}/api/health`);
    assert.strictEqual(health.status, 200, withLogs(server, `/api/health: ${health.status} ${health.text}`));

    // Readiness may briefly report another reason while boot settles; it
    // must land on redis_unavailable and stay 503.
    const ready = await pollUntil(`${server.baseUrl}/api/health/ready`,
      (res) => res.json && res.json.reason === 'redis_unavailable', { deadlineMs: 5000, child: server.child });
    assert.ok(ready.ok, withLogs(server, `readiness never reported redis_unavailable (last: ${ready.last && ready.last.status} ${ready.last && ready.last.text})`));
    assert.strictEqual(ready.last.status, 503);
    assert.strictEqual(ready.last.json.status, 'unavailable');

    const liveAgain = await request(`${server.baseUrl}/api/health/live`);
    assert.strictEqual(liveAgain.status, 200, withLogs(server, 'liveness must not depend on Redis'));

    await assertCleanShutdown(server);
  });
});

describe('server boot with Redis', { timeout: 60_000 }, () => {
  const redisSkip = findRedisServer() ? null : 'redis-server not on PATH';
  let redis = null;
  let server = null;

  after(async () => {
    if (server) await server.stop();
    if (redis) await redis.stop();
  });

  it('serves the probes and core routes, then drains and exits 0 on SIGTERM', async (t) => {
    if (mediasoupSkip) return t.skip(mediasoupSkip);
    if (redisSkip) return t.skip(redisSkip);
    redis = await startRedis();
    const ports = await allocateServerPorts();
    server = startServer({ ports, redisUrl: redis.url, env: BASE_ENV });
    await bootAndWaitLive(server);
    const base = server.baseUrl;
    const admin = { Authorization: `Bearer ${ADMIN_TOKEN}` };

    // Probes. Readiness needs the Redis client connected and the cluster joined.
    const ready = await pollUntil(`${base}/api/health/ready`, (res) => res.status === 200, {
      deadlineMs: 10_000, child: server.child,
    });
    assert.ok(ready.ok, withLogs(server, `/api/health/ready not 200 (last: ${ready.last && ready.last.status} ${ready.last && ready.last.text})`));
    for (const p of ['/api/health', '/api/health/live']) {
      const r = await request(base + p);
      assert.strictEqual(r.status, 200, withLogs(server, `${p}: ${r.status} ${r.text}`));
    }

    // Admin route: refused without a credential, 200 with the admin bearer.
    const noAuth = await request(`${base}/api/admin/webhooks/dead-letters`);
    assert.ok([401, 403].includes(noAuth.status), withLogs(server, `unauthenticated dead-letters: ${noAuth.status}`));
    const dl = await request(`${base}/api/admin/webhooks/dead-letters`, { headers: admin });
    assert.strictEqual(dl.status, 200, withLogs(server, `dead-letters: ${dl.status} ${dl.text}`));
    assert.ok(dl.json && Array.isArray(dl.json.entries), `dead-letters body: ${dl.text}`);

    // Channel create needs OPS_TOKEN (opsAuth); read with the admin token.
    const created = await request(`${base}/api/channels`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'boot-smoke' }),
    });
    assert.strictEqual(created.status, 201, withLogs(server, `create channel: ${created.status} ${created.text}`));
    const arn = created.json && created.json.arn;
    assert.ok(arn, `create channel body has no arn: ${created.text}`);
    const enc = encodeURIComponent(arn);
    const got = await request(`${base}/api/channels/${enc}`, { headers: admin });
    assert.strictEqual(got.status, 200, withLogs(server, `get channel: ${got.status} ${got.text}`));
    assert.strictEqual(got.json.arn, arn);
    assert.strictEqual(got.json.name, 'boot-smoke');

    // WHEP before anyone publishes: 409 "no producers" (whep.js
    // sendNoProducers), or 425 if a producer exists but is not ready.
    const { CHROME } = require('./whip/syntheticOffers');
    const whep = await request(`${base}/api/channels/${enc}/whep`, {
      method: 'POST',
      headers: { ...admin, 'Content-Type': 'application/sdp' },
      body: CHROME,
    });
    assert.ok([409, 425].includes(whep.status), withLogs(server, `WHEP on a channel that is not live: ${whep.status} ${whep.text}`));

    // Metrics need the admin (or ops) bearer.
    const metrics = await request(`${base}/api/metrics`, { headers: admin });
    assert.strictEqual(metrics.status, 200, withLogs(server, `metrics: ${metrics.status}`));
    assert.match(metrics.headers.get('content-type') || '', /text\/plain/);
    assert.match(metrics.text, /^# TYPE sfu_active_transports gauge$/m);
    const metricsNoAuth = await request(`${base}/api/metrics`);
    assert.ok([401, 403].includes(metricsNoAuth.status), `unauthenticated metrics: ${metricsNoAuth.status}`);

    const jwks = await request(`${base}/api/.well-known/jwks.json`);
    assert.strictEqual(jwks.status, 200, withLogs(server, `jwks: ${jwks.status} ${jwks.text}`));
    assert.ok(jwks.json && Array.isArray(jwks.json.keys) && jwks.json.keys.length >= 1, `jwks body: ${jwks.text}`);
    for (const k of jwks.json.keys) {
      assert.strictEqual(k.kty, 'RSA');
      assert.ok(k.kid && k.n && k.e, `incomplete JWK: ${JSON.stringify(k)}`);
      assert.strictEqual(k.d, undefined, 'JWKS must not publish private key material');
    }

    await assertCleanShutdown(server);
  });
});
