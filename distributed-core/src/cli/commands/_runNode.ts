/**
 * Shared implementation for the start and join commands.
 *
 * Both commands create a node, start it, install signal handlers, and keep
 * the process alive.  The only differences are:
 *   - join validates that seed nodes are provided
 *   - output labels ("started" vs "joined")
 */

import { createNode } from '../../frontdoor';
import { ResolvedConfig, CLIFlags, resolveConfig } from '../config';
import { printSuccess, printError, printInfo, printJson } from '../output';
import { writePidFile, removePidFile, removePidFileSync } from '../pidfile';
import { CLILogger } from '../logger';
import { HealthServer } from '../health';
import { MetricsRegistry, PrometheusHttpExporter } from '../../monitoring/metrics';

export interface RunNodeOptions {
  /** Whether seed nodes are required (true for join, false for start). */
  requireSeeds: boolean;
  /** Label used in output: 'started' or 'joined'. */
  eventName: 'started' | 'joined';
  /** Prefix for error messages: 'start node' or 'join cluster'. */
  errorPrefix: string;
  /** Structured logger for daemon lifecycle events. */
  logger?: CLILogger;
  /** Original CLI flags for SIGHUP config reload. */
  originalFlags?: CLIFlags;
}

/** Format EADDRINUSE errors into a user-friendly message. */
function formatStartError(err: unknown, context: string): string {
  const msg = err instanceof Error ? err.message : String(err);
  const errObj = err as NodeJS.ErrnoException & { port?: number };
  if (errObj?.code === 'EADDRINUSE' || msg.includes('EADDRINUSE')) {
    const port = errObj?.port ?? 'unknown';
    return `Port ${port} is already in use (${context}). Use a different port.`;
  }
  return msg;
}

export async function runNode(config: ResolvedConfig, opts: RunNodeOptions): Promise<void> {
  const log = opts.logger;

  // Check for port conflicts between transport, health, and metrics
  const ports = new Map<number, string>();
  ports.set(config.port, 'transport');
  if (config.healthPort !== undefined) {
    if (ports.has(config.healthPort)) {
      printError(`Port conflict: --health-port ${config.healthPort} is the same as --port (${ports.get(config.healthPort)})`);
      process.exitCode = 1;
      return;
    }
    ports.set(config.healthPort, 'health');
  }
  if (config.metricsPort !== undefined) {
    if (ports.has(config.metricsPort)) {
      printError(`Port conflict: --metrics-port ${config.metricsPort} is the same as --${ports.get(config.metricsPort) === 'transport' ? 'port' : ports.get(config.metricsPort) + '-port'}`);
      process.exitCode = 1;
      return;
    }
    ports.set(config.metricsPort, 'metrics');
  }

  // Validate seeds if required
  if (opts.requireSeeds && (!config.seedNodes || config.seedNodes.length === 0)) {
    printError('The "join" command requires at least one seed node. Use --seed/-s to specify seeds.');
    process.exitCode = 1;
    return;
  }

  // Write PID file early so init systems can track us immediately
  if (config.pidFile) {
    try {
      await writePidFile(config.pidFile);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      printError(`Failed to write PID file: ${msg}`);
      process.exitCode = 1;
      return;
    }

    // Safety net: remove PID file on exit regardless of how we exit
    process.on('exit', () => {
      removePidFileSync(config.pidFile!);
    });
  }

  const handle = await createNode({
    id: config.nodeId,
    port: config.port,
    address: config.host,
    transport: config.transport,
    seedNodes: config.seedNodes,
    logging: config.enableLogging,
    region: config.region,
    zone: config.zone,
    role: config.role,
    identityFile: config.identityFile,
  });

  try {
    await handle.start();
  } catch (err: unknown) {
    const msg = formatStartError(err, opts.errorPrefix);
    log?.error(`Failed to ${opts.errorPrefix}`, { error: msg });
    printError(`Failed to ${opts.errorPrefix}: ${msg}`);
    if (config.pidFile) await removePidFile(config.pidFile);
    process.exitCode = 1;
    return;
  }

  // Start health server if configured
  let healthServer: HealthServer | undefined;
  if (config.healthPort) {
    healthServer = new HealthServer({ port: config.healthPort });
    healthServer.setNodeHandle(handle);
    try {
      await healthServer.start();
      healthServer.setReady(true);
      log?.info('Health server started', { port: config.healthPort });
    } catch (err: unknown) {
      const msg = formatStartError(err, 'health server');
      log?.error('Failed to start health server', { error: msg });
      printError(`Failed to start health server: ${msg}`);
      // Non-fatal: node is running, just no health endpoint
    }
  }

  // Start Prometheus metrics exporter if configured
  let metricsExporter: PrometheusHttpExporter | undefined;
  if (config.metricsPort) {
    const metricsRegistry = new MetricsRegistry(handle.id, { namespace: 'dcore' });
    metricsExporter = new PrometheusHttpExporter(metricsRegistry, {
      port: config.metricsPort,
    });
    try {
      await metricsExporter.start();
      log?.info('Metrics exporter started', { port: config.metricsPort });
    } catch (err: unknown) {
      const msg = formatStartError(err, 'metrics exporter');
      log?.error('Failed to start metrics exporter', { error: msg });
      printError(`Failed to start metrics exporter: ${msg}`);
      // Non-fatal
    }
  }

  // Emit readiness marker for simple script watchers
  console.log('dcore: ready');

  // Notify systemd if running under Type=notify
  if (process.env.NOTIFY_SOCKET) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- conditional systemd integration
      const dgram = require('dgram');
      const sock = dgram.createSocket('unix_dgram');
      const msg = Buffer.from('READY=1\n');
      sock.send(msg, 0, msg.length, process.env.NOTIFY_SOCKET, () => {
        sock.close();
      });
       
    } catch (_err: unknown) {
      // Best-effort: sd_notify readiness signal — systemd will rely on
      // its own startup timeout if this fails.
    }
  }

  log?.info(`Node ${opts.eventName}`, {
    nodeId: handle.id,
    address: `${config.host}:${config.port}`,
    transport: config.transport,
  });

  if (config.outputJson) {
    printJson({
      event: opts.eventName,
      nodeId: handle.id,
      address: `${config.host}:${config.port}`,
      transport: config.transport,
      coordinator: config.coordinator,
      seedNodes: config.seedNodes,
    });
  } else {
    printSuccess(`Node ${handle.id} ${opts.eventName}`);
    printInfo(`  Address:     ${config.host}:${config.port}`);
    printInfo(`  Transport:   ${config.transport}`);
    if (opts.eventName === 'started') {
      printInfo(`  Coordinator: ${config.coordinator}`);
    }
    if (config.seedNodes.length > 0) {
      printInfo(`  Seeds:       ${config.seedNodes.join(', ')}`);
    }
    if (config.region) printInfo(`  Region:      ${config.region}`);
    if (config.zone) printInfo(`  Zone:        ${config.zone}`);
    if (config.role) printInfo(`  Role:        ${config.role}`);
  }

  // Graceful shutdown handlers
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) {
      // Second signal: force exit
      log?.warn('Forced shutdown on second signal');
      printError('Forced shutdown');
      process.exit(1);
    }
    shuttingDown = true;

    log?.info('Shutdown initiated');

    // Fail readiness probes immediately so load balancers drain traffic
    if (healthServer) {
      healthServer.setReady(false);
    }

    if (!config.outputJson) {
      printInfo('\nShutting down...');
    }

    try {
      // Race handle.stop() against the max shutdown wait
      const stopPromise = handle.stop();
      const timeoutPromise = new Promise<never>((_, reject) => {
        const timer = setTimeout(
          () => reject(new Error('Shutdown timed out')),
          config.maxShutdownWait,
        );
        timer.unref();
      });

      await Promise.race([stopPromise, timeoutPromise]);

      log?.info('Node stopped', { nodeId: handle.id });
      if (config.outputJson) {
        printJson({ event: 'stopped', nodeId: handle.id });
      } else {
        printSuccess(`Node ${handle.id} stopped`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      log?.error('Shutdown error', { error: msg });
      printError(`Error during shutdown: ${msg}`);
      process.exitCode = 1;
    }

    // Stop health server and metrics exporter
    if (healthServer) {
       
      try { await healthServer.stop(); } catch (_err: unknown) { /* Best-effort: health server shutdown */ }
    }
    if (metricsExporter) {
       
      try { await metricsExporter.stop(); } catch (_err: unknown) { /* Best-effort: metrics exporter shutdown */ }
    }

    if (config.pidFile) {
      await removePidFile(config.pidFile);
    }
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  // SIGHUP: reload config (safe fields only)
  if (opts.originalFlags) {
    const flags = opts.originalFlags;
    process.on('SIGHUP', async () => {
      log?.info('SIGHUP received, reloading config');
      try {
        const newConfig = await resolveConfig(flags);

        // Apply safe-to-change fields
        if (newConfig.drainTimeout !== config.drainTimeout) {
          config.drainTimeout = newConfig.drainTimeout;
          log?.info('Config reloaded', { field: 'drainTimeout', value: config.drainTimeout });
        }
        if (newConfig.maxShutdownWait !== config.maxShutdownWait) {
          config.maxShutdownWait = newConfig.maxShutdownWait;
          log?.info('Config reloaded', { field: 'maxShutdownWait', value: config.maxShutdownWait });
        }
        if (newConfig.enableLogging !== config.enableLogging) {
          config.enableLogging = newConfig.enableLogging;
          log?.setLevel(config.enableLogging ? 'debug' : 'info');
          log?.info('Config reloaded', { field: 'enableLogging', value: config.enableLogging });
        }

        // Warn about unsafe changes
        const unsafeFields: [string, unknown, unknown][] = [];
        if (newConfig.port !== config.port) unsafeFields.push(['port', config.port, newConfig.port]);
        if (newConfig.host !== config.host) unsafeFields.push(['host', config.host, newConfig.host]);
        if (newConfig.transport !== config.transport) unsafeFields.push(['transport', config.transport, newConfig.transport]);

        for (const [field, current, next] of unsafeFields) {
          log?.warn(`Config field '${field}' changed (${current} -> ${next}) but cannot be applied without restart`);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        log?.error('Config reload failed', { error: msg });
      }
    });
  }
}
