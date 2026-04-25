const Application = require('./app');

// Create and start the application
const app = new Application();

// Handle graceful shutdown
let shuttingDown = false;
async function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\n🛑 Received ${signal}, shutting down gracefully...`);

  // Force-exit safety net: if shutdown hangs (e.g. stuck HTTP keep-alive,
  // hung Redis call), kill the process before k8s sends SIGKILL. The cap
  // must accommodate the graceful-drain step (DRAIN_TIMEOUT_MS, default 20s)
  // plus a margin for the rest of teardown — but stay strictly below the
  // pod's terminationGracePeriodSeconds (k8s/sfu.yaml).
  const drainBudget = parseInt(process.env.DRAIN_TIMEOUT_MS, 10) || 20000;
  const forceExitMs = drainBudget + 8000;
  const forceExit = setTimeout(() => {
    console.error(`⏱️  Shutdown exceeded ${forceExitMs}ms, forcing exit`);
    process.exit(1);
  }, forceExitMs);
  forceExit.unref();

  try {
    await app.shutdown();
  } catch (err) {
    console.error('❌ Error during shutdown:', err);
  }
  clearTimeout(forceExit);
  process.exit(0);
}

process.on('SIGINT', () => gracefulShutdown('SIGINT'));
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));

// Handle uncaught exceptions
process.on('uncaughtException', async (error) => {
  console.error('❌ Uncaught Exception:', error);
  await app.shutdown();
  process.exit(1);
});

process.on('unhandledRejection', async (reason, promise) => {
  console.error('❌ Unhandled Rejection at:', promise, 'reason:', reason);
  await app.shutdown();
  process.exit(1);
});

// Start the application
async function start() {
  try {
    await app.initialize();
    console.log('🎉 Application started successfully');
  } catch (error) {
    console.error('❌ Failed to start application:', error);
    process.exit(1);
  }
}

start();
