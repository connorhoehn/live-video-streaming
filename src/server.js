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

process.on('unhandledRejection', async (reason, promise) => {
  const code = reason && reason.code;
  if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT') {
    log.warn({ reason, promise }, 'Unhandled rejection (transient network error, not fatal)');
    return;
  }
  log.error({ reason, promise }, 'Unhandled rejection');
  await app.shutdown();
  process.exit(1);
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
