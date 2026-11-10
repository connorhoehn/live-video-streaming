// Wave 8.9 — OTLP tracing scaffold.  Must be the very first require() so
// OTel auto-instrumentation can hook into Node's module-loader before any
// instrumented library (express, http, redis, …) is loaded.
// No-op when OTLP_ENABLED != "1".
require('./observability/tracing').startTracing();

const Application = require('./app');
const lifecycle = require('./cluster/lifecycle');
const stageWsServer = require('./ws/stageWsServer');
const chatWsServer = require('./chat/chatWsServer');
const log = require('./log').child({ subsystem: 'server' });

// Create and start the application
const app = new Application();

// Shutdown sequencing lives in src/cluster/lifecycle.js
// (createShutdownController). On SIGTERM/SIGINT: mark draining (WHIP/WHEP
// refuse new sessions, readiness fails), push `server.going-away` on every
// stage socket and `server:going-away` on every chat socket, wait up to
// DRAIN_TIMEOUT_MS (default 20s) for client transports to reach zero and
// recordings to finalize, close the stage and chat sockets (1001), then
// app.shutdown(). A hard force-exit fires at DRAIN_TIMEOUT_MS
// + SHUTDOWN_TEARDOWN_MS (default 20s + 25s); a second signal exits at once.
// The pod's terminationGracePeriodSeconds must exceed preStop + that sum.
//
// These are the only signal handlers that act on shutdown: mediasoup
// registers its own per-worker SIGINT/SIGTERM listeners that close the
// worker immediately (which would end every session before the drain could
// wait for it), and WorkerPool removes them as each worker is created. The
// workers are closed by app.shutdown() at the end of the sequence. Under a
// terminal Ctrl-C the mediasoup-worker children get SIGINT directly too and
// exit; the pool stops respawning as soon as the signal arrives.
const shutdown = lifecycle.createShutdownController({
  app,
  notifyClients: () => {
    stageWsServer.notifyGoingAway({ retryAfterMs: 1000 });
    chatWsServer.notifyGoingAway({ retryAfterMs: 1000 });
  },
  closeClientSockets: () => {
    stageWsServer.closeAllForDrain();
    chatWsServer.closeAllForDrain();
  },
  logger: log,
});

process.on('SIGINT', () => shutdown.onSignal('SIGINT'));
process.on('SIGTERM', () => shutdown.onSignal('SIGTERM'));

// Uncaught exception: tear down under the same force-exit timer
// (SHUTDOWN_TEARDOWN_MS), so a wedged app.shutdown() cannot hang the
// process forever.
process.on('uncaughtException', (error) => {
  shutdown.onFatal(error);
});

// Pattern: distributed-core's TCP transport reconnect loop, after a peer
// pod is deleted, retries the dead peer's IP forever. Each retry surfaces
// as an unhandled `Error: connect EHOSTUNREACH <peer-ip>:<cluster-port>`.
// Without filtering, the rejection rate hits ~90/hour per node (84 of the
// last 100 were this exact pattern), drowning out any real error. Once
// the failure detector marks the peer DEAD the loop should stop — task
// K2 in .agent — but until distributed-core fixes that upstream, demote
// these specific rejections to a sampled WARN.
//
// Match: EHOSTUNREACH or ECONNREFUSED to any port ending in the cluster
// gossip range (4101 by default; 4101-4199 for safety). Anything else
// stays at ERROR so we don't accidentally hide real bugs.
const CLUSTER_RECONNECT_NOISE_RE = /^connect (?:EHOSTUNREACH|ECONNREFUSED) [0-9.]+:41\d\d$/;
let _staleReconnectCount = 0;
let _staleReconnectLastLogTs = 0;
const STALE_RECONNECT_SAMPLE_MS = 60_000; // log a summary once a minute, max.

process.on('unhandledRejection', (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  if (CLUSTER_RECONNECT_NOISE_RE.test(msg)) {
    _staleReconnectCount += 1;
    const now = Date.now();
    if (now - _staleReconnectLastLogTs >= STALE_RECONNECT_SAMPLE_MS) {
      log.warn(
        { sampleCount: _staleReconnectCount, intervalMs: STALE_RECONNECT_SAMPLE_MS, exampleReason: msg },
        'dcore stale-peer reconnect (sampled, see task K2)'
      );
      _staleReconnectCount = 0;
      _staleReconnectLastLogTs = now;
    }
    return;
  }
  log.error({ reason: msg, stack: reason?.stack }, 'Unhandled rejection');
});

// Start the application
async function start() {
  try {
    await app.initialize();
    log.info('Application started successfully');
  } catch (error) {
    log.error({ error }, 'Failed to start application');
    process.exit(1);
  }
}

start();
