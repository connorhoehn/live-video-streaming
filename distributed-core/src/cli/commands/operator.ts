import { ResolvedConfig, CLIFlags } from '../config';
import { CLILogger } from '../logger';
import { OperatorMetricsServer } from '../../operator/OperatorMetricsServer';

export async function operatorCommand(
  config: ResolvedConfig,
  logger?: CLILogger,
  _flags?: CLIFlags,
): Promise<void> {
  const metricsPort = config.metricsPort ?? parseInt(process.env['DCORE_METRICS_PORT'] ?? '8081', 10);
  const healthPort = parseInt(process.env['DCORE_HEALTH_PORT'] ?? '8082', 10);
  const leaderElect = process.env['DCORE_LEADER_ELECT'] !== '0';
  const leaderElectNs = process.env['DCORE_LEADER_ELECT_NAMESPACE'] ?? 'dcore-system';

  if (logger) {
    logger.info('Starting distributed-core operator', {
      metricsPort,
      healthPort,
      leaderElect,
      leaderElectNamespace: leaderElectNs,
    });
  } else {
    console.log(`[operator] metrics port=${metricsPort} health port=${healthPort} leaderElect=${leaderElect}`);
  }

  const metricsServer = new OperatorMetricsServer({ port: metricsPort });
  await metricsServer.start();

  // Health + readiness endpoints on healthPort.
  const http = await import('node:http');
  let informersSynced = false;
  const healthServer = http.createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    } else if (req.url === '/readyz') {
      if (informersSynced) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      } else {
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('informers not synced');
      }
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  healthServer.listen(healthPort);

  // Controllers and informer wiring land in follow-on tasks.
  // Mark caches synced immediately for the single-process stub.
  informersSynced = true;

  if (logger) {
    logger.info('Operator ready', { metricsPort, healthPort });
  } else {
    console.log(`[operator] ready — metrics=:${metricsPort} health=:${healthPort}`);
  }

  // Graceful shutdown.
  const shutdown = async (signal: string) => {
    if (logger) logger.info('Operator shutting down', { signal });
    else console.log(`[operator] shutting down (${signal})`);
    healthServer.close();
    await metricsServer.stop();
    process.exit(0);
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  // Keep process alive until signal.
  await new Promise<never>(() => undefined);
}
