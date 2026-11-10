/**
 * src/server.js signal handling with a session open: spawn the real server
 * (throwaway redis-server, one mediasoup worker), open a WHIP publisher
 * session from a synthetic SDP offer (no ICE/DTLS peer, so no media — the
 * transport exists, which is what the drain counts), then:
 *
 *   - first SIGTERM: the drain must wait (DRAIN_TIMEOUT_MS is 30 s) with
 *     the process alive and readiness 503 `draining`;
 *   - second SIGTERM during that wait: exit at once with code 1
 *     (createShutdownController in src/cluster/lifecycle.js).
 *
 * That check is marked todo: today the first SIGTERM also fires mediasoup's
 * own per-worker signal listener, which closes the worker, so the session
 * is gone before the drain looks and the process exits 0 in milliseconds.
 *
 * Skipped when `redis-server` is not on PATH (channel create needs Redis)
 * or a mediasoup worker cannot be spawned.
 *
 * Run: node --test test/server-shutdown-signals.test.js
 */

'use strict';

const assert = require('assert');
const { describe, it, before, after } = require('node:test');

const {
  allocateServerPorts, findRedisServer, indexOfMsg, pollUntil, request, sleep,
  startRedis, startServer, waitForExit,
} = require('./helpers/server-process');
const { OBS } = require('./whip/syntheticOffers');

const ADMIN_TOKEN = 'shutdown-signals-admin-token-0123456789';
const OPS_TOKEN = 'shutdown-signals-ops-token-0123456789ab';

let skipReason = findRedisServer() ? null : 'redis-server not on PATH';

before(async () => {
  if (skipReason) return;
  try {
    const mediasoup = require('mediasoup');
    const w = await mediasoup.createWorker({ logLevel: 'error' });
    w.close();
  } catch (err) {
    skipReason = `mediasoup worker unavailable: ${err.message}`;
  }
});

describe('server shutdown signals with a session open', { timeout: 60_000 }, () => {
  let redis = null;
  let server = null;
  let ready = false;

  after(async () => {
    if (server) await server.stop();
    if (redis) await redis.stop();
  });

  const withLogs = (msg) => `${msg}\n--- last server log lines ---\n${server.tail(60)}`;

  it('boots and accepts a WHIP publisher session', async (t) => {
    if (skipReason) return t.skip(skipReason);
    redis = await startRedis();
    const ports = await allocateServerPorts();
    server = startServer({
      ports,
      redisUrl: redis.url,
      env: {
        ADMIN_TOKEN,
        OPS_TOKEN,
        LVS_WEBHOOK_SECRET: 'shutdown-signals-webhook-secret-0123456789',
        CLUSTER_LISTEN_ADDRESS: '127.0.0.1',
        DRAIN_TIMEOUT_MS: '30000',
        SHUTDOWN_TEARDOWN_MS: '5000',
      },
    });
    const base = server.baseUrl;
    const live = await pollUntil(`${base}/api/health/ready`, (r) => r.status === 200, {
      deadlineMs: 20_000, child: server.child,
    });
    assert.ok(live.ok, withLogs(`server never became ready (last: ${live.last && live.last.status} ${live.last && live.last.text})`));

    // Recording off: the session should be the only thing the drain waits
    // for, and no ffmpeg is spawned.
    const created = await request(`${base}/api/channels`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'shutdown-signals', recordingConfiguration: { enabled: false } }),
    });
    assert.strictEqual(created.status, 201, withLogs(`create channel: ${created.status} ${created.text}`));
    const enc = encodeURIComponent(created.json.arn);

    const whip = await request(`${base}/api/channels/${enc}/whip`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/sdp' },
      body: OBS,
    });
    assert.strictEqual(whip.status, 201, withLogs(`WHIP: ${whip.status} ${whip.text}`));
    ready = true;
  });

  it('first SIGTERM drains while the session is open; a second SIGTERM exits at once with code 1', {
    todo: 'mediasoup 3.20 Worker adds process.once(SIGTERM/SIGINT) -> worker.close() '
      + '(node_modules/mediasoup/node/lib/Worker.js:232-233, onSignal :421) and src/server.js leaves it in place, '
      + 'so the first SIGTERM closes the worker and every transport; the drain sees zero sessions and the process '
      + 'exits 0 in milliseconds instead of waiting DRAIN_TIMEOUT_MS',
  }, async (t) => {
    if (skipReason) return t.skip(skipReason);
    assert.ok(ready, 'setup test did not finish');
    const { child } = server;

    child.kill('SIGTERM');
    await sleep(1500);
    assert.strictEqual(child.exitCode, null,
      withLogs(`process exited (code ${child.exitCode}) within 1.5 s of the first SIGTERM; DRAIN_TIMEOUT_MS is 30 s and a WHIP session was open`));
    assert.strictEqual(indexOfMsg(server.lines, 'drain complete'), -1, withLogs('drain completed with a session open'));
    const readiness = await request(`${server.baseUrl}/api/health/ready`);
    assert.strictEqual(readiness.status, 503);
    assert.strictEqual(readiness.json && readiness.json.reason, 'draining');

    const t0 = Date.now();
    child.kill('SIGTERM');
    const exit = await waitForExit(child, 3000);
    assert.ok(exit, withLogs('process still running 3 s after the second SIGTERM'));
    assert.deepStrictEqual(exit, { code: 1, signal: null }, withLogs('second SIGTERM must exit with code 1'));
    assert.ok(Date.now() - t0 < 1000, `second SIGTERM took ${Date.now() - t0} ms to exit`);
    assert.ok(indexOfMsg(server.lines, 'Second shutdown signal') >= 0, withLogs('no "Second shutdown signal" line'));
  });
});
