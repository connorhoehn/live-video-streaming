/**
 * src/server.js signal handling against a real open session: spawn the real
 * server (throwaway redis-server, one mediasoup worker), open a WHIP
 * publisher session from a synthetic SDP offer (no ICE/DTLS peer, so no
 * media — the transport exists, which is what the drain counts), then
 * signal it. Each case boots its own server; the cases run concurrently.
 *
 *   - drain with the publisher leaving: after SIGTERM the process stays up,
 *     readiness is 503 `draining`, liveness 200, new WHIP/WHEP get 503, the
 *     stage socket receives `server.going-away`, the session's transport is
 *     still open; when the publisher DELETEs its WHIP resource the drain
 *     completes early and the process exits 0.
 *   - drain deadline: the session never leaves; at DRAIN_TIMEOUT_MS the
 *     drain gives up, teardown closes the transport, exit 0, all within
 *     DRAIN_TIMEOUT_MS + SHUTDOWN_TEARDOWN_MS.
 *   - second SIGTERM during the drain: exit at once with code 1.
 *   - SIGINT to the whole process group (a terminal Ctrl-C, which reaches
 *     the mediasoup-worker children too): shuts down with exit 0 and does
 *     not respawn the workers that exit under it.
 *
 * In every case the mediasoup-worker children are gone after the parent
 * exits. These depend on WorkerPool removing mediasoup's own per-worker
 * SIGINT/SIGTERM listeners (which would otherwise close every worker the
 * moment the signal arrives and turn the drain into a no-op).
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
  allocateServerPorts, errorLines, findRedisServer, indexOfMsg, openStageSocket, parseLine,
  pollUntil, request, sleep, startRedis, startServer, waitForExit, waitForPidsGone, workerPids,
} = require('./helpers/server-process');
const { OBS, CHROME } = require('./whip/syntheticOffers');

const ADMIN_TOKEN = 'shutdown-signals-admin-token-0123456789';
const OPS_TOKEN = 'shutdown-signals-ops-token-0123456789ab';
const ADMIN = { Authorization: `Bearer ${ADMIN_TOKEN}` };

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

function withLogs(server, msg) {
  return `${msg}\n--- last server log lines ---\n${server.tail(60)}`;
}

/** The parsed JSON of the first log line whose msg starts with `prefix`. */
function logJson(lines, prefix) {
  const i = indexOfMsg(lines, prefix);
  return i === -1 ? null : parseLine(lines[i]).json;
}

/** Index of the first line at or after `from` whose msg starts with `prefix`. */
function indexOfMsgAfter(lines, prefix, from) {
  const i = lines.slice(from).findIndex((l) => parseLine(l).msg.startsWith(prefix));
  return i === -1 ? -1 : from + i;
}

// Port allocation is serialized so concurrently booting servers cannot be
// handed the same port.
let allocChain = Promise.resolve();
const allocated = new Set();
function allocatePorts() {
  const next = allocChain.then(async () => {
    for (;;) {
      const ports = await allocateServerPorts();
      const all = Object.values(ports);
      if (all.some((p) => allocated.has(p))) continue;
      all.forEach((p) => allocated.add(p));
      return ports;
    }
  });
  allocChain = next.catch(() => {});
  return next;
}

describe('server shutdown signals with a session open', { concurrency: true, timeout: 60_000 }, () => {
  let redis = null;
  const servers = [];

  before(async () => {
    if (!skipReason) redis = await startRedis();
  });

  after(async () => {
    for (const s of servers) await s.stop();
    if (redis) await redis.stop();
  });

  /**
   * Boot a server, create a channel (recording off: the session is the only
   * thing the drain waits for, and no ffmpeg is spawned) and open a WHIP
   * publisher session on it.
   */
  async function bootWithSession(name, env, opts = {}) {
    const ports = await allocatePorts();
    const server = startServer({
      ports,
      redisUrl: redis.url,
      processGroup: !!opts.processGroup,
      env: {
        ADMIN_TOKEN,
        OPS_TOKEN,
        LVS_WEBHOOK_SECRET: 'shutdown-signals-webhook-secret-0123456789',
        CLUSTER_LISTEN_ADDRESS: '127.0.0.1',
        ...env,
      },
    });
    servers.push(server);
    const base = server.baseUrl;
    const ready = await pollUntil(`${base}/api/health/ready`, (r) => r.status === 200, {
      deadlineMs: 25_000, child: server.child,
    });
    assert.ok(ready.ok, withLogs(server, `server never became ready (last: ${ready.last && ready.last.status} ${ready.last && ready.last.text})`));

    const created = await request(`${base}/api/channels`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OPS_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, recordingConfiguration: { enabled: false } }),
    });
    assert.strictEqual(created.status, 201, withLogs(server, `create channel: ${created.status} ${created.text}`));
    const arn = created.json.arn;
    const enc = encodeURIComponent(arn);
    const sk = created.json.streamKey;
    const streamKey = typeof sk === 'string' ? sk : (sk && sk.value);
    assert.ok(streamKey, `create channel body has no stream key: ${created.text}`);

    const whip = await request(`${base}/api/channels/${enc}/whip`, {
      method: 'POST',
      headers: { ...ADMIN, 'Content-Type': 'application/sdp' },
      body: OBS,
    });
    assert.strictEqual(whip.status, 201, withLogs(server, `WHIP: ${whip.status} ${whip.text}`));
    const location = whip.headers.get('location');
    assert.ok(location, 'WHIP 201 without a Location header');

    const workers = workerPids(server.lines);
    assert.strictEqual(workers.length, 1, withLogs(server, 'expected one "worker initialized" line with a pid'));
    return { server, arn, enc, streamKey, location, workers };
  }

  /** After SIGTERM/SIGINT: still running, drain not complete, session untouched. */
  function assertStillDraining(server, iSignal, label) {
    assert.strictEqual(server.child.exitCode, null,
      withLogs(server, `${label}: process exited (code ${server.child.exitCode}) with a session open and the drain deadline far away`));
    assert.strictEqual(indexOfMsg(server.lines, 'drain complete'), -1, withLogs(server, `${label}: drain completed with a session open`));
    for (const m of ['mediasoup router closed', 'producer closed', 'closing worker pool']) {
      assert.strictEqual(indexOfMsgAfter(server.lines, m, iSignal), -1,
        withLogs(server, `${label}: "${m}" logged during the drain wait`));
    }
  }

  async function assertWorkersGone(server, workers) {
    const alive = await waitForPidsGone(workers, 3000);
    assert.deepStrictEqual(alive, [], withLogs(server, `mediasoup-worker pids ${alive.join(',')} outlived the server`));
  }

  it('drains while a session is open and finishes early once the publisher leaves', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const { server, arn, enc, streamKey, location, workers } = await bootWithSession('drain-early', {
      DRAIN_TIMEOUT_MS: '30000',
      SHUTDOWN_TEARDOWN_MS: '5000',
    });
    const base = server.baseUrl;
    // A viewer's stage socket, authenticated with a subscriber token minted
    // by the channel owner (the admin token is not a stage token outside
    // INSECURE_DEV_MODE).
    const minted = await request(`${base}/api/channels/${enc}/participant-tokens`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${streamKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'subscriber', participantId: 'shutdown-observer' }),
    });
    assert.strictEqual(minted.status, 200, withLogs(server, `participant token: ${minted.status} ${minted.text}`));
    const stage = await openStageSocket(server.wsUrl, arn, minted.json.token);
    t.after(() => stage.close());

    const iSignal = server.lines.length;
    const t0 = Date.now();
    server.child.kill('SIGTERM');

    const goingAway = await stage.waitForFrame('server.going-away', 3000);
    assert.ok(goingAway, withLogs(server, `no server.going-away frame; frames: ${JSON.stringify(stage.frames)}`));
    assert.strictEqual(goingAway.reason, 'draining');
    assert.strictEqual(goingAway.reconnect, true);

    const readiness = await pollUntil(`${base}/api/health/ready`, (r) => r.status === 503, { deadlineMs: 2000, child: server.child });
    assert.ok(readiness.ok, withLogs(server, `readiness not 503 while draining (last: ${readiness.last && readiness.last.status})`));
    assert.strictEqual(readiness.last.json && readiness.last.json.reason, 'draining');
    const liveness = await request(`${base}/api/health/live`);
    assert.strictEqual(liveness.status, 200, withLogs(server, `liveness while draining: ${liveness.status} ${liveness.text}`));

    const whip = await request(`${base}/api/channels/${enc}/whip`, {
      method: 'POST', headers: { ...ADMIN, 'Content-Type': 'application/sdp' }, body: OBS,
    });
    assert.strictEqual(whip.status, 503, withLogs(server, `new WHIP while draining: ${whip.status} ${whip.text}`));
    assert.ok(whip.headers.get('retry-after'), 'WHIP 503 without Retry-After');
    const whep = await request(`${base}/api/channels/${enc}/whep`, {
      method: 'POST', headers: { ...ADMIN, 'Content-Type': 'application/sdp' }, body: CHROME,
    });
    assert.strictEqual(whep.status, 503, withLogs(server, `new WHEP while draining: ${whep.status} ${whep.text}`));
    assert.ok(whep.headers.get('retry-after'), 'WHEP 503 without Retry-After');

    await sleep(Math.max(0, 1500 - (Date.now() - t0)));
    assertStillDraining(server, iSignal, 'after SIGTERM');

    // The publisher ends its session. 200 (not 204 "already gone") proves
    // the transport was still open when the client left.
    const del = await request(new URL(location, base).toString(), { method: 'DELETE', headers: ADMIN });
    assert.strictEqual(del.status, 200, withLogs(server, `WHIP DELETE during the drain: ${del.status} ${del.text}`));

    const exit = await waitForExit(server.child, 8000);
    const elapsed = Date.now() - t0;
    assert.ok(exit, withLogs(server, 'process still running 8 s after the publisher left'));
    assert.deepStrictEqual(exit, { code: 0, signal: null }, withLogs(server, 'unexpected exit'));
    assert.ok(elapsed < 12_000, `drain took ${elapsed} ms; it should end soon after the session closes, not at DRAIN_TIMEOUT_MS (30 s)`);

    const done = logJson(server.lines, 'drain complete');
    assert.ok(done, withLogs(server, 'no "drain complete" line'));
    assert.strictEqual(done.timedOut, false, withLogs(server, 'drain timed out instead of completing when the session closed'));
    assert.strictEqual(done.sessionsRemaining, 0);
    assert.ok(done.durationMs >= 1000, `drain complete after ${done.durationMs} ms, before the publisher left`);
    assert.ok(indexOfMsg(server.lines, 'application shutdown complete') > indexOfMsg(server.lines, 'drain complete'),
      withLogs(server, '"application shutdown complete" missing or before the drain completed'));

    const closed = await Promise.race([stage.closed, sleep(2000).then(() => null)]);
    assert.ok(closed, 'stage socket still open after the server exited');
    assert.strictEqual(closed.code, 1001, `stage socket closed with ${closed.code}, expected 1001 (going away)`);

    assert.deepStrictEqual(errorLines(server.lines), [], withLogs(server, 'error-level lines during the drain'));
    await assertWorkersGone(server, workers);
  });

  it('at the drain deadline closes the remaining session and exits 0 within the shutdown budget', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const DRAIN_MS = 2500;
    const TEARDOWN_MS = 5000;
    const { server, workers } = await bootWithSession('drain-deadline', {
      DRAIN_TIMEOUT_MS: String(DRAIN_MS),
      SHUTDOWN_TEARDOWN_MS: String(TEARDOWN_MS),
    });

    const iSignal = server.lines.length;
    const t0 = Date.now();
    server.child.kill('SIGTERM');
    await sleep(1000);
    assertStillDraining(server, iSignal, '1 s after SIGTERM');

    const exit = await waitForExit(server.child, DRAIN_MS + TEARDOWN_MS + 2000);
    const elapsed = Date.now() - t0;
    assert.ok(exit, withLogs(server, `process still running ${DRAIN_MS + TEARDOWN_MS + 2000} ms after SIGTERM`));
    assert.deepStrictEqual(exit, { code: 0, signal: null }, withLogs(server, 'unexpected exit'));
    assert.ok(elapsed >= DRAIN_MS, `exited after ${elapsed} ms, before DRAIN_TIMEOUT_MS (${DRAIN_MS})`);
    assert.ok(elapsed < DRAIN_MS + TEARDOWN_MS, `exited after ${elapsed} ms, past DRAIN_TIMEOUT_MS + SHUTDOWN_TEARDOWN_MS`);

    const lines = server.lines;
    const done = logJson(lines, 'drain complete');
    assert.ok(done, withLogs(server, 'no "drain complete" line'));
    assert.strictEqual(done.timedOut, true, withLogs(server, 'drain should have hit its deadline'));
    assert.strictEqual(done.sessionsRemaining, 1, withLogs(server, 'the open WHIP session should still be counted at the deadline'));
    const iDone = indexOfMsg(lines, 'drain complete');
    const iProducerClosed = indexOfMsgAfter(lines, 'producer closed', iSignal);
    assert.ok(iProducerClosed > iDone, withLogs(server, `remaining session not closed after the drain (producer closed at ${iProducerClosed}, drain complete at ${iDone})`));
    assert.ok(indexOfMsg(lines, 'application shutdown complete') > iDone);
    assert.strictEqual(indexOfMsg(lines, 'Shutdown exceeded budget'), -1, withLogs(server, 'the force-exit timer fired'));

    assert.deepStrictEqual(errorLines(lines), [], withLogs(server, 'error-level lines during the drain'));
    await assertWorkersGone(server, workers);
  });

  it('a second SIGTERM during the drain exits at once with code 1', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const { server, workers } = await bootWithSession('second-signal', {
      DRAIN_TIMEOUT_MS: '30000',
      SHUTDOWN_TEARDOWN_MS: '5000',
    });
    const { child } = server;

    const iSignal = server.lines.length;
    child.kill('SIGTERM');
    await sleep(1500);
    assertStillDraining(server, iSignal, 'after the first SIGTERM');
    const readiness = await request(`${server.baseUrl}/api/health/ready`);
    assert.strictEqual(readiness.status, 503);
    assert.strictEqual(readiness.json && readiness.json.reason, 'draining');

    const t0 = Date.now();
    child.kill('SIGTERM');
    const exit = await waitForExit(child, 3000);
    assert.ok(exit, withLogs(server, 'process still running 3 s after the second SIGTERM'));
    assert.deepStrictEqual(exit, { code: 1, signal: null }, withLogs(server, 'second SIGTERM must exit with code 1'));
    assert.ok(Date.now() - t0 < 1000, `second SIGTERM took ${Date.now() - t0} ms to exit`);
    assert.ok(indexOfMsg(server.lines, 'Second shutdown signal') >= 0, withLogs(server, 'no "Second shutdown signal" line'));

    // The workers were never closed: they must exit on their own once the
    // parent's control channel goes away.
    await assertWorkersGone(server, workers);
  });

  it('SIGINT to the whole process group shuts down without respawning workers', async (t) => {
    if (skipReason) return t.skip(skipReason);
    const { server, workers } = await bootWithSession('sigint-group', {
      DRAIN_TIMEOUT_MS: '30000',
      SHUTDOWN_TEARDOWN_MS: '5000',
    }, { processGroup: true });

    // What a terminal Ctrl-C does: the server and its mediasoup-worker
    // children all get SIGINT. The children close themselves, so the
    // session ends under the drain and the process exits early and cleanly.
    server.signalGroup('SIGINT');
    const exit = await waitForExit(server.child, 10_000);
    assert.ok(exit, withLogs(server, 'process still running 10 s after SIGINT to its process group'));
    assert.deepStrictEqual(exit, { code: 0, signal: null }, withLogs(server, 'unexpected exit after SIGINT'));

    const lines = server.lines;
    const sig = logJson(lines, 'Received shutdown signal');
    assert.ok(sig && sig.signal === 'SIGINT', withLogs(server, 'no "Received shutdown signal" line for SIGINT'));
    for (const m of ['mediasoup worker died, restarting', 'worker restarted successfully', 'failed to restart worker',
      'failed to create worker', 'worker respawn retries exhausted']) {
      assert.strictEqual(indexOfMsg(lines, m), -1, withLogs(server, `"${m}" during SIGINT shutdown`));
    }
    // The worker did exit under the drain (it got the SIGINT too), and the
    // pool recorded that instead of healing it.
    assert.ok(indexOfMsg(lines, 'mediasoup worker exited during shutdown') >= 0,
      withLogs(server, 'the worker did not exit on the group SIGINT, or the pool did not notice'));
    assert.strictEqual(workerPids(lines).length, 1, withLogs(server, 'a worker was created during shutdown'));
    assert.ok(indexOfMsg(lines, 'application shutdown complete') >= 0, withLogs(server, 'teardown did not complete'));

    assert.deepStrictEqual(errorLines(lines), [], withLogs(server, 'error-level lines during SIGINT shutdown'));
    await assertWorkersGone(server, workers);
  });
});
