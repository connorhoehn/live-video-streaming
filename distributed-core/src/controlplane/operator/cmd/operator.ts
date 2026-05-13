import * as fs from 'node:fs';
import * as path from 'node:path';

export interface OperatorConfig {
  namespace: string;
  kubeconfig: string | undefined;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  leaderElection: boolean;
  leaderElectionNamespace: string;
  metricsPort: number;
  healthPort: number;
}

function loadConfig(): OperatorConfig {
  const namespace =
    process.env.OPERATOR_NAMESPACE ??
    readDownwardApiFile('/var/run/secrets/kubernetes.io/serviceaccount/namespace') ??
    'distributed-core';

  return {
    namespace,
    kubeconfig: process.env.KUBECONFIG,
    logLevel: (process.env.LOG_LEVEL as OperatorConfig['logLevel']) ?? 'info',
    leaderElection: process.env.LEADER_ELECTION !== 'false',
    leaderElectionNamespace: process.env.LEADER_ELECTION_NAMESPACE ?? namespace,
    metricsPort: Number(process.env.METRICS_PORT ?? 8080),
    healthPort: Number(process.env.HEALTH_PORT ?? 8081),
  };
}

function readDownwardApiFile(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const config = loadConfig();
  console.log(JSON.stringify({ level: 'info', msg: 'operator starting', config }));

  // TODO(hub#1330): instantiate Manager with config and start controllers.
  // This entry is the bootstrap shim; real work lives in Manager + controllers.

  process.on('SIGTERM', () => {
    console.log(JSON.stringify({ level: 'info', msg: 'SIGTERM received — shutting down' }));
    process.exit(0);
  });

  await new Promise<never>(() => {});
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
