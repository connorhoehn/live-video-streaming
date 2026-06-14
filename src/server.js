// Wave 8.9 — OTLP tracing scaffold.  Must be the very first require() so
// OTel auto-instrumentation can hook into Node's module-loader before any
// instrumented library (express, http, redis, …) is loaded.
// No-op when OTLP_ENABLED != "1".
require('./observability/tracing').startTracing();

const Application = require('./app');
const log = require('./log').child({ subsystem: 'server' });

// Create and start the application
const app = new Application();

// Handle graceful shutdown
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info({ signal }, 'Received shutdown signal, shutting down gracefully');

  // Force-exit safety net: if shutdown hangs (e.g. stuck HTTP keep-alive,
  // hung Redis call), kill the process before k8s sends SIGKILL. The cap
  // must accommodate the graceful-drain step (DRAIN_TIMEOUT_MS, default 20s)
  // plus a margin for the rest of teardown — but stay strictly below the
  // pod's terminationGracePeriodSeconds (k8s/sfu.yaml).
  const drainBudget = parseInt(process.env.DRAIN_TIMEOUT_MS, 10) || 20000;
  const forceExitMs = drainBudget + 8000;
  const forceExit = setTimeout(() => {
    log.error({ forceExitMs }, 'Shutdown exceeded budget, forcing exit');
    process.exit(1);
  }, forceExitMs);
  forceExit.unref();

  try {
    await app.shutdown();
  } catch (err) {
    log.error({ err }, 'Error during shutdown');
  }
  clearTimeout(forceExit);
  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Handle uncaught exceptions
process.on('uncaughtException', async (error) => {
  log.error({ error }, 'Uncaught exception');
  await app.shutdown();
  process.exit(1);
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

process.on('unhandledRejection', (reason, promise) => {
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
