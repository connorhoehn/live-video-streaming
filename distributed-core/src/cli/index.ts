#!/usr/bin/env node
/**
 * dcore CLI - Command-line interface for distributed-core
 *
 * Uses node:util parseArgs (built-in, zero external deps).
 *
 * Commands:
 *   start   Start a new node
 *   join    Join an existing cluster (requires seeds)
 *   status  Query cluster health/membership
 *   info    Print detailed topology/introspection data
 *   leave   Request a node to leave the cluster
 */

import { parseArgs } from 'node:util';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resolveConfig, CLIFlags } from './config';
import { startCommand } from './commands/start';
import { joinCommand } from './commands/join';
import { statusCommand } from './commands/status';
import { infoCommand } from './commands/info';
import { leaveCommand } from './commands/leave';
import { dashboardCommand } from './commands/dashboard';
import { operatorCommand } from './commands/operator';
import { printError, printWarning } from './output';
import { createCLILogger } from './logger';

// Read package version once at module load — avoids `require()` calls
// inside the run path (which trip @typescript-eslint/no-var-requires).
const PACKAGE_VERSION: string = (() => {
  try {
    const raw = fs.readFileSync(path.join(__dirname, '../../package.json'), 'utf8');
    return JSON.parse(raw).version ?? 'unknown';
  } catch {
    return 'unknown';
  }
})();

const USAGE = `
Usage: dcore <command> [options]

Commands:
  start      Start a new distributed-core node
  join       Join an existing cluster (requires --seed)
  status     Show cluster health and membership
  info       Show detailed cluster topology and metadata
  leave      Request a node to leave the cluster
  dashboard  Start the dashboard server (static UI + K8s API proxy)
  operator   Start the K8s operator (controller + /metrics + /healthz/readyz)
  version    Print version and exit

Options:
  -c, --config <path>          Path to YAML config file (default: ./dcore.yaml)
  -n, --node-id <id>           Node identifier
  -p, --port <number>          Port to listen on (default: 8080)
      --host <address>         Host/address to bind (default: 0.0.0.0)
  -t, --transport <type>       Transport: in-memory|websocket|tcp|udp|http
  -s, --seed <nodes>           Comma-separated seed node addresses
      --log                    Enable logging
      --json                   Output as JSON
      --region <region>        Region for topology-aware placement
      --zone <zone>            Availability zone
      --role <role>            Node role (worker, coordinator, gateway, ...)

Daemon options:
      --pid-file <path>        Write PID to file (for init systems)
      --health-port <number>   Start health check HTTP server on this port
      --identity-file <path>   Persist node ID across restarts
      --log-format <format>    Log format: text|json (default: text)
      --log-file <path>        Write logs to file (in addition to stderr)
      --metrics-port <number>  Start Prometheus metrics server on this port
      --drain-timeout <ms>     Graceful drain timeout in ms (default: 30000)
      --max-shutdown-wait <ms> Max shutdown wait in ms (default: 10000)

  -v, --version                Print version and exit
  -h, --help                   Show this help message
`;

function printUsage(): void {
  console.log(USAGE.trim());
}

/**
 * Parse process.argv and dispatch to the appropriate command.
 * Exported for testing.
 */
export async function main(argv: string[] = process.argv): Promise<void> {
  let parsed: ReturnType<typeof parseArgs>;

  try {
    parsed = parseArgs({
      args: argv.slice(2),
      options: {
        config: { type: 'string', short: 'c' },
        'node-id': { type: 'string', short: 'n' },
        port: { type: 'string', short: 'p' },
        host: { type: 'string' },
        transport: { type: 'string', short: 't' },
        coordinator: { type: 'string' },
        seed: { type: 'string', short: 's' },
        log: { type: 'boolean', default: false },
        json: { type: 'boolean', default: false },
        region: { type: 'string' },
        zone: { type: 'string' },
        role: { type: 'string' },
        'pid-file': { type: 'string' },
        'health-port': { type: 'string' },
        'identity-file': { type: 'string' },
        'log-format': { type: 'string' },
        'log-file': { type: 'string' },
        'metrics-port': { type: 'string' },
        'drain-timeout': { type: 'string' },
        'max-shutdown-wait': { type: 'string' },
        version: { type: 'boolean', short: 'v', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    printError(msg);
    printUsage();
    process.exitCode = 1;
    return;
  }

  const { values: flags, positionals } = parsed;

  if (flags.help) {
    printUsage();
    return;
  }

  if (flags.version) {
    console.log(`dcore ${PACKAGE_VERSION}`);
    return;
  }

  const command = positionals[0];

  if (!command) {
    printError('No command specified.');
    printUsage();
    process.exitCode = 1;
    return;
  }

  if (command === 'version') {
    console.log(`dcore ${PACKAGE_VERSION}`);
    return;
  }

  if (flags.coordinator) {
    printWarning('--coordinator is deprecated and has no effect. It will be removed in a future release.');
  }

  let config;
  try {
    config = await resolveConfig(flags as CLIFlags);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    printError(msg);
    process.exitCode = 1;
    return;
  }

  // Create structured logger for daemon commands (start/join)
  const logger = createCLILogger({
    format: config.logFormat,
    level: config.enableLogging ? 'debug' : 'info',
  });

  const cliFlags = flags as CLIFlags;

  switch (command) {
    case 'start':
      return startCommand(config, logger, cliFlags);
    case 'join':
      return joinCommand(config, logger, cliFlags);
    case 'status':
      return statusCommand(config);
    case 'info':
      return infoCommand(config);
    case 'leave':
      return leaveCommand(config);
    case 'dashboard':
      return dashboardCommand();
    case 'operator':
      return operatorCommand(config, logger, cliFlags);
    default:
      printError(`Unknown command: ${command}`);
      printUsage();
      process.exitCode = 1;
  }
}

// Run when invoked directly (not when imported as a module in tests)
if (require.main === module) {
  main().catch((err) => {
    printError(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
